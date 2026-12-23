import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  contextDriftRpc,
  knowledgeWriteRpc,
  previewRoleContextRpc,
  sharedSkillSetEnabledRpc,
} from "../shared/rpc.ts";
import { ENGINEER_METADATA_KEY } from "../shared/types.ts";
import {
  getRecordedAgentContextFingerprint,
  resolveEngineerContext,
} from "../server/context-resolver.ts";
import { DREAM_METADATA_KEY } from "../server/knowledge.ts";
import {
  recordProviderAppendPromptSupport,
  startOrMessageEngineer,
} from "../server/orchestrator.ts";
import { saveEngineer, writeProjectTeam } from "../server/storage.ts";
import { createEngineerTools } from "../server/tools.ts";
import {
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeAgent,
  makeEngineer,
  makeHookAgent,
  makeWorkspace,
  waitFor,
} from "./helpers/mock-paseo.mjs";

test("append vs ACP/inline injection happens exactly once with Global before Project precedence and pending _shared excluded", async () => {
  const env = await createTempEnv("paseo-engineers-ctx-once-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    recordProviderAppendPromptSupport("synth-ctx-native", true);
    recordProviderAppendPromptSupport("synth-ctx-inline", false);

    const engNative = makeEngineer({
      slug: "fe-native",
      name: "FE Native",
      provider: "synth-ctx-native",
      globalMemoryEnabled: true,
      globalSkillsEnabled: true,
    });
    const engInline = makeEngineer({
      slug: "fe-inline",
      name: "FE Inline",
      provider: "synth-ctx-inline",
      globalMemoryEnabled: true,
      globalSkillsEnabled: true,
    });
    await Promise.all([saveEngineer(engNative), saveEngineer(engInline)]);
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: {
        "fe-native": { instructions: "Native rules.", projectMemoryEnabled: true, projectSkillsEnabled: true },
        "fe-inline": { instructions: "Inline rules.", projectMemoryEnabled: true, projectSkillsEnabled: true },
      },
    });

    const globalRoot = path.dirname(env.engineersDir);
    for (const slug of ["fe-native", "fe-inline"]) {
      const gMem = path.join(globalRoot, "memory", slug, "memory.md");
      const pMem = path.join(env.projectDir, ".paseo", "engineers", slug, "memory.md");
      await mkdir(path.dirname(gMem), { recursive: true });
      await mkdir(path.dirname(pMem), { recursive: true });
      await writeFile(gMem, `GLOBAL_MEM_${slug}\n`, "utf8");
      await writeFile(pMem, `PROJECT_MEM_${slug}\n`, "utf8");
    }
    const pendingShared = path.join(globalRoot, "skills", "_shared", "pending-ctx", "SKILL.md");
    await mkdir(path.dirname(pendingShared), { recursive: true });
    await writeFile(pendingShared, "---\nname: pending-ctx\ndescription: Pending\n---\n", "utf8");

    const ws = makeWorkspace({ id: "ws_ctx", projectId: "prj_ctx", projectDisplayName: "CtxProj", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_ctx", projectDisplayName: "CtxProj", projectRootPath: env.projectDir }],
      workspaces: [ws],
    });

    // 1. Native path: startOrMessageEngineer does NOT inline; open.before appends once
    const startedNative = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_ctx",
      engineerSlug: "fe-native",
      message: "Hello native",
    });
    const nativeCreate = mock.calls.agentsCreate[0];
    assert.equal(nativeCreate.metadata[ENGINEER_METADATA_KEY].inlineContextInjected, false);
    assert.doesNotMatch(nativeCreate.prompt, /\[Engineering Team Context\]/);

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
    assert.equal(nativeAppended.includes("pending-ctx"), false);
    assert.equal(openNative.tools.length, 6);

    // 2. Inline path: startOrMessageEngineer injects once; open.before reason="create" appends ZERO prompts
    const startedInline = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_ctx",
      engineerSlug: "fe-inline",
      message: "Hello inline",
    });
    const inlineCreate = mock.calls.agentsCreate[1];
    assert.equal(inlineCreate.metadata[ENGINEER_METADATA_KEY].inlineContextInjected, true);
    assert.match(inlineCreate.metadata[ENGINEER_METADATA_KEY].contextFingerprint, /^[a-f0-9]{64}$/);
    assert.equal((inlineCreate.prompt.match(/\[Engineering Team Context\]/g) ?? []).length, 1);
    assert.match(inlineCreate.prompt, /GLOBAL_MEM_fe-inline/);
    assert.match(inlineCreate.prompt, /PROJECT_MEM_fe-inline/);
    assert.equal(inlineCreate.prompt.includes("pending-ctx"), false);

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
  const env = await createTempEnv("paseo-engineers-drift-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    recordProviderAppendPromptSupport("synth-drift-native", true);
    const eng = makeEngineer({
      slug: "fe",
      name: "FE",
      modelConfigMode: "profile",
      agentProfileId: "prof_1",
      provider: "",
      globalMemoryEnabled: false,
      globalSkillsEnabled: false,
    });
    const mate = makeEngineer({ slug: "qa", name: "QA", guilds: ["QA"] });
    await Promise.all([saveEngineer(eng), saveEngineer(mate)]);
    const assignment = { instructions: "Initial rule.", projectMemoryEnabled: true, projectSkillsEnabled: true };
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: assignment, qa: { instructions: "" } },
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
      makeAgent({ id: "agent_fe", workspaceId: "ws_dr", status: "idle", engineerSlug: "fe", engineerName: "FE" }),
    ];

    const makeMock = () =>
      createMockPaseo({
        projects: [{ projectId: "prj_dr", projectDisplayName: "DriftProj", projectRootPath: env.projectDir }],
        workspaces: [ws],
        agents: liveAgents,
        agentProfiles: [{ ...profileState }],
      });

    const mock = makeMock();
    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const globalTarget = { scope: "global", engineerSlug: "fe" };
    const sharedTarget = { scope: "shared" };

    // 1. Fingerprint parity across preview, resolveEngineerContext, engineers_get_context, and open.before
    const preview = await server.invokeRpc(
      previewRoleContextRpc,
      { engineerSlug: "fe", workspaceId: "ws_dr" },
      { paseo: mock.paseo },
    );
    const direct = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [
        { engineer: eng, projectInstructions: assignment.instructions, isDefault: false, activeInstances: [] },
        { engineer: mate, projectInstructions: "", isDefault: false, activeInstances: [] },
      ],
      assignment,
      projectPath: env.projectDir,
      projectName: "DriftProj",
      isAssignedEngineer: true,
    });
    const getCtxTool = createEngineerTools().find((t) => t.name === "engineers_get_context");
    const toolCtx = await getCtxTool.execute(
      {},
      {
        paseo: mock.paseo,
        agent: makeHookAgent({
          id: "agent_fe",
          workspaceId: "ws_dr",
          cwd: env.projectDir,
          metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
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
          metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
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
      { engineerSlug: "fe", stale: false },
    );

    // 2. Non-drift mutations keep stale === false
    liveAgents = [
      ...liveAgents,
      makeAgent({ id: "agent_fe_2", workspaceId: "ws_dr", status: "running", engineerSlug: "fe", engineerName: "FE" }),
      makeAgent({ id: "agent_qa", workspaceId: "ws_dr", status: "running", engineerSlug: "qa", engineerName: "QA" }),
    ];
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: globalTarget, file: { kind: "memory" }, expectedRevision: null, text: "disabled global mem\n" },
      { paseo: makeMock().paseo },
    );
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const pendingSkill = await skillTool.execute(
      { action: "create", scope: "shared", id: "pending-drift", text: "---\nname: pending-drift\n---\n" },
      {
        paseo: makeMock().paseo,
        agent: makeHookAgent({
          id: "agent_fe",
          workspaceId: "ws_dr",
          cwd: env.projectDir,
          metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
        }),
        notifications: {},
        signal: new AbortController().signal,
      },
    );
    assert.equal(pendingSkill.structuredContent.enabled, false);
    assert.deepEqual(
      await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo }),
      { engineerSlug: "fe", stale: false },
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
            metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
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
      { engineerSlug: "fe", stale: false },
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
      { engineerSlug: "fe", stale: false },
    );

    // 3c. Enabling a _shared skill -> stale: true, and modifying its supporting file -> stale: true
    await rebaseline();
    await server.invokeRpc(
      sharedSkillSetEnabledRpc,
      { id: "pending-drift", enabled: true, expectedRevision: pendingSkill.structuredContent.revision },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    await rebaseline();
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: sharedTarget, file: { kind: "skill", id: "pending-drift", path: "ref.md" }, expectedRevision: null, text: "ref\n" },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3c2. UI-created _shared skill activates immediately -> stale: true
    await rebaseline();
    await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: "ui-active-drift", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: ui-active-drift\n---\n",
      },
      { paseo: makeMock().paseo },
    );
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3d. Effective profile change -> stale: true
    await rebaseline();
    profileState.model = "m2";
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3e. Engineer definition edit -> stale: true
    await rebaseline();
    await saveEngineer({ ...eng, goal: "New goal!" });
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 3f. Teammate roster edit -> stale: true
    await rebaseline();
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: assignment } });
    assert.equal((await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: "agent_fe" }, { paseo: makeMock().paseo })).stale, true);

    // 4. Non-engineer, background, dream agents return { engineerSlug: null, stale: false }
    liveAgents.push(
      makeAgent({ id: "a_plain", workspaceId: "ws_dr", title: "Plain" }),
      makeAgent({ id: "a_bg", workspaceId: "ws_dr", background: true, engineerSlug: "fe" }),
      makeAgent({ id: "a_dr", workspaceId: "ws_dr", metadata: { [DREAM_METADATA_KEY]: "d1", [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } } }),
    );
    for (const id of ["a_plain", "a_bg", "a_dr"]) {
      assert.deepEqual(
        await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_dr", agentId: id }, { paseo: makeMock().paseo }),
        { engineerSlug: null, stale: false },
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
