import assert from "node:assert/strict";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  factoryChangedSubscription,
  getProjectWorkforceRpc,
  saveProjectWorkforceRpc,
} from "../shared/rpc.ts";
import { WORKER_LABEL_KEY, WORKER_METADATA_KEY } from "../shared/types.ts";
import {
  clearAllPendingInlineContextState,
  deliverPendingInlineContextOnFirstTurn,
  recordProviderAppendPromptSupport,
  startOrMessageWorker,
} from "../server/orchestrator.ts";
import { DREAM_METADATA_KEY } from "../server/knowledge.ts";
import { createFactoryTools } from "../server/tools.ts";
import { emitFactoryChange, saveWorker, writeProjectWorkforce } from "../server/storage.ts";
import {
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeAgent,
  makeHookAgent,
  makeToolContext,
  makeWorker,
  makeWorkspace,
  waitFor,
} from "./helpers/mock-paseo.mjs";

function toolsByName() {
  const map = new Map();
  for (const tool of createFactoryTools()) {
    map.set(tool.name, tool);
  }
  return map;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("factory_list, factory_call, factory_message, factory_message_team, and factory_get_context execute cleanly", async () => {
  const env = await createTempEnv("paseo-factory-tools-");

  try {
    const fe = makeWorker({ slug: "fe", name: "Frontend", teams: ["UX"], goal: "Build UI", whenToCall: "UI tasks" });
    const be = makeWorker({ slug: "be", name: "Backend", teams: ["API"], goal: "Build API", whenToCall: "API tasks" });
    const ux2 = makeWorker({ slug: "ux2", name: "Designer", teams: ["UX"] });
    const unassigned = makeWorker({ slug: "outsider", name: "Outsider", teams: ["Ops"] });
    await Promise.all([saveWorker(fe), saveWorker(be), saveWorker(ux2), saveWorker(unassigned)]);
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        fe: {},
        be: {},
        ux2: {},
      },
    });

    const ws1 = makeWorkspace({ id: "ws_1", title: "Workspace One", projectRootPath: env.projectDir });
    const ws2 = makeWorkspace({ id: "ws_2", title: "Workspace Two", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a_fe", workspaceId: "ws_1", status: "idle", workerSlug: "fe", workerName: "Frontend", workerTeams: ["UX"] }),
      makeAgent({ id: "a_ux2", workspaceId: "ws_1", status: "running", workerSlug: "ux2", workerName: "Designer", workerTeams: ["UX"] }),
      makeAgent({ id: "a_be_other", workspaceId: "ws_2", status: "idle", workerSlug: "be", workerName: "Backend", workerTeams: ["API"] }),
    ];

    const tools = toolsByName();

    // 1. factory_list
    const listMock = createMockPaseo({ workspaces: [ws1, ws2], agents });
    const wsList = await tools.get("factory_list").execute({}, makeToolContext(listMock.paseo, { workspaceId: "ws_1", cwd: env.projectDir }));
    assert.match(wsList.text, /@fe/);
    assert.match(wsList.text, /@be/);
    assert.doesNotMatch(wsList.text, /@outsider/);

    const teamFiltered = await tools.get("factory_list").execute({ team: "@ux" }, makeToolContext(listMock.paseo, { workspaceId: "ws_1", cwd: env.projectDir }));
    assert.equal(teamFiltered.structuredContent.assigned.length, 2);

    const noTeam = await tools.get("factory_list").execute({ team: "none" }, makeToolContext(listMock.paseo, { workspaceId: "ws_1", cwd: env.projectDir }));
    assert.match(noTeam.text, /No Workers in team @none/);

    const noWs = await tools.get("factory_list").execute({}, makeToolContext(listMock.paseo, { workspaceId: null }));
    assert.equal(noWs.isError, true);

    const allWs = await tools.get("factory_list").execute({ scope: "all_workspaces", team: "api" }, makeToolContext(listMock.paseo, { workspaceId: null }));
    assert.equal(allWs.structuredContent.activeWorkers.length, 1);
    assert.equal(allWs.structuredContent.activeWorkers[0].instance.workspaceName, "Workspace Two");

    // 2. factory_call (starts inactive, messages active, cross-workspace, errors)
    const callMock = createMockPaseo({ projects: [ws1], workspaces: [ws1, ws2], agents });
    const started = await tools.get("factory_call").execute(
      { worker: "be", message: "Start API" },
      makeToolContext(callMock.paseo, {
        id: "a_fe",
        workspaceId: "ws_1",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe", workerName: "Frontend" } },
      }),
    );
    assert.match(started.text, /Started Backend \(@be\)/);
    assert.match(callMock.calls.agentsCreate[0].prompt, /\[Message from Frontend \(@fe\) \(workspace: Workspace One, agentId: a_fe\)\]/);

    const messagedCross = await tools.get("factory_call").execute(
      { worker: "be", message: "Cross ping", workspaceId: "ws_2" },
      makeToolContext(callMock.paseo, { id: "a_plain", title: "Plain Tab", workspaceId: "ws_1", cwd: env.projectDir }),
    );
    assert.match(messagedCross.text, /Messaged Backend \(@be\) in workspace ws_2/);
    assert.equal(callMock.calls.agentsSend[0].options.activeTurnBehavior, "steer");
    assert.match(callMock.calls.agentsSend[0].text, /from Plain Tab/);

    const messagedInterrupt = await tools.get("factory_call").execute(
      { worker: "be", message: "Stop now", workspaceId: "ws_2", activeTurnBehavior: "interrupt" },
      makeToolContext(callMock.paseo, { id: "a_plain", title: "Plain Tab", workspaceId: "ws_1", cwd: env.projectDir }),
    );
    assert.match(messagedInterrupt.text, /Messaged Backend \(@be\) in workspace ws_2/);
    assert.equal(callMock.calls.agentsSend[1].options.activeTurnBehavior, "interrupt");

    assert.equal((await tools.get("factory_call").execute({ worker: "fe", message: "Hi" }, makeToolContext(callMock.paseo, { workspaceId: null }))).isError, true);
    assert.equal((await tools.get("factory_call").execute({ worker: "outsider", message: "Hi" }, makeToolContext(callMock.paseo, { workspaceId: "ws_1" }))).isError, true);

    // 3. factory_message
    const msgMock = createMockPaseo({
      workspaces: [ws1, ws2],
      agents,
      onAgentSend: async (agentId) => {
        if (agentId === "fail_agent") throw new Error("boom");
      },
    });
    assert.equal((await tools.get("factory_message").execute({ message: "Hi" }, makeToolContext(msgMock.paseo))).isError, true);
    const directOk = await tools.get("factory_message").execute({ agentId: "a_fe", message: "Reply" }, makeToolContext(msgMock.paseo, { workspaceId: "ws_1" }));
    assert.equal(directOk.isError, undefined);
    assert.match(directOk.text, /Messaged active Worker tab a_fe/);
    assert.equal((await tools.get("factory_message").execute({ agentId: "fail_agent", message: "Reply" }, makeToolContext(msgMock.paseo, { workspaceId: "ws_1" }))).isError, true);

    assert.equal((await tools.get("factory_message").execute({ worker: "fe", message: "Hi" }, makeToolContext(msgMock.paseo, { workspaceId: null }))).isError, true);
    assert.equal((await tools.get("factory_message").execute({ worker: "outsider", message: "Hi" }, makeToolContext(msgMock.paseo, { workspaceId: "ws_1" }))).isError, true);
    assert.equal((await tools.get("factory_message").execute({ worker: "be", message: "Hi" }, makeToolContext(msgMock.paseo, { workspaceId: "ws_1" }))).isError, true);
    assert.equal((await tools.get("factory_message").execute({ worker: "fe", message: "Hi" }, makeToolContext(msgMock.paseo, { id: "a_fe", workspaceId: "ws_1" }))).isError, true);
    const byHandleOk = await tools.get("factory_message").execute({ worker: "ux2", message: "Hi" }, makeToolContext(msgMock.paseo, { id: "a_fe", workspaceId: "ws_1" }));
    assert.match(byHandleOk.text, /Messaged Designer \(@ux2\)/);

    // 4. factory_message_team
    const teamFailMock = createMockPaseo({
      workspaces: [ws1],
      agents,
      onAgentSend: async (agentId) => {
        if (agentId === "a_ux2") throw new Error("ux2 down");
      },
    });
    assert.equal((await tools.get("factory_message_team").execute({ team: "ux", message: "Hi" }, makeToolContext(teamFailMock.paseo, { workspaceId: null }))).isError, true);
    const teamUnknown = await tools.get("factory_message_team").execute({ team: "missing", message: "Hi" }, makeToolContext(teamFailMock.paseo, { workspaceId: "ws_1" }));
    assert.equal(teamUnknown.isError, true);
    const teamPartial = await tools.get("factory_message_team").execute({ team: "ux", message: "Sync" }, makeToolContext(teamFailMock.paseo, { id: "caller", workspaceId: "ws_1" }));
    assert.equal(teamPartial.isError, false);
    assert.match(teamPartial.text, /Notified 1 active Worker/);
    assert.match(teamPartial.text, /Warning:.*ux2 down/);

    // 5. factory_get_context
    const ctxMock = createMockPaseo({ workspaces: [ws1], agents });
    const withMeta = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(ctxMock.paseo, {
        id: "a_fe",
        workspaceId: "ws_1",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
      }),
    );
    assert.match(withMeta.text, /Worker: Frontend \(@fe\)/);
    assert.match(withMeta.text, /Build UI/);
    assert.match(withMeta.text, /Project Workforce/);

    // Metadata missing -> falls back to agents.ref(id).refresh()
    const refreshedCtx = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(ctxMock.paseo, { id: "a_ux2", workspaceId: "ws_1", cwd: env.projectDir, metadata: {} }),
    );
    assert.equal(ctxMock.calls.agentsRefresh.length, 1);
    assert.match(refreshedCtx.text, /Worker: Designer \(@ux2\)/);

    // Non-worker tab
    const plainCtx = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(ctxMock.paseo, { id: "unknown_plain", workspaceId: "ws_1", cwd: env.projectDir, metadata: {} }),
    );
    assert.match(plainCtx.text, /not running as a configured Worker/);

    // Unassigned global worker still resolves definition via getWorker
    const unassignedCtx = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(ctxMock.paseo, {
        id: "a_out",
        workspaceId: "ws_1",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "outsider" } },
      }),
    );
    assert.match(unassignedCtx.text, /Worker: Outsider \(@outsider\)/);
  } finally {
    await env.cleanup();
  }
});

