import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  contextDriftRpc,
  knowledgeWriteRpc,
  previewRoleContextRpc,
} from "../shared/rpc.ts";
import { WORKER_METADATA_KEY } from "../shared/types.ts";
import {
  getRecordedAgentContextFingerprint,
  resolveWorkerContext,
} from "../server/context-resolver.ts";
import { DREAM_METADATA_KEY } from "../server/knowledge.ts";
import {
  recordProviderAppendPromptSupport,
  startOrMessageWorker,
} from "../server/orchestrator.ts";
import { saveWorker, writeProjectWorkforce } from "../server/storage.ts";
import { createFactoryTools } from "../server/tools.ts";
import {
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeAgent,
  makeWorker,
  makeHookAgent,
  makeWorkspace,
  waitFor,
} from "./helpers/mock-paseo.mjs";

test("append vs ACP/inline injection happens exactly once with Global before Project precedence", async () => {
  const env = await createTempEnv("factory-ctx-once-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    recordProviderAppendPromptSupport("synth-ctx-native", true);
    recordProviderAppendPromptSupport("synth-ctx-inline", false);

    const workerNative = makeWorker({
      slug: "fe-native",
      name: "FE Native",
      provider: "synth-ctx-native",
      globalMemoryEnabled: true,
      globalSkillsEnabled: true,
    });
    const workerInline = makeWorker({
      slug: "fe-inline",
      name: "FE Inline",
      provider: "synth-ctx-inline",
      globalMemoryEnabled: true,
      globalSkillsEnabled: true,
    });
    await Promise.all([saveWorker(workerNative), saveWorker(workerInline)]);
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        "fe-native": { projectMemoryEnabled: true, projectSkillsEnabled: true },
        "fe-inline": { projectMemoryEnabled: true, projectSkillsEnabled: true },
      },
    });

    const globalRoot = path.dirname(env.workersDir);
    for (const slug of ["fe-native", "fe-inline"]) {
      const gMem = path.join(globalRoot, "memory", slug, "memory.md");
      const pMem = path.join(env.projectDir, ".paseo-factory", "workers", slug, "memory.md");
      await mkdir(path.dirname(gMem), { recursive: true });
      await mkdir(path.dirname(pMem), { recursive: true });
      await writeFile(gMem, `GLOBAL_MEM_${slug}\n`, "utf8");
      await writeFile(pMem, `PROJECT_MEM_${slug}\n`, "utf8");
    }

    const ws = makeWorkspace({ id: "ws_ctx", projectId: "prj_ctx", projectDisplayName: "CtxProj", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_ctx", projectDisplayName: "CtxProj", projectRootPath: env.projectDir }],
      workspaces: [ws],
    });

    // 1. Native path: startOrMessageWorker does NOT inline; open.before appends once
    const startedNative = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_ctx",
      workerSlug: "fe-native",
      message: "Hello native",
    });
    const nativeCreate = mock.calls.agentsCreate[0];
    assert.equal(nativeCreate.metadata[WORKER_METADATA_KEY].inlineContextInjected, false);
    assert.doesNotMatch(nativeCreate.prompt, /\[Factory Workforce Context\]/);

    const openNative = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: startedNative.agentId,
          workspaceId: "ws_ctx",
          provider: "synth-ctx-native",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: nativeCreate.labels,
          metadata: nativeCreate.metadata,
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    const nativeAppended = openNative.appendSystemPrompt.join("\n\n");
    assert.ok(nativeAppended.indexOf("GLOBAL_MEM_fe-native") < nativeAppended.indexOf("PROJECT_MEM_fe-native"));
    assert.match(nativeAppended, /Precedence:.*Project memory and decisions override Global/);
    assert.equal(openNative.tools.length, 6);

    // 2. Inline path: startOrMessageWorker injects once; open.before reason="create" appends ZERO prompts
    const startedInline = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_ctx",
      workerSlug: "fe-inline",
      message: "Hello inline",
    });
    const inlineCreate = mock.calls.agentsCreate[1];
    assert.equal(inlineCreate.metadata[WORKER_METADATA_KEY].inlineContextInjected, true);
    assert.match(inlineCreate.metadata[WORKER_METADATA_KEY].contextFingerprint, /^[a-f0-9]{64}$/);
    assert.equal((inlineCreate.prompt.match(/\[Factory Workforce Context\]/g) ?? []).length, 1);
    assert.match(inlineCreate.prompt, /GLOBAL_MEM_fe-inline/);
    assert.match(inlineCreate.prompt, /PROJECT_MEM_fe-inline/);

    const openInline = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: startedInline.agentId,
          workspaceId: "ws_ctx",
          provider: "synth-ctx-inline",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: inlineCreate.labels,
          metadata: inlineCreate.metadata,
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(openInline.appendSystemPrompt, undefined);
    assert.equal(openInline.tools.length, 6);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("fingerprint parity across all resolvers and contextDriftRpc detects real changes while ignoring transient/disabled state", async () => {
  const env = await createTempEnv("factory-drift-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    recordProviderAppendPromptSupport("synth-drift-native", true);
    const worker = makeWorker({
      slug: "fe",
      name: "FE",
      modelConfigMode: "profile",
      agentProfileId: "prof_1",
      provider: "",
      globalMemoryEnabled: false,
      globalSkillsEnabled: false,
    });
    const mate = makeWorker({ slug: "qa", name: "QA", teams: ["QA"] });
    await Promise.all([saveWorker(worker), saveWorker(mate)]);
    const assignment = { projectMemoryEnabled: true, projectSkillsEnabled: true };
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: { fe: assignment, qa: {} },
    });

    const profileState = {
      id: "prof_1",
      name: "Main Profile",
      provider: "synth-drift-native",
      model: "m1",
      modeId: "auto",
      thinkingOptionId: "medium",
      systemPrompt: "base",
    };
    const ws = makeWorkspace({ id: "ws_dr", projectId: "prj_dr", projectDisplayName: "DriftProj", projectRootPath: env.projectDir });
    let liveAgents = [
      makeAgent({ id: "agent_fe", workspaceId: "ws_dr", status: "idle", workerSlug: "fe", workerName: "FE" }),
    ];

    const makeMock = () =>
      createMockPaseo({
        projects: [{ projectId: "prj_dr", projectDisplayName: "DriftProj", projectRootPath: env.projectDir }],
        workspaces: [ws],
        agents: liveAgents,
        agentProfiles: [{ ...profileState }],
      });

    const mock = makeMock();
    const projTarget = { scope: "project", projectPath: env.projectDir, workerSlug: "fe" };
    const globalTarget = { scope: "global", workerSlug: "fe" };

    // 1. Fingerprint parity across preview, resolveWorkerContext, factory_get_context, and open.before
    const preview = await server.invokeRpc(
      previewRoleContextRpc,
      { workerSlug: "fe", workspaceId: "ws_dr" },
      { paseo: mock.paseo },
    );
    const direct = await resolveWorkerContext({
      paseo: mock.paseo,
      worker,
      assigned: [
        { worker, isDefault: false, activeInstances: [] },
        { worker: mate, isDefault: false, activeInstances: [] },
      ],
      assignment,
      projectPath: env.projectDir,
      projectName: "DriftProj",
      isAssignedWorker: true,
    });
    const getCtxTool = createFactoryTools().find((t) => t.name === "factory_get_context");
    const toolCtx = await getCtxTool.execute(
      {},
      {
        paseo: mock.paseo,
        agent: makeHookAgent({
          id: "agent_fe",
          workspaceId: "ws_dr",
          cwd: env.projectDir,
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
        }),
        notifications: {},
        signal: new AbortController().signal,
      },
    );
    assert.equal(preview.contextFingerprint, direct.contextFingerprint);
    assert.equal(toolCtx.structuredContent.contextFingerprint, direct.contextFingerprint);

    // Open hook records baseline fingerprint
    await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "agent_fe",
          workspaceId: "ws_dr",
          provider: "synth-drift-native",
          cwd: env.projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    const recorded = await waitFor(() => getRecordedAgentContextFingerprint("agent_fe"));
    assert.equal(recorded.fingerprint, direct.contextFingerprint);
    assert.deepEqual(
      await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: mock.paseo }),
      { workerSlug: "fe", stale: false },
    );

    // 2. Non-drift mutations keep stale === false
    liveAgents = [
      ...liveAgents,
      makeAgent({ id: "agent_fe_2", workspaceId: "ws_dr", status: "running", workerSlug: "fe", workerName: "FE" }),
      makeAgent({ id: "agent_qa", workspaceId: "ws_dr", status: "running", workerSlug: "qa", workerName: "QA" }),
    ];
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: globalTarget, file: { kind: "memory" }, expectedRevision: null, text: "disabled global mem\n" },
      { paseo: makeMock().paseo },
    );
    assert.deepEqual(
      await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo }),
      { workerSlug: "fe", stale: false },
    );

    // Helper to reset recorded fingerprint via open.before before each real-drift check
    async function rebaseline() {
      const m = makeMock();
      await server.invokeHook(
        "agent.open.before",
        {
          request: {
            agentId: "agent_fe",
            workspaceId: "ws_dr",
            provider: "synth-drift-native",
            cwd: env.projectDir,
            reason: "refresh",
            purpose: "interactive",
            background: false,
            labels: {},
            metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
            capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
            tools: [],
          },
        },
        { paseo: m.paseo },
      );
      await waitFor(async () => {
        const drift = await server.invokeRpc(
          contextDriftRpc,
          { workspaceId: "ws_dr", agentId: "agent_fe" },
          { paseo: m.paseo },
        );
        return drift.stale === false;
      });
    }

    // 3a. Enabled project memory.md edit -> stale: true
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "memory" }, expectedRevision: null, text: "mem-v1\n" },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3b. Creating an enabled project topic file -> stale: true, editing its body -> stale: false
    await rebaseline();
    const topicWrite = await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "topic", id: "topic-a" }, expectedRevision: null, text: "topic\n" },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    await rebaseline();
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "topic", id: "topic-a" }, expectedRevision: topicWrite.revision, text: "topic body updated\n" },
      { paseo: makeMock().paseo },
    );
    assert.deepEqual(
      await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo }),
      { workerSlug: "fe", stale: false },
    );

    // 3b2. Creating decisions-archive.md -> stale: true (archiveExists changed), editing its body -> stale: false
    await rebaseline();
    const archWrite = await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "archive" }, expectedRevision: null, text: "archived 1\n" },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    await rebaseline();
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "archive" }, expectedRevision: archWrite.revision, text: "archived 1\narchived 2\n" },
      { paseo: makeMock().paseo },
    );
    assert.deepEqual(
      await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo }),
      { workerSlug: "fe", stale: false },
    );

    // 3c. Creating an enabled project skill -> stale: true, and modifying its supporting file -> stale: true
    await rebaseline();
    await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "proj-drift", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: proj-drift\n---\n",
      },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    await rebaseline();
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "skill", id: "proj-drift", path: "ref.md" }, expectedRevision: null, text: "ref\n" },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3d. Effective profile change -> stale: true
    await rebaseline();
    profileState.model = "m2";
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3e. Worker definition edit -> stale: true
    await rebaseline();
    await saveWorker({ ...worker, goal: "New goal!" });
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3f. Teammate roster edit -> stale: true
    await rebaseline();
    await writeProjectWorkforce(env.projectDir, { version: 1, workers: { fe: assignment } });
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 4. Non-worker, background, dream agents return { workerSlug: null, stale: false }
    liveAgents.push(
      makeAgent({ id: "a_plain", workspaceId: "ws_dr", title: "Plain" }),
      makeAgent({ id: "a_bg", workspaceId: "ws_dr", background: true, workerSlug: "fe" }),
      makeAgent({ id: "a_dr", workspaceId: "ws_dr", metadata: { [DREAM_METADATA_KEY]: "d1", [WORKER_METADATA_KEY]: { workerSlug: "fe" } } }),
    );
    for (const id of ["a_plain", "a_bg", "a_dr"]) {
      assert.deepEqual(
        await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: id }, { paseo: makeMock().paseo }),
        { workerSlug: null, stale: false },
      );
    }

    // 5. agent.archive.after clears persisted fingerprint
    await server.invokeHook(
      "agent.archive.after",
      { agent: makeHookAgent({ id: "agent_fe", workspaceId: "ws_dr" }) },
      { paseo: makeMock().paseo },
    );
    // Allow fire-and-forget unlink/write to complete
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await getRecordedAgentContextFingerprint("agent_fe"), null);
  } finally {
    cleanup();
    await env.cleanup();
  }
});
