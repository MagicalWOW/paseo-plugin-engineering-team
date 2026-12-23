import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  contextDriftRpc,
  dreamSettingsGetRpc,
  dreamSettingsSaveRpc,
  dreamStartRpc,
  journalGetRpc,
  journalListRpc,
  journalUndoRpc,
  knowledgeListRpc,
  knowledgeWriteRpc,
  learnRpc,
  saveEngineerRpc,
  saveProjectTeamRpc,
} from "../shared/rpc.ts";
import { ENGINEER_METADATA_KEY } from "../shared/types.ts";
import {
  getDreamStateForTarget,
  recoverAbandonedDreamJobs,
  resolveDreamAgentConfig,
} from "../server/dreaming.ts";
import { clearAllTurnBaselines } from "../server/journal.ts";
import { DREAM_METADATA_KEY, MAX_MEMORY_FILE_BYTES } from "../server/knowledge.ts";
import { handleTurnMentions } from "../server/mentions.ts";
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

function makeLines(count, prefix = "note") {
  return `${Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`).join("\n")}\n`;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("dreaming is threshold-only, has no timers, returns immediately without holding locks, and ignores dream agents across all hooks/RPCs", async () => {
  const dreamingSrc = await readFile(
    path.resolve(import.meta.dirname, "../server/dreaming.ts"),
    "utf8",
  );
  assert.doesNotMatch(dreamingSrc, /\bsetInterval\s*\(/);
  assert.doesNotMatch(dreamingSrc, /\bsetTimeout\s*\(/);

  const env = await createTempEnv("paseo-engineers-dream-thresh-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", provider: "codex", model: "gpt-5.4" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true, projectSkillsEnabled: true } },
    });
    const target = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const memPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    const decPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "decisions.md");
    await mkdir(path.dirname(memPath), { recursive: true });

    const ws = makeWorkspace({ id: "ws_d1", projectId: "prj_d1", projectRootPath: env.projectDir });
    const engAgent = makeAgent({ id: "agent_fe", workspaceId: "ws_d1", engineerSlug: "fe", engineerName: "FE" });
    const hookEng = makeHookAgent({
      id: "agent_fe",
      workspaceId: "ws_d1",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });

    const runGate = createDeferred();
    let seenScratchDir = null;
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_d1", projectDisplayName: "D1", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [engAgent],
      onAgentRun: async (_id, _prompt, _opts, payload) => {
        seenScratchDir = payload.cwd;
        await runGate.promise;
        return {
          status: "idle",
          lastMessage: JSON.stringify({
            memory: "# Consolidated memory\n",
            decisions: "# Active decisions\n",
            topics: [],
            archiveAppend: "",
          }),
        };
      },
    });

    // Exact 200 lines and 24,000 bytes -> NO auto dream queued
    await writeFile(memPath, makeLines(200), "utf8");
    await writeFile(decPath, "x".repeat(24_000), "utf8");
    await server.invokeHook("agent.turn.before", { agent: hookEng, turnId: "t_200" }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.after", { agent: hookEng, turnId: "t_200" }, { paseo: mock.paseo });
    await new Promise((r) => setImmediate(r));
    assert.equal(mock.calls.standaloneAgentsCreate.length, 0);

    // 201 lines in memory.md -> turn.after returns BEFORE standaloneAgentsCreate executes
    await writeFile(memPath, makeLines(201), "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookEng, turnId: "t_201" }, { paseo: mock.paseo });
    assert.equal(mock.calls.standaloneAgentsCreate.length, 0, "Hook must defer dream execution via setImmediate");

    await waitFor(() => mock.calls.standaloneAgentsCreate.length === 1);
    const createPayload = mock.calls.standaloneAgentsCreate[0];
    assert.equal(createPayload.background, true);
    assert.equal(typeof createPayload.metadata[DREAM_METADATA_KEY], "string");
    assert.ok(createPayload.cwd.startsWith(path.join(env.dataDir, "dream-scratch")));

    // While handle.run is paused, target lock is NOT held -> UI write to topic succeeds immediately
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target, file: { kind: "topic", id: "live-note" }, expectedRevision: null, text: "no deadlock\n" },
      { paseo: mock.paseo },
    );

    runGate.resolve();
    await waitFor(async () => {
      const list = await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo });
      return list.dream?.status === "completed";
    });
    assert.equal(mock.calls.agentsArchive.length, 1);
    assert.equal(seenScratchDir && existsSync(seenScratchDir), false);

    // Anti-recursion: dream-marked agent (even with background: false) is ignored by ALL 7 hooks + mentions + tools/RPCs
    const dreamAgent = {
      id: "agent_dream_fake",
      workspaceId: "ws_d1",
      parentAgentId: null,
      provider: "codex",
      cwd: env.projectDir,
      title: "Dream",
      background: false,
      metadata: { [DREAM_METADATA_KEY]: "dream-999", [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    };
    const dreamMock = createMockPaseo({
      projects: [{ projectId: "prj_d1", projectDisplayName: "D1", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [engAgent, dreamAgent],
      timelines: { agent_dream_fake: [{ turnId: "t_dream", item: { type: "user_message", text: "@fe help" } }] },
    });

    assert.equal(
      await server.invokeHook("agent.create.before", { request: { config: {}, metadata: dreamAgent.metadata } }, { paseo: dreamMock.paseo }),
      undefined,
    );
    assert.equal(
      await server.invokeHook(
        "agent.open.before",
        {
          request: {
            agentId: dreamAgent.id,
            workspaceId: "ws_d1",
            provider: "codex",
            cwd: env.projectDir,
            reason: "create",
            purpose: "interactive",
            background: false,
            labels: {},
            metadata: dreamAgent.metadata,
            capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
            tools: [],
          },
        },
        { paseo: dreamMock.paseo },
      ),
      undefined,
    );
    await server.invokeHook("agent.create.after", { agent: dreamAgent }, { paseo: dreamMock.paseo });
    await server.invokeHook("agent.close.after", { agent: dreamAgent }, { paseo: dreamMock.paseo });
    await server.invokeHook("agent.archive.after", { agent: dreamAgent }, { paseo: dreamMock.paseo });
    await server.invokeHook("agent.turn.before", { agent: dreamAgent, turnId: "t_dream" }, { paseo: dreamMock.paseo });
    await server.invokeHook("agent.turn.after", { agent: dreamAgent, turnId: "t_dream" }, { paseo: dreamMock.paseo });
    await handleTurnMentions(dreamMock.paseo, dreamAgent, "t_dream");
    assert.equal(dreamMock.calls.agentsSend.length, 0);
    assert.equal(dreamMock.calls.standaloneAgentsCreate.length, 0);

    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const toolRes = await skillTool.execute(
      { action: "list" },
      { paseo: dreamMock.paseo, agent: dreamAgent, notifications: {}, signal: new AbortController().signal },
    );
    assert.equal(toolRes.isError, true);
    assert.match(toolRes.text, /DISABLED/);

    await assert.rejects(
      () => server.invokeRpc(dreamStartRpc, { workspaceId: "ws_d1", agentId: dreamAgent.id, scope: "project" }, { paseo: dreamMock.paseo }),
      /DISABLED/,
    );
    await assert.rejects(
      () => server.invokeRpc(learnRpc, { workspaceId: "ws_d1", agentId: dreamAgent.id, scope: "project", instructions: "" }, { paseo: dreamMock.paseo }),
      /DISABLED/,
    );
    assert.deepEqual(
      await server.invokeRpc(contextDriftRpc, { workspaceId: "ws_d1", agentId: dreamAgent.id }, { paseo: dreamMock.paseo }),
      { engineerSlug: null, stale: false },
    );
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("dream settings RPC and resolveDreamAgentConfig priority chain", async () => {
  const env = await createTempEnv("paseo-engineers-dream-model-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    // Settings round-trip + CONFLICT
    const initial = await server.invokeRpc(dreamSettingsGetRpc, {}, { paseo: createMockPaseo().paseo });
    assert.deepEqual(initial, { config: { mode: "inherit" }, revision: null });

    const saved = await server.invokeRpc(
      dreamSettingsSaveRpc,
      { config: { mode: "custom", provider: "codex", model: "gpt-5.4-mini" }, expectedRevision: null },
      { paseo: createMockPaseo().paseo },
    );
    assert.equal(typeof saved.revision, "string");
    await assert.rejects(
      () =>
        server.invokeRpc(
          dreamSettingsSaveRpc,
          { config: { mode: "inherit" }, expectedRevision: null },
          { paseo: createMockPaseo().paseo },
        ),
      /CONFLICT/,
    );

    const mock = createMockPaseo({
      agentProfiles: [
        {
          id: "prof_dream",
          name: "Dream Prof",
          provider: "claude",
          model: "haiku",
          modeId: "read-only",
          thinkingOptionId: "low",
          featureValues: { a: 1 },
          options: { b: 2 },
        },
        {
          id: "prof_eng",
          name: "Eng Prof",
          provider: "codex",
          model: "gpt-5.4",
        },
      ],
      providerSnapshot: [
        { provider: "disabled-p", enabled: false, status: "ready" },
        { provider: "down-p", enabled: true, status: "error" },
        {
          provider: "fallback-p",
          enabled: true,
          status: "ready",
          models: [{ id: "def-m", isDefault: true, isSelectable: true }],
        },
      ],
    });

    const customEng = makeEngineer({
      provider: "gemini",
      model: "2.5-pro",
      modeId: "plan",
      thinkingOptionId: "high",
      providerOptions: { strict: true },
    });
    const profileEng = makeEngineer({ modelConfigMode: "profile", agentProfileId: "prof_eng", provider: "" });
    const bareEng = makeEngineer({ modelConfigMode: "custom", provider: "", model: "" });

    // 1. Dream profile override wins
    assert.deepEqual(
      await resolveDreamAgentConfig(mock.paseo, customEng, { mode: "profile", profileId: "prof_dream" }),
      { provider: "claude/haiku", modeId: "read-only", thinkingOptionId: "low", options: { a: 1, b: 2 } },
    );
    // Missing explicit dream profile fails visibly
    await assert.rejects(
      () => resolveDreamAgentConfig(mock.paseo, customEng, { mode: "profile", profileId: "missing" }),
      /UNAVAILABLE/,
    );
    // 2. Dream custom override wins
    assert.deepEqual(
      await resolveDreamAgentConfig(mock.paseo, customEng, { mode: "custom", provider: "codex", model: "mini" }),
      { provider: "codex/mini" },
    );
    // 3. Inherit -> engineer profile (and missing throws UNAVAILABLE)
    assert.deepEqual(
      await resolveDreamAgentConfig(mock.paseo, profileEng, { mode: "inherit" }),
      { provider: "codex/gpt-5.4" },
    );
    await assert.rejects(
      () => resolveDreamAgentConfig(mock.paseo, makeEngineer({ modelConfigMode: "profile", agentProfileId: "gone" }), { mode: "inherit" }),
      /UNAVAILABLE/,
    );
    // 4. Inherit -> engineer custom
    assert.deepEqual(
      await resolveDreamAgentConfig(mock.paseo, customEng, { mode: "inherit" }),
      { provider: "gemini/2.5-pro", modeId: "plan", thinkingOptionId: "high", options: { strict: true } },
    );
    // 5. Inherit -> first enabled ready provider from snapshot
    assert.deepEqual(
      await resolveDreamAgentConfig(mock.paseo, bareEng, { mode: "inherit" }),
      { provider: "fallback-p/def-m" },
    );
    // Bare provider without default model & error when none ready
    const noModelMock = createMockPaseo({
      providerSnapshot: [{ provider: "bare-p", enabled: true, status: "ready", models: [] }],
    });
    assert.deepEqual(await resolveDreamAgentConfig(noModelMock.paseo, bareEng, { mode: "inherit" }), { provider: "bare-p" });
    await assert.rejects(
      () => resolveDreamAgentConfig(createMockPaseo({ providerSnapshot: [] }).paseo, bareEng, { mode: "inherit" }),
      /UNAVAILABLE/,
    );
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("auto dreaming suppresses unchanged oversize digests, enforces 10-minute cooldown, and manual bypasses both (respecting BUSY)", async () => {
  const env = await createTempEnv("paseo-engineers-dream-cooldown-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", provider: "codex" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true } },
    });
    const target = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const memPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    await mkdir(path.dirname(memPath), { recursive: true });
    await writeFile(memPath, makeLines(201, "a"), "utf8");

    const ws = makeWorkspace({ id: "ws_cd", projectId: "prj_cd", projectRootPath: env.projectDir });
    const hookEng = makeHookAgent({
      id: "agent_cd",
      workspaceId: "ws_cd",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });

    const manualGate = createDeferred();
    let runCount = 0;
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_cd", projectDisplayName: "CD", projectRootPath: env.projectDir }],
      workspaces: [ws],
      onAgentRun: async () => {
        runCount += 1;
        if (runCount === 1) {
          // Return still-oversize 205-line output
          return {
            status: "idle",
            lastMessage: JSON.stringify({
              memory: makeLines(205, "out"),
              decisions: "",
              topics: [],
              archiveAppend: "",
            }),
          };
        }
        if (runCount === 2) {
          return {
            status: "idle",
            lastMessage: JSON.stringify({
              memory: makeLines(20, "after-cooldown"),
              decisions: "",
              topics: [],
              archiveAppend: "",
            }),
          };
        }
        await manualGate.promise;
        return {
          status: "idle",
          lastMessage: JSON.stringify({ memory: "manual done\n", decisions: "", topics: [], archiveAppend: "" }),
        };
      },
    });

    // 1. First oversize auto turn triggers dream #1
    await server.invokeHook("agent.turn.after", { agent: hookEng, turnId: "t1" }, { paseo: mock.paseo });
    await waitFor(async () => (await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo })).dream?.status === "completed");
    assert.equal(runCount, 1);

    // 2. Subsequent turn with unchanged oversize output digest -> suppressed
    fakeNow += 20 * 60 * 1000;
    await server.invokeHook("agent.turn.after", { agent: hookEng, turnId: "t2" }, { paseo: mock.paseo });
    await new Promise((r) => setImmediate(r));
    assert.equal(mock.calls.standaloneAgentsCreate.length, 1);

    // 3. Edit to changed 206-line content RIGHT after run #1 reset cooldown -> test cooldown window
    // Reset fakeNow near lastDreamAt
    await writeFile(memPath, makeLines(206, "b"), "utf8");
    const state1 = await getDreamStateForTarget(target, `project:${env.projectDir}:fe`);
    assert.equal(state1.status, "completed");

    // Trigger dream #2 after 20 minutes -> succeeds because digest changed AND >10 min passed
    await server.invokeHook("agent.turn.after", { agent: hookEng, turnId: "t3" }, { paseo: mock.paseo });
    await waitFor(() => runCount === 2);
    await waitFor(async () => (await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo })).dream?.status === "completed");

    // 4. Within 10-minute cooldown, changed oversize content is suppressed automatically
    fakeNow += 5 * 60 * 1000;
    await writeFile(memPath, makeLines(207, "c"), "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookEng, turnId: "t4" }, { paseo: mock.paseo });
    await new Promise((r) => setImmediate(r));
    assert.equal(runCount, 2);

    // 5. Manual dream bypasses cooldown & digest, and rejects second concurrent manual call with BUSY
    const manual1 = await server.invokeRpc(dreamStartRpc, { target }, { paseo: mock.paseo });
    assert.equal(manual1.dream.status, "queued");
    await assert.rejects(() => server.invokeRpc(dreamStartRpc, { target }, { paseo: mock.paseo }), /BUSY/);

    await waitFor(() => runCount === 3);
    manualGate.resolve();
    await waitFor(async () => (await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo })).dream?.status === "completed");
    assert.equal(await readFile(memPath, "utf8"), "manual done\n");
  } finally {
    Date.now = realNow;
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("single undoable dream batch consolidates memory, decisions, append-only archive, and new topics; handles archive failure", async () => {
  const env = await createTempEnv("paseo-engineers-dream-batch-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", provider: "codex" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true } },
    });
    const target = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const baseDir = path.join(env.projectDir, ".paseo", "engineers", "fe");
    await mkdir(baseDir, { recursive: true });
    await writeFile(path.join(baseDir, "memory.md"), "old mem\n", "utf8");
    await writeFile(path.join(baseDir, "decisions.md"), "old decision rationale\n", "utf8");
    await writeFile(path.join(baseDir, "decisions-archive.md"), "prior archived line\n", "utf8");

    const mock = createMockPaseo({
      projects: [{ projectId: "prj_b", projectDisplayName: "B", projectRootPath: env.projectDir }],
      onAgentArchive: async () => {
        throw new Error("archive boom in finally");
      },
      onAgentRun: async () => ({
        status: "idle",
        // Also verify ```json fenced output parses cleanly
        lastMessage: [
          "```json",
          JSON.stringify({
            memory: "consolidated mem",
            decisions: "active decision (Superseded by D2; rationale kept)",
            topics: [{ id: "perf-notes", text: "# Perf Notes\nMeasure first." }],
            archiveAppend: "archived old decision D1",
          }),
          "```",
        ].join("\n"),
      }),
    });

    await server.invokeRpc(dreamStartRpc, { target }, { paseo: mock.paseo });
    await waitFor(async () => (await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo })).dream?.status === "completed");

    assert.equal(await readFile(path.join(baseDir, "memory.md"), "utf8"), "consolidated mem\n");
    assert.match(await readFile(path.join(baseDir, "decisions.md"), "utf8"), /Superseded by D2; rationale kept/);
    assert.equal(
      await readFile(path.join(baseDir, "decisions-archive.md"), "utf8"),
      "prior archived line\n\narchived old decision D1\n",
    );
    assert.equal(await readFile(path.join(baseDir, "memory", "perf-notes.md"), "utf8"), "# Perf Notes\nMeasure first.\n");

    const journal = await server.invokeRpc(journalListRpc, { target }, { paseo: mock.paseo });
    assert.equal(journal.entries.length, 1);
    assert.equal(journal.entries[0].source, "dream");
    const detail = await server.invokeRpc(journalGetRpc, { target, id: journal.entries[0].id }, { paseo: mock.paseo });
    assert.equal(detail.changes.length, 4);

    // Single undo reverts all 4 files including deleting the newly created topic
    await server.invokeRpc(journalUndoRpc, { target, id: journal.entries[0].id }, { paseo: mock.paseo });
    assert.equal(await readFile(path.join(baseDir, "memory.md"), "utf8"), "old mem\n");
    assert.equal(await readFile(path.join(baseDir, "decisions.md"), "utf8"), "old decision rationale\n");
    assert.equal(await readFile(path.join(baseDir, "decisions-archive.md"), "utf8"), "prior archived line\n");
    assert.equal(existsSync(path.join(baseDir, "memory", "perf-notes.md")), false);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("dreaming rejects malformed, blank destructive, oversized, topic-overwrite, non-idle, and rejected outputs without mutating disk", async () => {
  const env = await createTempEnv("paseo-engineers-dream-errors-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", provider: "codex" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true } },
    });
    const target = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const baseDir = path.join(env.projectDir, ".paseo", "engineers", "fe");
    await mkdir(path.join(baseDir, "memory"), { recursive: true });
    await writeFile(path.join(baseDir, "memory.md"), "keep me\n", "utf8");
    await writeFile(path.join(baseDir, "decisions.md"), "keep rationale\n", "utf8");
    await writeFile(path.join(baseDir, "memory", "existing.md"), "existing topic\n", "utf8");

    const cases = [
      { label: "empty", run: async () => ({ status: "idle", lastMessage: "   " }), match: /empty response/ },
      { label: "bad json", run: async () => ({ status: "idle", lastMessage: "{bad" }), match: /malformed JSON/ },
      { label: "extra key", run: async () => ({ status: "idle", lastMessage: JSON.stringify({ memory: "a", decisions: "b", topics: [], archiveAppend: "", extra: 1 }) }), match: /schema validation/ },
      { label: "blank memory", run: async () => ({ status: "idle", lastMessage: JSON.stringify({ memory: "  ", decisions: "b", topics: [], archiveAppend: "" }) }), match: /blanked non-empty memory\.md/ },
      { label: "blank decisions", run: async () => ({ status: "idle", lastMessage: JSON.stringify({ memory: "a", decisions: "", topics: [], archiveAppend: "" }) }), match: /blanked non-empty decisions\.md/ },
      { label: "overwrite topic", run: async () => ({ status: "idle", lastMessage: JSON.stringify({ memory: "a", decisions: "b", topics: [{ id: "existing", text: "nope" }], archiveAppend: "" }) }), match: /overwrite existing topic/ },
      { label: "duplicate topic", run: async () => ({ status: "idle", lastMessage: JSON.stringify({ memory: "a", decisions: "b", topics: [{ id: "t1", text: "a" }, { id: "t1", text: "b" }], archiveAppend: "" }) }), match: /duplicate topic/ },
      { label: "oversized memory", run: async () => ({ status: "idle", lastMessage: JSON.stringify({ memory: "x".repeat(MAX_MEMORY_FILE_BYTES + 1), decisions: "b", topics: [], archiveAppend: "" }) }), match: /exceeds maximum file size/ },
      { label: "non-idle error", run: async () => ({ status: "error", error: "model timeout" }), match: /did not complete cleanly/ },
      { label: "rejected run", run: async () => { throw new Error("timeout exceeded"); }, match: /timeout exceeded/ },
    ];

    for (const c of cases) {
      const mock = createMockPaseo({
        projects: [{ projectId: "prj_e", projectDisplayName: "E", projectRootPath: env.projectDir }],
        onAgentRun: c.run,
      });
      await server.invokeRpc(dreamStartRpc, { target }, { paseo: mock.paseo });
      await waitFor(async () => {
        const list = await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo });
        return list.dream?.status === "failed";
      });
      const list = await server.invokeRpc(knowledgeListRpc, { target }, { paseo: mock.paseo });
      assert.match(list.dream.error ?? "", c.match, `Case ${c.label}`);
      assert.equal(mock.calls.agentsArchive.length, 1, `Case ${c.label} must archive helper`);
    }

    assert.equal(await readFile(path.join(baseDir, "memory.md"), "utf8"), "keep me\n");
    assert.equal(await readFile(path.join(baseDir, "decisions.md"), "utf8"), "keep rationale\n");
    assert.equal(await readFile(path.join(baseDir, "memory", "existing.md"), "utf8"), "existing topic\n");
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("dreaming handles stale base revision abort, mid-flight off/mute cancellation, and reload recovery", async () => {
  const env = await createTempEnv("paseo-engineers-dream-races-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE", provider: "codex", globalMemoryEnabled: true });
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true } },
    });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const globalTarget = { scope: "global", engineerSlug: "fe" };
    const projMemPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    const globalMemPath = path.join(path.dirname(env.engineersDir), "memory", "fe", "memory.md");
    await mkdir(path.dirname(projMemPath), { recursive: true });
    await mkdir(path.dirname(globalMemPath), { recursive: true });
    await writeFile(projMemPath, "initial\n", "utf8");
    await writeFile(globalMemPath, "g-initial\n", "utf8");

    // 1. Stale base revision abort
    const staleGate = createDeferred();
    const staleMock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
      onAgentRun: async () => {
        await staleGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "stale-out", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(dreamStartRpc, { target: projTarget }, { paseo: staleMock.paseo });
    await waitFor(() => staleMock.calls.agentRuns.length === 1);
    const curList = await server.invokeRpc(knowledgeListRpc, { target: projTarget }, { paseo: staleMock.paseo });
    const memItem = curList.items.find((i) => i.file.kind === "memory");
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "memory" }, expectedRevision: memItem.revision, text: "concurrent edit\n" },
      { paseo: staleMock.paseo },
    );
    staleGate.resolve();
    await waitFor(async () => (await server.invokeRpc(knowledgeListRpc, { target: projTarget }, { paseo: staleMock.paseo })).dream?.status === "failed");
    assert.equal(await readFile(projMemPath, "utf8"), "concurrent edit\n");

    // 2. Mid-flight projectMemoryEnabled -> false cancels project dream immediately
    const offProjGate = createDeferred();
    const offProjMock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
      onAgentRun: async () => {
        await offProjGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "late-out", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(dreamStartRpc, { target: projTarget }, { paseo: offProjMock.paseo });
    await waitFor(() => offProjMock.calls.agentRuns.length === 1);
    await server.invokeRpc(
      saveProjectTeamRpc,
      { projectPath: env.projectDir, config: { version: 1, engineers: { fe: { instructions: "", projectMemoryEnabled: false } } } },
      { paseo: offProjMock.paseo },
    );
    assert.equal((await getDreamStateForTarget(projTarget, `project:${env.projectDir}:fe`)).status, "canceled");
    offProjGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await readFile(projMemPath, "utf8"), "concurrent edit\n");

    // 3. Mid-flight globalMemoryEnabled -> false cancels global dream immediately
    const offGlobalGate = createDeferred();
    const offGlobalMock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
      onAgentRun: async () => {
        await offGlobalGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "late-global", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(dreamStartRpc, { target: globalTarget }, { paseo: offGlobalMock.paseo });
    await waitFor(() => offGlobalMock.calls.agentRuns.length === 1);
    await server.invokeRpc(
      saveEngineerRpc,
      { engineer: { ...eng, globalMemoryEnabled: false } },
      { paseo: offGlobalMock.paseo },
    );
    assert.equal((await getDreamStateForTarget(globalTarget, "global:fe")).status, "canceled");
    offGlobalGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await readFile(globalMemPath, "utf8"), "g-initial\n");

    // 4. Mid-flight muteGlobalMemory -> true immediately cancels project-triggered global dream and clears lastInputDigest
    await writeFile(globalMemPath, makeLines(205, "mute-global"), "utf8");
    await server.invokeRpc(saveEngineerRpc, { engineer: { ...eng, globalMemoryEnabled: true } }, { paseo: offGlobalMock.paseo });
    await server.invokeRpc(
      saveProjectTeamRpc,
      { projectPath: env.projectDir, config: { version: 1, engineers: { fe: { instructions: "", muteGlobalMemory: false } } } },
      { paseo: offGlobalMock.paseo },
    );
    const muteGate = createDeferred();
    const ws = makeWorkspace({ id: "ws_m", projectId: "prj_r", projectRootPath: env.projectDir });
    const agentM = makeAgent({ id: "agent_m", workspaceId: "ws_m", engineerSlug: "fe", engineerName: "FE" });
    const muteMock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [agentM],
      onAgentRun: async () => {
        await muteGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "should-not-commit", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(
      dreamStartRpc,
      { workspaceId: "ws_m", agentId: "agent_m", scope: "global" },
      { paseo: muteMock.paseo },
    );
    await waitFor(() => muteMock.calls.agentRuns.length === 1);
    await server.invokeRpc(
      saveProjectTeamRpc,
      { projectPath: env.projectDir, config: { version: 1, engineers: { fe: { instructions: "", muteGlobalMemory: true } } } },
      { paseo: muteMock.paseo },
    );

    // BEFORE resolving muteGate: immediately canceled, helper archived, lastInputDigest cleared
    assert.equal((await getDreamStateForTarget(globalTarget, "global:fe")).status, "canceled");
    assert.equal(muteMock.calls.agentsArchive.length, 1);
    const stateFilePath = path.join(env.dataDir, "dream-state.json");
    const afterCancelRaw = JSON.parse(await readFile(stateFilePath, "utf8"));
    assert.equal(afterCancelRaw.targets["global:fe"].lastInputDigest, null);

    muteGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await getDreamStateForTarget(globalTarget, "global:fe")).status, "canceled");
    assert.equal(await readFile(globalMemPath, "utf8"), makeLines(205, "mute-global"));

    // Unmute and fire turn.after with the SAME unchanged >200-line globalMemPath -> auto dream queues again
    const retryMock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [agentM],
      onAgentRun: async () => ({
        status: "idle",
        lastMessage: JSON.stringify({ memory: "retried-after-unmute\n", decisions: "", topics: [], archiveAppend: "" }),
      }),
    });
    await server.invokeRpc(
      saveProjectTeamRpc,
      { projectPath: env.projectDir, config: { version: 1, engineers: { fe: { instructions: "", muteGlobalMemory: false } } } },
      { paseo: retryMock.paseo },
    );
    const hookM = makeHookAgent({
      id: "agent_m",
      workspaceId: "ws_m",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    await server.invokeHook("agent.turn.after", { agent: hookM, turnId: "t_after_unmute" }, { paseo: retryMock.paseo });
    await waitFor(() => retryMock.calls.agentRuns.length === 1);
    await waitFor(async () => (await getDreamStateForTarget(globalTarget, "global:fe")).status === "completed");
    assert.equal(await readFile(globalMemPath, "utf8"), "retried-after-unmute\n");

    // 5. Reload recovery cancels abandoned running dream and archives helper lazily on next RPC
    await writeFile(
      stateFilePath,
      JSON.stringify({
        version: 1,
        targets: {
          "global:fe": {
            generation: 5,
            status: "running",
            jobId: "dream-abandoned",
            error: null,
            helperAgentId: "abandoned_dream_1",
            lastInputDigest: null,
            lastOutputDigest: null,
            lastDreamAt: null,
          },
        },
      }),
      "utf8",
    );
    await recoverAbandonedDreamJobs(null);
    assert.equal((await getDreamStateForTarget(globalTarget, "global:fe")).status, "canceled");
    const flushMock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
    });
    await server.invokeRpc(knowledgeListRpc, { target: globalTarget }, { paseo: flushMock.paseo });
    await waitFor(() => flushMock.calls.agentsArchive.some((a) => a.agentId === "abandoned_dream_1"));
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("saveEngineerRpc and saveProjectTeamRpc detect omitted (ON) -> explicit false (OFF) transitions and cancel active dreams", async () => {
  const env = await createTempEnv("paseo-engineers-dream-default-on-cancel-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE", provider: "codex" });
    assert.equal("globalMemoryEnabled" in eng, false);
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: { instructions: "" } } });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const globalTarget = { scope: "global", engineerSlug: "fe" };
    const projMemPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    const globalMemPath = path.join(path.dirname(env.engineersDir), "memory", "fe", "memory.md");
    await mkdir(path.dirname(projMemPath), { recursive: true });
    await mkdir(path.dirname(globalMemPath), { recursive: true });
    await writeFile(projMemPath, "p-init\n", "utf8");
    await writeFile(globalMemPath, "g-init\n", "utf8");

    // 1. Project dream with omitted projectMemoryEnabled -> canceled when set to explicit false
    const projGate = createDeferred();
    const projMock = createMockPaseo({
      projects: [{ projectId: "prj_do", projectDisplayName: "DO", projectRootPath: env.projectDir }],
      onAgentRun: async () => {
        await projGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "late-p", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(dreamStartRpc, { target: projTarget }, { paseo: projMock.paseo });
    await waitFor(() => projMock.calls.agentRuns.length === 1);
    await server.invokeRpc(
      saveProjectTeamRpc,
      { projectPath: env.projectDir, config: { version: 1, engineers: { fe: { instructions: "", projectMemoryEnabled: false } } } },
      { paseo: projMock.paseo },
    );
    assert.equal((await getDreamStateForTarget(projTarget, `project:${env.projectDir}:fe`)).status, "canceled");
    assert.equal(projMock.calls.agentsArchive.length, 1);
    projGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await readFile(projMemPath, "utf8"), "p-init\n");

    // 2. Global dream with omitted globalMemoryEnabled -> canceled when set to explicit false
    const globGate = createDeferred();
    const globMock = createMockPaseo({
      projects: [{ projectId: "prj_do", projectDisplayName: "DO", projectRootPath: env.projectDir }],
      onAgentRun: async () => {
        await globGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "late-g", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(dreamStartRpc, { target: globalTarget }, { paseo: globMock.paseo });
    await waitFor(() => globMock.calls.agentRuns.length === 1);
    await server.invokeRpc(
      saveEngineerRpc,
      { engineer: { ...eng, globalMemoryEnabled: false } },
      { paseo: globMock.paseo },
    );
    assert.equal((await getDreamStateForTarget(globalTarget, "global:fe")).status, "canceled");
    assert.equal(globMock.calls.agentsArchive.length, 1);
    globGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await readFile(globalMemPath, "utf8"), "g-init\n");

    // 3. Project-triggered global dream with omitted muteGlobalMemory -> canceled when muteGlobalMemory becomes true
    await server.invokeRpc(saveEngineerRpc, { engineer: { ...eng } }, { paseo: globMock.paseo });
    const muteGate = createDeferred();
    const ws = makeWorkspace({ id: "ws_do", projectId: "prj_do", projectRootPath: env.projectDir });
    const agent = makeAgent({ id: "a_do", workspaceId: "ws_do", engineerSlug: "fe", engineerName: "FE" });
    const muteMock = createMockPaseo({
      projects: [{ projectId: "prj_do", projectDisplayName: "DO", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [agent],
      onAgentRun: async () => {
        await muteGate.promise;
        return { status: "idle", lastMessage: JSON.stringify({ memory: "late-m", decisions: "", topics: [], archiveAppend: "" }) };
      },
    });
    await server.invokeRpc(
      dreamStartRpc,
      { workspaceId: "ws_do", agentId: "a_do", scope: "global" },
      { paseo: muteMock.paseo },
    );
    await waitFor(() => muteMock.calls.agentRuns.length === 1);
    await server.invokeRpc(
      saveProjectTeamRpc,
      { projectPath: env.projectDir, config: { version: 1, engineers: { fe: { instructions: "", muteGlobalMemory: true } } } },
      { paseo: muteMock.paseo },
    );
    assert.equal((await getDreamStateForTarget(globalTarget, "global:fe")).status, "canceled");
    assert.equal(muteMock.calls.agentsArchive.length, 1);
    muteGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await readFile(globalMemPath, "utf8"), "g-init\n");
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});