test("index.server.ts hooks preserve inlineContextInjected, skip unnecessary workforce lookups, debounce lifecycle events, and enforce RPC binding", async () => {
  const env = await createTempEnv("paseo-factory-hooks-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveWorker(makeWorker({ slug: "fe", name: "Frontend Dev", teams: ["UX"], goal: "Own UI" }));
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: { fe: {} },
    });

    const ws = makeWorkspace({ id: "ws_h", projectId: "prj_h", projectDisplayName: "HookProj", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [{ projectId: "prj_h", projectDisplayName: "HookProj", projectRootPath: env.projectDir }],
    });
    assert.equal(server.hookCount(), 9);

    // 1. agent.create.before
    assert.equal(
      await server.invokeHook("agent.create.before", { request: { config: {}, metadata: {} } }, { paseo: mock.paseo }),
      undefined,
    );
    assert.equal(
      await server.invokeHook("agent.create.before", { request: { config: {}, metadata: { [WORKER_METADATA_KEY]: { bad: true } } } }, { paseo: mock.paseo }),
      undefined,
    );
    const create = (workerSlug, workspaceId = ws.id) =>
      server.invokeHook(
        "agent.create.before",
        { request: { workspaceId, config: {}, metadata: { [WORKER_METADATA_KEY]: { workerSlug } } } },
        { paseo: mock.paseo },
      );
    await saveWorker(makeWorker({ slug: "frontend-dev", name: "Other" }));
    await assert.rejects(create("missing"), /not assigned/);
    await assert.rejects(create("fe", null), /workspace is required/);
    await assert.rejects(create("fe", "unknown"), /not registered/);
    // An assigned Worker's display name must never authorize another slug.
    await assert.rejects(create("frontend-dev"), /not assigned/);
    const openLabeled = (overrides = {}) =>
      server.invokeHook("agent.open.before", {
        request: {
          workspaceId: ws.id,
          reason: "create",
          purpose: "interactive",
          provider: "synth-label",
          labels: { [WORKER_LABEL_KEY]: "frontend-dev" },
          capabilities: { appendSystemPrompt: false },
          ...overrides,
        },
      }, { paseo: mock.paseo });
    const metadata = { [WORKER_METADATA_KEY]: { workerSlug: "fe" } };
    for (const background of [false, true]) {
      await assert.rejects(openLabeled({ background }), /require Worker metadata/);
      await assert.rejects(
        openLabeled({ background, labels: { [WORKER_LABEL_KEY]: "fe" } }),
        /require Worker metadata/,
      );
      await assert.rejects(openLabeled({ background, metadata }), /same Worker/);
    }
    const dream = { [DREAM_METADATA_KEY]: "job" };
    await assert.rejects(
      server.invokeHook("agent.create.before", {
        request: { workspaceId: ws.id, config: {}, metadata: { ...dream, ...metadata } },
      }, { paseo: mock.paseo }),
      /Dream helpers cannot carry/,
    );
    await assert.rejects(openLabeled({ metadata: dream, background: true }), /Dream helpers cannot carry/);
    await assert.rejects(
      openLabeled({ metadata: { ...dream, ...metadata }, labels: {}, background: true }),
      /Dream helpers cannot carry/,
    );
    assert.equal(await openLabeled({ purpose: "history", metadata }), undefined);
    assert.equal(await openLabeled({
      labels: { [WORKER_LABEL_KEY]: "fe" }, metadata, background: true,
    }), undefined);

    // Replies remain possible after removal, without injecting a global or same-name role.
    await saveWorker(makeWorker({ slug: "removed", name: "Removed" }));
    for (const workerSlug of ["frontend-dev", "removed"]) {
      const resumed = await openLabeled({
        reason: "resume",
        labels: { [WORKER_LABEL_KEY]: workerSlug },
        capabilities: { appendSystemPrompt: true },
      });
      assert.equal(resumed.appendSystemPrompt.length, 1);
      assert.match(resumed.appendSystemPrompt[0], /Project Workforce Roster/);
      assert.doesNotMatch(resumed.appendSystemPrompt[0], /## Worker Role/);
    }

    const enrichedTrue = await server.invokeHook(
      "agent.create.before",
      {
        request: {
          workspaceId: ws.id,
          config: { title: "   " },
          metadata: {
            [WORKER_METADATA_KEY]: {
              workerSlug: "fe",
              inlineContextInjected: true,
            },
          },
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(enrichedTrue.config.title, "Frontend Dev");
    assert.equal(enrichedTrue.metadata[WORKER_METADATA_KEY].workerName, "Frontend Dev");
    assert.deepEqual(enrichedTrue.metadata[WORKER_METADATA_KEY].teams, ["UX"]);
    assert.equal(enrichedTrue.metadata[WORKER_METADATA_KEY].inlineContextInjected, true);

    const enrichedFalse = await server.invokeHook(
      "agent.create.before",
      {
        request: {
          workspaceId: ws.id,
          config: { title: "Custom Title" },
          metadata: {
            [WORKER_METADATA_KEY]: {
              workerSlug: "fe",
              inlineContextInjected: false,
            },
          },
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(enrichedFalse.config.title, "Custom Title");
    assert.equal(enrichedFalse.metadata[WORKER_METADATA_KEY].inlineContextInjected, false);

    mock.calls.workspacesRefresh.length = 0;
    mock.calls.agentsList.length = 0;

    // 2. agent.open.before
    // Skips history and background
    assert.equal(
      await server.invokeHook(
        "agent.open.before",
        {
          request: {
            agentId: "a1",
            workspaceId: "ws_h",
            provider: "synth-hook-hist",
            cwd: env.projectDir,
            reason: "create",
            purpose: "history",
            background: false,
            labels: {},
            metadata: {},
            capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
            tools: [],
          },
        },
        { paseo: mock.paseo },
      ),
      undefined,
    );
    assert.equal(
      await server.invokeHook(
        "agent.open.before",
        {
          request: {
            agentId: "a2",
            workspaceId: "ws_h",
            provider: "synth-hook-bg",
            cwd: env.projectDir,
            reason: "create",
            purpose: "interactive",
            background: true,
            labels: {},
            metadata: {},
            capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
            tools: [],
          },
        },
        { paseo: mock.paseo },
      ),
      undefined,
    );
    assert.equal(mock.calls.workspacesRefresh.length, 0);

    // appendSystemPrompt === false skips listWorkspaceWorkforce while still attaching tools (minus disabledTools)
    const noPromptRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a3",
          workspaceId: "ws_h",
          provider: "synth-hook-no-prompt",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
          capabilities: { tools: true, disabledTools: ["factory_call"], appendSystemPrompt: false, mcpServers: false },
          tools: [{ name: "existing_tool" }],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.workspacesRefresh.length, 0);
    assert.equal(mock.calls.agentsList.length, 0);
    assert.equal(noPromptRes.appendSystemPrompt, undefined);
    assert.equal(noPromptRes.tools.some((t) => t.name === "existing_tool"), true);
    assert.equal(noPromptRes.tools.some((t) => t.name === "factory_call"), false);
    assert.equal(noPromptRes.tools.some((t) => t.name === "factory_list"), true);

    // inlineContextInjected === true && reason === "create" skips listWorkspaceWorkforce
    const inlineCreateRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a4",
          workspaceId: "ws_h",
          provider: "synth-hook-inline-create",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe", inlineContextInjected: true } },
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.workspacesRefresh.length, 0);
    assert.equal(inlineCreateRes.appendSystemPrompt, undefined);
    assert.equal(inlineCreateRes.tools.length, 6);

    // inlineContextInjected === true && reason === "resume" DOES call listWorkspaceWorkforce and appends role + roster
    const inlineResumeRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a5",
          workspaceId: "ws_h",
          provider: "synth-hook-inline-resume",
          cwd: env.projectDir,
          reason: "resume",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe", inlineContextInjected: true } },
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          appendSystemPrompt: ["Existing prompt"],
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.workspacesRefresh.length, 1);
    assert.equal(inlineResumeRes.appendSystemPrompt[0], "Existing prompt");
    assert.match(inlineResumeRes.appendSystemPrompt[1], /## Worker Role: Frontend Dev/);
    assert.match(inlineResumeRes.appendSystemPrompt[2], /## Worker Memory & Decisions/);
    assert.match(inlineResumeRes.appendSystemPrompt[3], /## Worker Skills/);
    assert.match(inlineResumeRes.appendSystemPrompt[4], /## Project Workforce Roster/);

    // Non-worker tab in assigned workspace gets roster prompt + tools
    const plainOpenRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a6",
          workspaceId: "ws_h",
          provider: "synth-hook-plain",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: {},
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(plainOpenRes.appendSystemPrompt.length, 1);
    assert.match(plainOpenRes.appendSystemPrompt[0], /Project Workforce Roster/);

    // 3. RPC binding enforcement + factoryChangedSubscription abort
    await assert.rejects(
      () => server.invokeRpc(getProjectWorkforceRpc, { projectPath: env.root }, { paseo: mock.paseo }),
      /not a registered Paseo project/,
    );
    await assert.rejects(
      () =>
        server.invokeRpc(
          saveProjectWorkforceRpc,
          { projectPath: env.root, config: { version: 1, workers: {} } },
          { paseo: mock.paseo },
        ),
      /not a registered Paseo project/,
    );
    assert.equal(
      (await server.invokeRpc(getProjectWorkforceRpc, { projectPath: env.projectDir }, { paseo: mock.paseo })).exists,
      true,
    );

    const events = [];
    const ac = new AbortController();
    const unsub = server.subscribe(factoryChangedSubscription, {}, {
      signal: ac.signal,
      push: async (event) => {
        events.push(event);
      },
    });

    // Background lifecycle events emit nothing
    await server.invokeHook("agent.create.after", { agent: makeHookAgent({ background: true, workspaceId: "ws_h" }) }, { paseo: mock.paseo });
    await sleep(180);
    assert.equal(events.length, 0);

    // Same-workspace burst debounces to 1 event with workspaceId
    await server.invokeHook("agent.create.after", { agent: makeHookAgent({ workspaceId: "ws_h" }) }, { paseo: mock.paseo });
    await server.invokeHook("agent.close.after", { agent: makeHookAgent({ workspaceId: "ws_h" }) }, { paseo: mock.paseo });
    await waitFor(() => events.length >= 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, "agent_lifecycle");
    assert.equal(events[0].workspaceId, "ws_h");

    // Multi-workspace burst debounces to 1 global event (workspaceId undefined)
    await server.invokeHook("agent.create.after", { agent: makeHookAgent({ workspaceId: "ws_h" }) }, { paseo: mock.paseo });
    await server.invokeHook("agent.archive.after", { agent: makeHookAgent({ workspaceId: "ws_other" }) }, { paseo: mock.paseo });
    await waitFor(() => events.length >= 2);
    assert.equal(events.length, 2);
    assert.equal(events[1].reason, "agent_lifecycle");
    assert.equal(events[1].workspaceId, undefined);

    // Abort stops delivery
    ac.abort();
    emitFactoryChange("sync");
    assert.equal(events.length, 2);
    unsub();

    // Cleanup cancels pending debounce timer and removes all hooks
    await server.invokeHook("agent.create.after", { agent: makeHookAgent({ workspaceId: "ws_h" }) }, { paseo: mock.paseo });
    cleanup();
    assert.equal(server.hookCount(), 0);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("agent.open.before injects deterministic prompts byte-for-byte across create/resume/refresh while tools keep live status", async () => {
  const env = await createTempEnv("paseo-factory-open-det-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const feBase = makeWorker({
      slug: "fe",
      name: "Frontend",
      teams: ["UX"],
      goal: "Build responsive UI.",
      whenToCall: "UI changes.",
    });
    const qaBase = makeWorker({
      slug: "qa",
      name: "QA",
      teams: ["UX", "QA"],
      goal: "Verify regressions.",
      whenToCall: "After code changes.",
    });
    const beBase = makeWorker({
      slug: "be",
      name: "Backend",
      teams: ["API"],
      goal: "Build APIs.",
      whenToCall: "API changes.",
    });

    await Promise.all([saveWorker(feBase), saveWorker(qaBase), saveWorker(beBase)]);
    const baseWorkforce = {
      version: 1,
      workers: {
        fe: {},
        qa: {},
        be: {},
      },
    };
    await writeProjectWorkforce(env.projectDir, baseWorkforce);

    const ws = makeWorkspace({
      id: "ws_det",
      projectId: "prj_det",
      projectDisplayName: "DetProj",
      projectRootPath: env.projectDir,
    });
    const projectEntry = {
      projectId: "prj_det",
      projectDisplayName: "DetProj",
      projectRootPath: env.projectDir,
    };

    const mockEmpty = createMockPaseo({
      workspaces: [ws],
      projects: [projectEntry],
      agents: [],
    });
    const mockPopulated = createMockPaseo({
      workspaces: [ws],
      projects: [projectEntry],
      agents: [
        makeAgent({ id: "agent_fe_run", workspaceId: "ws_det", status: "running", workerSlug: "fe", workerName: "Frontend", workerTeams: ["UX"] }),
        makeAgent({ id: "agent_fe_idle", workspaceId: "ws_det", status: "idle", workerSlug: "fe", workerName: "Frontend", workerTeams: ["UX"] }),
        makeAgent({ id: "agent_fe_closed", workspaceId: "ws_det", status: "closed", workerSlug: "fe", workerName: "Frontend", workerTeams: ["UX"] }),
        makeAgent({ id: "agent_qa_run", workspaceId: "ws_det", status: "running", workerSlug: "qa", workerName: "QA", workerTeams: ["UX", "QA"] }),
      ],
    });
    const mockShifted = createMockPaseo({
      workspaces: [ws],
      projects: [projectEntry],
      agents: [
        makeAgent({ id: "agent_qa_idle", workspaceId: "ws_det", status: "idle", workerSlug: "qa", workerName: "QA", workerTeams: ["UX", "QA"] }),
      ],
    });

    const expectedToolNames = [
      "prior_plugin_tool",
      "factory_list",
      "factory_call",
      "factory_message",
      "factory_message_team",
      "factory_get_context",
      "factory_skill_manage",
    ];
    const volatileStrings = [
      "agent_fe_run",
      "agent_fe_idle",
      "agent_fe_closed",
      "agent_qa_run",
      "agent_qa_idle",
      "Workspace status:",
      "active in this workspace",
      "[running]",
      "[idle]",
      "[closed]",
      "1 tab",
      "3 tabs",
      "inactive",
    ];

    const makeOpenReq = (overrides = {}) => ({
      agentId: "agent_open_1",
      workspaceId: "ws_det",
      provider: "synth-det-native",
      cwd: env.projectDir,
      reason: "create",
      purpose: "interactive",
      background: false,
      labels: {},
      metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
      capabilities: {
        tools: true,
        disabledTools: [],
        appendSystemPrompt: true,
        mcpServers: false,
      },
      appendSystemPrompt: ["Prior plugin instruction."],
      tools: [{ name: "prior_plugin_tool" }],
      ...overrides,
    });

    // 1. Byte-for-byte identical output across create/resume/refresh and varying live agent sets
    const resCreate = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "create" }) },
      { paseo: mockEmpty.paseo },
    );
    const resResume = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "resume" }) },
      { paseo: mockPopulated.paseo },
    );
    const resRefresh = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "refresh" }) },
      { paseo: mockShifted.paseo },
    );

    assert.equal(resCreate.appendSystemPrompt.length, 5);
    assert.deepEqual(resResume.appendSystemPrompt, resCreate.appendSystemPrompt);
    assert.deepEqual(resRefresh.appendSystemPrompt, resCreate.appendSystemPrompt);
    assert.equal(resCreate.appendSystemPrompt[0], "Prior plugin instruction.");

    const injectedText = resCreate.appendSystemPrompt.slice(1).join("\n\n");
    assert.equal((injectedText.match(/^## Worker Role:/gm) ?? []).length, 1);
    assert.equal((injectedText.match(/^## Worker Memory & Decisions$/gm) ?? []).length, 1);
    assert.equal((injectedText.match(/^## Worker Skills$/gm) ?? []).length, 1);
    assert.equal((injectedText.match(/^## Project Workforce Roster$/gm) ?? []).length, 1);
    for (const forbidden of volatileStrings) {
      assert.equal(injectedText.includes(forbidden), false, `Unexpected volatile text: ${forbidden}`);
    }

    assert.deepEqual(resCreate.tools.map((t) => t.name), expectedToolNames);
    assert.deepEqual(resResume.tools.map((t) => t.name), expectedToolNames);
    assert.deepEqual(resRefresh.tools.map((t) => t.name), expectedToolNames);

    // 2. Real changes (role goal edit and project assignment edit) DO change output deterministically
    await saveWorker({ ...feBase, goal: "Build fast accessible UI." });
    const afterGoalEmpty = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "refresh" }) },
      { paseo: mockEmpty.paseo },
    );
    const afterGoalPopulated = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "refresh" }) },
      { paseo: mockPopulated.paseo },
    );
    assert.notDeepEqual(afterGoalEmpty.appendSystemPrompt, resCreate.appendSystemPrompt);
    assert.deepEqual(afterGoalPopulated.appendSystemPrompt, afterGoalEmpty.appendSystemPrompt);
    assert.match(afterGoalEmpty.appendSystemPrompt.slice(1).join("\n\n"), /Build fast accessible UI\./);

    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        fe: {},
        qa: {},
      },
    });
    const afterAssign = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "refresh" }) },
      { paseo: mockPopulated.paseo },
    );
    assert.notDeepEqual(afterAssign.appendSystemPrompt, afterGoalEmpty.appendSystemPrompt);
    assert.doesNotMatch(afterAssign.appendSystemPrompt.slice(1).join("\n\n"), /@be/);

    // Restore base worker & workforce for remaining checks
    await saveWorker(feBase);
    await writeProjectWorkforce(env.projectDir, baseWorkforce);

    // 3. Non-worker agents get roster only (deterministic), and empty projects get neither
    const nonWorkerCreate = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "create", metadata: {}, labels: {} }) },
      { paseo: mockEmpty.paseo },
    );
    const nonWorkerResume = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ reason: "resume", metadata: {}, labels: {} }) },
      { paseo: mockPopulated.paseo },
    );
    assert.equal(nonWorkerCreate.appendSystemPrompt.length, 2);
    assert.deepEqual(nonWorkerResume.appendSystemPrompt, nonWorkerCreate.appendSystemPrompt);
    assert.equal(nonWorkerCreate.appendSystemPrompt[0], "Prior plugin instruction.");
    assert.doesNotMatch(nonWorkerCreate.appendSystemPrompt[1], /## Worker Role:/);
    assert.match(nonWorkerCreate.appendSystemPrompt[1], /## Project Workforce Roster/);
    for (const forbidden of volatileStrings) {
      assert.equal(
        nonWorkerCreate.appendSystemPrompt[1].includes(forbidden),
        false,
        `Unexpected volatile text in non-worker roster: ${forbidden}`,
      );
    }

    await writeProjectWorkforce(env.projectDir, { version: 1, workers: {} });
    const emptyProjNoTools = await server.invokeHook(
      "agent.open.before",
      {
        request: makeOpenReq({
          metadata: {},
          labels: {},
          capabilities: {
            tools: false,
            disabledTools: [],
            appendSystemPrompt: true,
            mcpServers: false,
          },
        }),
      },
      { paseo: mockEmpty.paseo },
    );
    assert.equal(emptyProjNoTools, undefined);

    const emptyProjWithTools = await server.invokeHook(
      "agent.open.before",
      { request: makeOpenReq({ metadata: {}, labels: {} }) },
      { paseo: mockEmpty.paseo },
    );
    assert.deepEqual(emptyProjWithTools.appendSystemPrompt, ["Prior plugin instruction."]);
    assert.deepEqual(emptyProjWithTools.tools.map((t) => t.name), expectedToolNames);

    // Restore base workforce
    await writeProjectWorkforce(env.projectDir, baseWorkforce);

    // 4. background and purpose: "history" opens are skipped with zero lookups
    const mockSkipped = createMockPaseo({
      workspaces: [ws],
      projects: [projectEntry],
      agents: [],
    });
    assert.equal(
      await server.invokeHook(
        "agent.open.before",
        { request: makeOpenReq({ background: true }) },
        { paseo: mockSkipped.paseo },
      ),
      undefined,
    );
    assert.equal(
      await server.invokeHook(
        "agent.open.before",
        { request: makeOpenReq({ purpose: "history" }) },
        { paseo: mockSkipped.paseo },
      ),
      undefined,
    );
    assert.equal(mockSkipped.calls.workspacesRefresh.length, 0);
    assert.equal(mockSkipped.calls.agentsList.length, 0);

    // 5. ACP/inline path skips native append on appendSystemPrompt: false and inline create, resumes natively
    const mockInline = createMockPaseo({
      workspaces: [ws],
      projects: [projectEntry],
      agents: [],
    });
    const noPromptRes = await server.invokeHook(
      "agent.open.before",
      {
        request: makeOpenReq({
          provider: "synth-det-noprompt",
          capabilities: {
            tools: true,
            disabledTools: ["factory_message_team"],
            appendSystemPrompt: false,
            mcpServers: false,
          },
        }),
      },
      { paseo: mockInline.paseo },
    );
    assert.equal(mockInline.calls.workspacesRefresh.length, 0);
    assert.equal(mockInline.calls.agentsList.length, 0);
    assert.deepEqual(noPromptRes.appendSystemPrompt, ["Prior plugin instruction."]);
    assert.deepEqual(
      noPromptRes.tools.map((t) => t.name),
      expectedToolNames.filter((name) => name !== "factory_message_team"),
    );

    const inlineCreateRes = await server.invokeHook(
      "agent.open.before",
      {
        request: makeOpenReq({
          provider: "synth-det-inline",
          reason: "create",
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe", inlineContextInjected: true } },
        }),
      },
      { paseo: mockInline.paseo },
    );
    assert.equal(mockInline.calls.workspacesRefresh.length, 0);
    assert.equal(mockInline.calls.agentsList.length, 0);
    assert.deepEqual(inlineCreateRes.appendSystemPrompt, ["Prior plugin instruction."]);
    assert.deepEqual(inlineCreateRes.tools.map((t) => t.name), expectedToolNames);

    const inlineResumeRes = await server.invokeHook(
      "agent.open.before",
      {
        request: makeOpenReq({
          provider: "synth-det-inline",
          reason: "resume",
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe", inlineContextInjected: true } },
        }),
      },
      { paseo: mockPopulated.paseo },
    );
    assert.deepEqual(inlineResumeRes.appendSystemPrompt, resResume.appendSystemPrompt);

    // 6. factory_list and factory_get_context STILL report live status, tab IDs/states, and team activeCount
    const tools = toolsByName();
    const listRes = await tools.get("factory_list").execute(
      {},
      makeToolContext(mockPopulated.paseo, { workspaceId: "ws_det", cwd: env.projectDir }),
    );
    assert.match(listRes.text, /agent_fe_idle \(idle\)/);
    assert.match(listRes.text, /agent_fe_run \(running\)/);
    assert.match(listRes.text, /agent_fe_closed \(closed\)/);
    assert.match(listRes.text, /agent_qa_run \(running\)/);
    assert.match(listRes.text, /Backend \(@be\).*Active: inactive/);
    const feEntry = listRes.structuredContent.assigned.find((entry) => entry.worker.slug === "fe");
    assert.deepEqual(
      feEntry.activeInstances.map((inst) => ({ id: inst.agentId, status: inst.status })),
      [
        { id: "agent_fe_idle", status: "idle" },
        { id: "agent_fe_run", status: "running" },
        { id: "agent_fe_closed", status: "closed" },
      ],
    );
    const listTeamCounts = Object.fromEntries(
      listRes.structuredContent.teams.map((t) => [t.slug, t.activeCount]),
    );
    assert.deepEqual(listTeamCounts, { api: 0, qa: 1, ux: 4 });

    const ctxRes = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(mockPopulated.paseo, {
        id: "agent_fe_run",
        workspaceId: "ws_det",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
      }),
    );
    assert.match(ctxRes.text, /active \(agent_fe_idle, agent_fe_run, agent_fe_closed\)/);
    assert.match(ctxRes.text, /active \(agent_qa_run\)/);
    assert.match(ctxRes.text, /Backend \(@be\) - inactive/);
    const ctxTeamCounts = Object.fromEntries(
      ctxRes.structuredContent.teams.map((t) => [t.slug, t.activeCount]),
    );
    assert.deepEqual(ctxTeamCounts, { api: 0, qa: 1, ux: 4 });
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("factory_get_context includes Success Criteria after Job Description when non-empty while factory_list and roster hooks omit it", async () => {
  const env = await createTempEnv("paseo-factory-sc-tools-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const criteria = "Zero flaky tests and <50ms p95.\nAll edge cases covered.";
    const qa = makeWorker({
      slug: "qa",
      name: "QA",
      teams: ["QA"],
      goal: "Guarantee quality.",
      jobDescription: "Write thorough tests.",
      successCriteria: criteria,
      whenToCall: "After implementation.",
      whatNotToDo: "Do not add slop tests.",
    });
    const ops = makeWorker({
      slug: "ops",
      name: "Ops",
      teams: ["Ops"],
      goal: "Keep daemons healthy.",
      jobDescription: "Monitor hosts.",
      successCriteria: "",
      whenToCall: "On outage.",
      whatNotToDo: "",
    });
    await Promise.all([saveWorker(qa), saveWorker(ops)]);
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        qa: {},
        ops: {},
      },
    });

    const ws = makeWorkspace({
      id: "ws_sc",
      title: "SC Workspace",
      projectId: "prj_sc",
      projectDisplayName: "SCProj",
      projectRootPath: env.projectDir,
    });
    const agents = [
      makeAgent({ id: "a_qa", workspaceId: "ws_sc", status: "idle", workerSlug: "qa", workerName: "QA", workerTeams: ["QA"] }),
      makeAgent({ id: "a_ops", workspaceId: "ws_sc", status: "idle", workerSlug: "ops", workerName: "Ops", workerTeams: ["Ops"] }),
    ];
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [{ projectId: "prj_sc", projectDisplayName: "SCProj", projectRootPath: env.projectDir }],
      agents,
    });
    const tools = toolsByName();

    // factory_get_context includes Success Criteria right after Job Description
    const qaCtx = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(mock.paseo, {
        id: "a_qa",
        workspaceId: "ws_sc",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "qa" } },
      }),
    );
    assert.ok(qaCtx.text.includes(`Success Criteria:\n${criteria}`));
    const jobIdx = qaCtx.text.indexOf("Job Description:");
    const scIdx = qaCtx.text.indexOf("Success Criteria:");
    const callIdx = qaCtx.text.indexOf("When to Call:");
    assert.ok(jobIdx !== -1 && jobIdx < scIdx && scIdx < callIdx);
    assert.equal(qaCtx.structuredContent.worker.successCriteria, criteria);

    // factory_get_context omits Success Criteria when empty
    const opsCtx = await tools.get("factory_get_context").execute(
      {},
      makeToolContext(mock.paseo, {
        id: "a_ops",
        workspaceId: "ws_sc",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "ops" } },
      }),
    );
    assert.equal(opsCtx.text.includes("Success Criteria:"), false);
    assert.equal(opsCtx.text.includes("Zero flaky tests"), false);

    // factory_list omits Success Criteria in both workspace and all_workspaces scopes
    const wsList = await tools.get("factory_list").execute(
      {},
      makeToolContext(mock.paseo, { workspaceId: "ws_sc", cwd: env.projectDir }),
    );
    assert.match(wsList.text, /Goal: Guarantee quality\./);
    assert.match(wsList.text, /When to call: After implementation\./);
    assert.equal(wsList.text.includes("Success Criteria"), false);
    assert.equal(wsList.text.includes("Zero flaky tests"), false);

    const allWsList = await tools.get("factory_list").execute(
      { scope: "all_workspaces" },
      makeToolContext(mock.paseo, { workspaceId: null }),
    );
    assert.equal(allWsList.text.includes("Success Criteria"), false);
    assert.equal(allWsList.text.includes("Zero flaky tests"), false);

    // agent.open.before: worker role prompt includes Success Criteria, roster prompt omits it
    const workerOpenRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a_qa",
          workspaceId: "ws_sc",
          provider: "synth-sc-native",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "qa" } },
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(workerOpenRes.appendSystemPrompt.length, 4);
    const [rolePrompt, memoryPrompt, skillsPrompt, rosterPrompt] = workerOpenRes.appendSystemPrompt;
    assert.match(memoryPrompt, /^## Worker Memory & Decisions/m);
    assert.match(skillsPrompt, /^## Worker Skills/m);
    assert.ok(rolePrompt.includes(`### Success Criteria\n\n${criteria}`));
    assert.ok(
      rolePrompt.indexOf("### Job Description") < rolePrompt.indexOf("### Success Criteria") &&
        rolePrompt.indexOf("### Success Criteria") < rolePrompt.indexOf("### When to Call"),
    );
    assert.equal(rosterPrompt.includes("Success Criteria"), false);
    assert.equal(rosterPrompt.includes("Zero flaky tests"), false);

    // Plain (non-worker) tab gets roster prompt without Success Criteria
    const plainOpenRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a_plain",
          workspaceId: "ws_sc",
          provider: "synth-sc-native",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: {},
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(plainOpenRes.appendSystemPrompt.length, 1);
    assert.equal(plainOpenRes.appendSystemPrompt[0].includes("Success Criteria"), false);
    assert.equal(plainOpenRes.appendSystemPrompt[0].includes("Zero flaky tests"), false);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("messaging tools reject queue in schema, describe steering defaults, and coerce non-interrupt activeTurnBehavior to steer at runtime", async () => {
  const tools = toolsByName();
  const schemaCases = [
    { name: "factory_call", base: { worker: "fe", message: "Check status" } },
    { name: "factory_message", base: { agentId: "a_fe", message: "Check status" } },
    { name: "factory_message_team", base: { team: "ux", message: "Check status" } },
  ];

  for (const { name, base } of schemaCases) {
    const tool = tools.get(name);
    assert.ok(tool, `Expected tool ${name}`);
    assert.equal(tool.input.safeParse(base).success, true, `${name} should accept omitted activeTurnBehavior`);
    assert.equal(
      tool.input.safeParse({ ...base, activeTurnBehavior: "steer" }).success,
      true,
      `${name} should accept steer`,
    );
    assert.equal(
      tool.input.safeParse({ ...base, activeTurnBehavior: "interrupt" }).success,
      true,
      `${name} should accept interrupt`,
    );
    assert.equal(
      tool.input.safeParse({ ...base, activeTurnBehavior: "queue" }).success,
      false,
      `${name} should reject queue`,
    );
    assert.equal(
      tool.input.safeParse({ ...base, activeTurnBehavior: "invalid" }).success,
      false,
      `${name} should reject unknown activeTurnBehavior`,
    );

    assert.equal(typeof tool.description, "string", `${name} should have a string description`);
    assert.match(tool.description, /steer/i, `${name} description should mention steering`);

    const field = tool.input.shape.activeTurnBehavior;
    const paramDesc =
      field?.description ??
      (typeof field?.unwrap === "function" ? field.unwrap()?.description : undefined);
    assert.equal(typeof paramDesc, "string", `${name}.activeTurnBehavior should have a description`);
    assert.ok(paramDesc.trim().length > 0, `${name}.activeTurnBehavior description should be non-empty`);
    assert.match(paramDesc, /steer/i, `${name}.activeTurnBehavior description should mention steering`);
    assert.match(paramDesc, /interrupt/i, `${name}.activeTurnBehavior description should mention interrupt`);
  }

  const env = await createTempEnv("paseo-factory-steer-enforce-");
  try {
    const fe = makeWorker({ slug: "fe", name: "Frontend", teams: ["UX"] });
    const ux2 = makeWorker({ slug: "ux2", name: "Designer", teams: ["UX"] });
    await Promise.all([saveWorker(fe), saveWorker(ux2)]);
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        fe: {},
        ux2: {},
      },
    });

    const ws = makeWorkspace({
      id: "ws_steer",
      title: "Steer Workspace",
      projectRootPath: env.projectDir,
    });
    const agents = [
      makeAgent({
        id: "a_fe",
        workspaceId: "ws_steer",
        status: "running",
        workerSlug: "fe",
        workerName: "Frontend",
        workerTeams: ["UX"],
      }),
      makeAgent({
        id: "a_ux2",
        workspaceId: "ws_steer",
        status: "running",
        workerSlug: "ux2",
        workerName: "Designer",
        workerTeams: ["UX"],
      }),
    ];
    const mock = createMockPaseo({ projects: [ws], workspaces: [ws], agents });
    const ctx = makeToolContext(mock.paseo, {
      id: "a_caller",
      workspaceId: "ws_steer",
      cwd: env.projectDir,
    });

    const matrix = [
      { label: "omitted", includeKey: false, expected: "steer" },
      { label: "steer", includeKey: true, value: "steer", expected: "steer" },
      { label: "runtime queue (bypassing Zod)", includeKey: true, value: "queue", expected: "steer" },
      { label: "runtime unknown (bypassing Zod)", includeKey: true, value: "defer", expected: "steer" },
      { label: "interrupt", includeKey: true, value: "interrupt", expected: "interrupt" },
    ];

    for (const testCase of matrix) {
      const extra = testCase.includeKey ? { activeTurnBehavior: testCase.value } : {};

      // 1. factory_call
      let before = mock.calls.agentsSend.length;
      const callRes = await tools.get("factory_call").execute(
        { worker: "fe", message: "Ping", ...extra },
        ctx,
      );
      assert.equal(callRes.isError, undefined, `factory_call (${testCase.label}) should succeed`);
      let sent = mock.calls.agentsSend.slice(before);
      assert.equal(sent.length, 1, `factory_call (${testCase.label}) should send once`);
      assert.equal(sent[0].agentId, "a_fe");
      assert.equal(
        sent[0].options.activeTurnBehavior,
        testCase.expected,
        `factory_call (${testCase.label}) should send ${testCase.expected}`,
      );

      // 2. factory_message (direct agentId)
      before = mock.calls.agentsSend.length;
      const directRes = await tools.get("factory_message").execute(
        { agentId: "a_fe", message: "Direct ping", ...extra },
        ctx,
      );
      assert.equal(directRes.isError, undefined, `factory_message agentId (${testCase.label}) should succeed`);
      sent = mock.calls.agentsSend.slice(before);
      assert.equal(sent.length, 1, `factory_message agentId (${testCase.label}) should send once`);
      assert.equal(sent[0].agentId, "a_fe");
      assert.equal(
        sent[0].options.activeTurnBehavior,
        testCase.expected,
        `factory_message agentId (${testCase.label}) should send ${testCase.expected}`,
      );

      // 3. factory_message (by worker handle)
      before = mock.calls.agentsSend.length;
      const handleRes = await tools.get("factory_message").execute(
        { worker: "fe", message: "Handle ping", ...extra },
        ctx,
      );
      assert.equal(handleRes.isError, undefined, `factory_message handle (${testCase.label}) should succeed`);
      sent = mock.calls.agentsSend.slice(before);
      assert.equal(sent.length, 1, `factory_message handle (${testCase.label}) should send once`);
      assert.equal(sent[0].agentId, "a_fe");
      assert.equal(
        sent[0].options.activeTurnBehavior,
        testCase.expected,
        `factory_message handle (${testCase.label}) should send ${testCase.expected}`,
      );

      // 4. factory_message_team
      before = mock.calls.agentsSend.length;
      const teamRes = await tools.get("factory_message_team").execute(
        { team: "ux", message: "Team ping", ...extra },
        ctx,
      );
      assert.equal(teamRes.isError, false, `factory_message_team (${testCase.label}) should succeed`);
      sent = mock.calls.agentsSend.slice(before);
      assert.equal(sent.length, 2, `factory_message_team (${testCase.label}) should send to both UX tabs`);
      assert.deepEqual(
        sent.map((entry) => entry.agentId).sort(),
        ["a_fe", "a_ux2"],
      );
      for (const entry of sent) {
        assert.equal(
          entry.options.activeTurnBehavior,
          testCase.expected,
          `factory_message_team (${testCase.label}) to ${entry.agentId} should send ${testCase.expected}`,
        );
      }
    }
  } finally {
    await env.cleanup();
  }
});

test("startOnly first-user-turn inline role context covers known inline, unknown non-native, native override, pre-injected prompt, archive, and teardown", async () => {
  const env = await createTempEnv("paseo-factory-first-turn-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);
  let cleanedUp = false;

  try {
    recordProviderAppendPromptSupport("synth-hook-inline", false);
    const workers = [
      makeWorker({ slug: "be", name: "Backend", provider: "synth-hook-inline" }),
      makeWorker({ slug: "unk", name: "Mystery", provider: "synth-mystery-provider" }),
      makeWorker({ slug: "nat", name: "Native", provider: "synth-guessed-acp" }),
      makeWorker({ slug: "pre", name: "PreInjected", provider: "synth-hook-inline" }),
    ];
    await Promise.all(workers.map((worker) => saveWorker(worker)));
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        be: {},
        unk: {},
        nat: {},
        pre: {},
      },
    });

    const ws = makeWorkspace({ id: "ws_first", projectId: "prj_first", projectRootPath: env.projectDir });
    const timelines = new Map();
    let hangSetMetadata = false;
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [{ projectId: "prj_first", projectDisplayName: "First", projectRootPath: env.projectDir }],
      onTimelineRefetch: (agentId) => ({ entries: timelines.get(agentId) ?? [] }),
      onAgentSetMetadata: () => (hangSetMetadata ? new Promise(() => {}) : undefined),
    });

    const openReq = (agentId, provider, metadata, appendSystemPrompt) => ({
      request: {
        agentId,
        workspaceId: "ws_first",
        provider,
        cwd: env.projectDir,
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata,
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt, mcpServers: false },
        tools: [],
      },
    });

    // 1. Known inline provider: delivers once on first user turn via steer send.
    const beRes = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_first",
      workerSlug: "be",
      startOnly: true,
      source: "ui",
    });
    const beCreate = mock.calls.agentsCreate.at(-1);
    assert.equal(beCreate.prompt, undefined);
    assert.equal(beCreate.metadata[WORKER_METADATA_KEY].inlineContextInjected, false);
    assert.equal(beCreate.metadata[WORKER_METADATA_KEY].pendingInlineContext, true);

    const beOpen = await server.invokeHook(
      "agent.open.before",
      openReq(beRes.agentId, "synth-hook-inline", beCreate.metadata, false),
      { paseo: mock.paseo },
    );
    assert.equal(beOpen?.appendSystemPrompt, undefined);

    timelines.set(beRes.agentId, [{ turnId: "t1", item: { type: "user_message", text: "Build API" } }]);
    await server.invokeHook(
      "agent.turn.before",
      { agent: makeHookAgent({ id: beRes.agentId, workspaceId: "ws_first", cwd: env.projectDir, metadata: beCreate.metadata }), turnId: "t1" },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.agentsSend.length, 1);
    assert.equal(mock.calls.agentsSend[0].agentId, beRes.agentId);
    assert.equal(mock.calls.agentsSend[0].options.activeTurnBehavior, "steer");
    assert.match(mock.calls.agentsSend[0].text, /\[Factory Workforce Context\][\s\S]*Backend \(@be\)[\s\S]*\[\/Factory Workforce Context\]/);
    const beMeta = mock.calls.agentsSetMetadata.findLast((c) => c.agentId === beRes.agentId)?.metadata[WORKER_METADATA_KEY];
    assert.equal(beMeta.inlineContextInjected, true);
    assert.equal(beMeta.pendingInlineContext, false);
    assert.ok(beMeta.contextFingerprint);

    await server.invokeHook(
      "agent.turn.before",
      { agent: makeHookAgent({ id: beRes.agentId, workspaceId: "ws_first", cwd: env.projectDir, metadata: beCreate.metadata }), turnId: "t2" },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.agentsSend.length, 1);

    // 2. Unknown provider lacking appendSystemPrompt: startOnly persists pendingInlineContext so agent.open.before races stay safe.
    const unkRes = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_first",
      workerSlug: "unk",
      startOnly: true,
      source: "ui",
    });
    const unkCreate = mock.calls.agentsCreate.at(-1);
    assert.equal(unkCreate.metadata[WORKER_METADATA_KEY].inlineContextInjected, false);
    assert.equal(unkCreate.metadata[WORKER_METADATA_KEY].pendingInlineContext, true);

    const unkOpen = await server.invokeHook(
      "agent.open.before",
      openReq(unkRes.agentId, "synth-mystery-provider", unkCreate.metadata, false),
      { paseo: mock.paseo },
    );
    assert.equal(unkOpen?.appendSystemPrompt, undefined);
    assert.equal(
      mock.calls.agentsSetMetadata.filter((c) => c.agentId === unkRes.agentId).length,
      0,
    );

    hangSetMetadata = false;
    await server.invokeHook(
      "agent.turn.before",
      { agent: makeHookAgent({ id: unkRes.agentId, workspaceId: "ws_first", cwd: env.projectDir, metadata: unkCreate.metadata }), turnId: "t1" },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.agentsSend.length, 2);
    assert.equal(mock.calls.agentsSend[1].agentId, unkRes.agentId);
    assert.equal(mock.calls.agentsSend[1].options.activeTurnBehavior, "steer");
    assert.match(mock.calls.agentsSend[1].text, /Mystery \(@unk\)/);
    const unkDoneMeta = mock.calls.agentsSetMetadata.findLast((c) => c.agentId === unkRes.agentId)?.metadata[WORKER_METADATA_KEY];
    assert.equal(unkDoneMeta.inlineContextInjected, true);
    assert.equal(unkDoneMeta.pendingInlineContext, false);

    // 3. Heuristic-inline provider turning out native: injects appendSystemPrompt, clears pending without awaiting, skips turn steer.
    const natRes = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_first",
      workerSlug: "nat",
      startOnly: true,
      source: "ui",
    });
    const natCreate = mock.calls.agentsCreate.at(-1);
    assert.equal(natCreate.metadata[WORKER_METADATA_KEY].pendingInlineContext, true);

    hangSetMetadata = true;
    const natOpen = await server.invokeHook(
      "agent.open.before",
      openReq(natRes.agentId, "synth-guessed-acp", natCreate.metadata, true),
      { paseo: mock.paseo },
    );
    assert.match((natOpen?.appendSystemPrompt ?? []).join("\n"), /Native \(@nat\)/);
    const natOpenMeta = mock.calls.agentsSetMetadata.findLast((c) => c.agentId === natRes.agentId)?.metadata[WORKER_METADATA_KEY];
    assert.equal(natOpenMeta.inlineContextInjected, false);
    assert.equal(natOpenMeta.pendingInlineContext, false);

    hangSetMetadata = false;
    await server.invokeHook(
      "agent.turn.before",
      { agent: makeHookAgent({ id: natRes.agentId, workspaceId: "ws_first", cwd: env.projectDir, metadata: natCreate.metadata }), turnId: "t1" },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.agentsSend.length, 2);

    // 4. First user prompt already containing [Factory Workforce Context] skips duplicate steer and clears pending.
    const preRes = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_first",
      workerSlug: "pre",
      startOnly: true,
      source: "ui",
    });
    const preCreate = mock.calls.agentsCreate.at(-1);
    timelines.set(preRes.agentId, [
      {
        turnId: "t_pre",
        item: {
          type: "user_message",
          text: "[Factory Workforce Context]\nAlready injected\n[/Factory Workforce Context]\nContinue",
        },
      },
    ]);
    await server.invokeHook(
      "agent.turn.before",
      { agent: makeHookAgent({ id: preRes.agentId, workspaceId: "ws_first", cwd: env.projectDir, metadata: preCreate.metadata }), turnId: "t_pre" },
      { paseo: mock.paseo },
    );
    assert.equal(mock.calls.agentsSend.length, 2);
    const preDoneMeta = mock.calls.agentsSetMetadata.findLast((c) => c.agentId === preRes.agentId)?.metadata[WORKER_METADATA_KEY];
    assert.equal(preDoneMeta.inlineContextInjected, true);
    assert.equal(preDoneMeta.pendingInlineContext, false);

    // 5. Archive and teardown evict deliveredInlineContextAgents entries.
    await server.invokeHook(
      "agent.archive.after",
      { agent: makeHookAgent({ id: beRes.agentId, workspaceId: "ws_first", cwd: env.projectDir }) },
      { paseo: mock.paseo },
    );
    const redeliveredAfterArchive = await deliverPendingInlineContextOnFirstTurn(
      mock.paseo,
      makeHookAgent({
        id: beRes.agentId,
        workspaceId: "ws_first",
        cwd: env.projectDir,
        metadata: beCreate.metadata,
      }),
      "t3",
    );
    assert.equal(redeliveredAfterArchive, true);

    await cleanup();
    cleanedUp = true;
    const redeliveredAfterTeardown = await deliverPendingInlineContextOnFirstTurn(
      mock.paseo,
      makeHookAgent({
        id: natRes.agentId,
        workspaceId: "ws_first",
        cwd: env.projectDir,
        metadata: natCreate.metadata,
      }),
      "t2",
    );
    assert.equal(redeliveredAfterTeardown, true);
  } finally {
    if (!cleanedUp) await cleanup();
    clearAllPendingInlineContextState();
    await env.cleanup();
  }
});
