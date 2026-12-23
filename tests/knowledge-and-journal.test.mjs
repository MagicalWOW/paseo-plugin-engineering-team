import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  dreamStartRpc,
  journalGetRpc,
  journalListRpc,
  journalUndoRpc,
  knowledgeDeleteRpc,
  knowledgeListRpc,
  knowledgeReadRpc,
  knowledgeWriteRpc,
  saveProjectTeamRpc,
  sharedSkillSetEnabledRpc,
} from "../shared/rpc.ts";
import {
  ENGINEER_METADATA_KEY,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
} from "../shared/types.ts";
import { resolveEngineerContext } from "../server/context-resolver.ts";
import {
  clearAllTurnBaselines,
  deleteKnowledgeFileUi,
  recoverPendingJournalBatches,
  setSharedSkillEnabledUi,
} from "../server/journal.ts";
import {
  canonicalTargetKey,
  getKnowledgeFilePath,
  hashTargetKey,
  measureActiveFile,
  readSharedSkillsState,
  resolveKnowledgeTarget,
  sha256Text,
  truncateActiveFileForPrompt,
  validateEngineerSlugStrict,
  validateSkillId,
  validateSkillRelativePath,
  validateTopicId,
} from "../server/knowledge.ts";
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
} from "./helpers/mock-paseo.mjs";

function makeToolContext(paseo, agentOverrides = {}) {
  return {
    paseo,
    agent: makeHookAgent(agentOverrides),
    notifications: {},
    signal: new AbortController().signal,
  };
}

function makeLines(count, eol = "\n", trailingNewline = true, lineContent = (i) => `line ${i}`) {
  const body = Array.from({ length: count }, (_, idx) => lineContent(idx + 1)).join(eol);
  return trailingNewline ? `${body}${eol}` : body;
}

test("active file budget enforces 200 vs 201 lines and 24,000 vs 24,001 UTF-8 bytes including multi-byte and CRLF", async () => {
  // Empty
  assert.deepEqual(measureActiveFile(""), { lines: 0, bytes: 0, exceedsLimit: false });
  assert.equal(truncateActiveFileForPrompt("").truncated, false);

  // 200 vs 201 logical lines (LF and CRLF, with and without trailing newline)
  for (const eol of ["\n", "\r\n"]) {
    for (const trailing of [true, false]) {
      const ok200 = makeLines(200, eol, trailing);
      assert.equal(measureActiveFile(ok200).lines, 200);
      assert.equal(measureActiveFile(ok200).exceedsLimit, false);
      const tOk = truncateActiveFileForPrompt(ok200);
      assert.equal(tOk.truncated, false);
      assert.equal(tOk.text, ok200);

      const over201 = makeLines(201, eol, trailing);
      assert.equal(measureActiveFile(over201).lines, 201);
      assert.equal(measureActiveFile(over201).exceedsLimit, true);
      const tOver = truncateActiveFileForPrompt(over201);
      assert.equal(tOver.truncated, true);
      assert.equal(tOver.totalLines, 201);
      assert.equal(tOver.includedLines, 200);
      assert.ok(!tOver.text.includes("line 201"));
    }
  }

  // Exact 24,000 vs 24,001 UTF-8 bytes (ASCII and 4-byte emoji)
  const ascii24k = "a".repeat(24_000);
  assert.equal(measureActiveFile(ascii24k).exceedsLimit, false);
  assert.equal(truncateActiveFileForPrompt(ascii24k).truncated, false);

  const ascii24001 = `${ascii24k}b`;
  assert.equal(measureActiveFile(ascii24001).exceedsLimit, true);
  assert.equal(measureActiveFile(ascii24001).bytes, 24_001);
  assert.equal(truncateActiveFileForPrompt(ascii24001).truncated, true);
  assert.ok(Buffer.byteLength(truncateActiveFileForPrompt(ascii24001).text, "utf8") <= 24_000);

  const emoji24k = "🚀".repeat(6_000); // 6,000 * 4 UTF-8 bytes = 24,000 bytes
  assert.equal(Buffer.byteLength(emoji24k, "utf8"), 24_000);
  assert.equal(measureActiveFile(emoji24k).exceedsLimit, false);
  assert.equal(truncateActiveFileForPrompt(emoji24k).truncated, false);

  const emoji24001 = `${emoji24k}a`;
  assert.equal(Buffer.byteLength(emoji24001, "utf8"), 24_001);
  assert.equal(measureActiveFile(emoji24001).exceedsLimit, true);

  // Multi-line 3-byte CJK crossing 24,000 bytes does not split mid-character
  const cjkLine = "漢".repeat(100); // 300 UTF-8 bytes per line
  const cjk81Lines = Array.from({ length: 81 }, () => cjkLine).join("\n"); // 81*300 + 80 = 24,380 bytes
  const cjkTrunc = truncateActiveFileForPrompt(cjk81Lines);
  assert.equal(cjkTrunc.truncated, true);
  assert.ok(cjkTrunc.includedBytes <= 24_000);
  assert.ok(Buffer.byteLength(cjkTrunc.text, "utf8") <= 24_000);
  assert.equal(cjkTrunc.text.includes("\uFFFD"), false);

  // Integration via resolveEngineerContext for BOTH global & project memory.md and decisions.md
  const env = await createTempEnv("paseo-engineers-budget-");
  try {
    const eng = makeEngineer({ slug: "fe", name: "FE", globalMemoryEnabled: true, globalSkillsEnabled: false });
    await saveEngineer(eng);
    const assignment = { instructions: "", projectMemoryEnabled: true, projectSkillsEnabled: false };
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: assignment } });

    const globalRoot = path.dirname(env.engineersDir);
    const globalMemPath = path.join(globalRoot, "memory", "fe", "memory.md");
    const globalDecPath = path.join(globalRoot, "memory", "fe", "decisions.md");
    const globalTopicPath = path.join(globalRoot, "memory", "fe", "memory", "deep-ref.md");
    const globalArchivePath = path.join(globalRoot, "memory", "fe", "decisions-archive.md");
    const projMemPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    const projDecPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "decisions.md");
    const projTopicPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory", "proj-ref.md");
    const projArchivePath = path.join(env.projectDir, ".paseo", "engineers", "fe", "decisions-archive.md");

    for (const filePath of [
      globalMemPath, globalDecPath, globalTopicPath, globalArchivePath,
      projMemPath, projDecPath, projTopicPath, projArchivePath,
    ]) {
      await mkdir(path.dirname(filePath), { recursive: true });
    }

    const ok200Mem = makeLines(200, "\n", true, (i) => `gmem-${i}`);
    const ok200Dec = makeLines(200, "\n", true, (i) => `gdec-${i}`);
    await writeFile(globalMemPath, ok200Mem, "utf8");
    await writeFile(globalDecPath, ok200Dec, "utf8");
    await writeFile(globalTopicPath, "GLOBAL_TOPIC_BODY_SECRET\n", "utf8");
    await writeFile(globalArchivePath, "GLOBAL_ARCHIVE_BODY_SECRET\n", "utf8");
    await writeFile(projMemPath, makeLines(200, "\n", true, (i) => `pmem-${i}`), "utf8");
    await writeFile(projDecPath, makeLines(200, "\n", true, (i) => `pdec-${i}`), "utf8");
    await writeFile(projTopicPath, "PROJECT_TOPIC_BODY_SECRET\n", "utf8");
    await writeFile(projArchivePath, "PROJECT_ARCHIVE_BODY_SECRET\n", "utf8");

    const ctxOk = await resolveEngineerContext({
      engineer: eng,
      assigned: [],
      assignment,
      projectPath: env.projectDir,
      projectName: "BudgetProj",
      isAssignedEngineer: true,
    });
    assert.doesNotMatch(ctxOk.knowledgePrompt, /Showing first /);
    assert.match(ctxOk.knowledgePrompt, /gmem-200/);
    assert.match(ctxOk.knowledgePrompt, /gdec-200/);
    assert.match(ctxOk.knowledgePrompt, /pmem-200/);
    assert.match(ctxOk.knowledgePrompt, /pdec-200/);
    // Topics and archive bodies are NOT auto-injected (pointers only)
    assert.equal(ctxOk.knowledgePrompt.includes("GLOBAL_TOPIC_BODY_SECRET"), false);
    assert.equal(ctxOk.knowledgePrompt.includes("GLOBAL_ARCHIVE_BODY_SECRET"), false);
    assert.equal(ctxOk.knowledgePrompt.includes("PROJECT_TOPIC_BODY_SECRET"), false);
    assert.equal(ctxOk.knowledgePrompt.includes("PROJECT_ARCHIVE_BODY_SECRET"), false);
    assert.match(ctxOk.knowledgePrompt, /deep-ref\.md/);
    assert.match(ctxOk.knowledgePrompt, /proj-ref\.md/);
    assert.match(ctxOk.knowledgePrompt, /present; read on demand/);

    // Now push global memory.md to 201 lines and project decisions.md to 24,001 bytes
    await writeFile(globalMemPath, makeLines(201, "\n", true, (i) => `gmem-${i}`), "utf8");
    const overProjDec = `${makeLines(10, "\n", true, (i) => `pdec-${i}`)}${"x".repeat(24_001)}`;
    await writeFile(projDecPath, overProjDec, "utf8");

    const ctxOver = await resolveEngineerContext({
      engineer: eng,
      assigned: [],
      assignment,
      projectPath: env.projectDir,
      projectName: "BudgetProj",
      isAssignedEngineer: true,
    });
    assert.match(ctxOver.knowledgePrompt, /Showing first 200 of 201 lines/);
    assert.equal(ctxOver.knowledgePrompt.includes("gmem-201"), false);
    assert.match(ctxOver.knowledgePrompt, /24001 bytes|24,\d+ bytes|of \d+ bytes/);
  } finally {
    await env.cleanup();
  }
});

test("ambiguous defaults target project and fail with DISABLED without spilling to global; muteGlobalMemory isolates memory only", async () => {
  const env = await createTempEnv("paseo-engineers-scope-mute-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const projectA = path.join(env.root, "project-a");
    const projectB = path.join(env.root, "project-b");
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });

    const eng = makeEngineer({
      slug: "fe",
      name: "FE",
      globalMemoryEnabled: true,
      globalSkillsEnabled: true,
    });
    await saveEngineer(eng);

    const assignA = {
      instructions: "",
      projectMemoryEnabled: false,
      muteGlobalMemory: true,
      projectSkillsEnabled: false,
    };
    const assignB = {
      instructions: "",
      projectMemoryEnabled: false,
      muteGlobalMemory: false,
      projectSkillsEnabled: false,
    };
    await writeProjectTeam(projectA, { version: 1, engineers: { fe: assignA } });
    await writeProjectTeam(projectB, { version: 1, engineers: { fe: assignB } });

    const globalRoot = path.dirname(env.engineersDir);
    const gMemPath = path.join(globalRoot, "memory", "fe", "memory.md");
    const gSkillPath = path.join(globalRoot, "skills", "fe", "my-habit", "SKILL.md");
    await mkdir(path.dirname(gMemPath), { recursive: true });
    await mkdir(path.dirname(gSkillPath), { recursive: true });
    await writeFile(gMemPath, "GLOBAL_MEMORY_NOTE\n", "utf8");
    await writeFile(gSkillPath, "---\nname: my-habit\ndescription: Global habit\n---\n# Habit\n", "utf8");

    const wsA = makeWorkspace({ id: "ws_a", projectId: "prj_a", projectDisplayName: "ProjA", projectRootPath: projectA, workspaceDirectory: projectA });
    const wsB = makeWorkspace({ id: "ws_b", projectId: "prj_b", projectDisplayName: "ProjB", projectRootPath: projectB, workspaceDirectory: projectB });
    const agentA = makeAgent({ id: "agent_a", workspaceId: "ws_a", engineerSlug: "fe", engineerName: "FE" });
    const agentB = makeAgent({ id: "agent_b", workspaceId: "ws_b", engineerSlug: "fe", engineerName: "FE" });
    const mock = createMockPaseo({
      projects: [
        { projectId: "prj_a", projectDisplayName: "ProjA", projectRootPath: projectA },
        { projectId: "prj_b", projectDisplayName: "ProjB", projectRootPath: projectB },
      ],
      workspaces: [wsA, wsB],
      agents: [agentA, agentB],
    });

    // In projectB (not muted, project memory off): global memory IS injected, warns not to spill over
    const ctxB = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [],
      assignment: assignB,
      projectPath: projectB,
      projectName: "ProjB",
      isAssignedEngineer: true,
    });
    assert.match(ctxB.knowledgePrompt, /GLOBAL_MEMORY_NOTE/);
    assert.match(ctxB.knowledgePrompt, /must NOT silently spill over into Global/i);

    // Default project dreamStartRpc rejects DISABLED (never spills to global)
    await assert.rejects(
      () => server.invokeRpc(dreamStartRpc, { workspaceId: "ws_b", agentId: "agent_b", scope: "project" }, { paseo: mock.paseo }),
      /DISABLED/,
    );

    // Default omitted-scope engineers_skill_manage fails DISABLED and writes nothing to global or shared
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    for (const actionInput of [
      { action: "list" },
      { action: "create", id: "should-not-spill", text: "---\nname: x\n---\n" },
      { action: "read", id: "my-habit" },
    ]) {
      const res = await skillTool.execute(
        actionInput,
        makeToolContext(mock.paseo, {
          id: "agent_b",
          workspaceId: "ws_b",
          cwd: projectB,
          metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
        }),
      );
      assert.equal(res.isError, true);
      assert.match(res.text, /DISABLED/);
    }
    assert.equal(existsSync(path.join(globalRoot, "skills", "fe", "should-not-spill")), false);
    assert.equal(existsSync(path.join(globalRoot, "skills", "_shared", "should-not-spill")), false);

    // In projectA (muteGlobalMemory: true): global memory suppressed, global skills STILL injected
    const ctxA = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [],
      assignment: assignA,
      projectPath: projectA,
      projectName: "ProjA",
      isAssignedEngineer: true,
    });
    assert.equal(ctxA.globalMemoryEnabled, false);
    assert.equal(ctxA.knowledgePrompt, "");
    assert.equal(ctxA.globalSkillsEnabled, true);
    assert.match(ctxA.skillsPrompt, /my-habit/);

    // Turn in projectA does NOT journal global memory edits or queue global dream
    const hookAgentA = makeHookAgent({
      id: "agent_a",
      workspaceId: "ws_a",
      cwd: projectA,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    await server.invokeHook("agent.turn.before", { agent: hookAgentA, turnId: "t_mute_1" }, { paseo: mock.paseo });
    await writeFile(gMemPath, `${makeLines(210, "\n", true, (i) => `muted-${i}`)}`, "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookAgentA, turnId: "t_mute_1" }, { paseo: mock.paseo });
    const gJournalAfterMute = await server.invokeRpc(journalListRpc, { target: { scope: "global", engineerSlug: "fe" } }, { paseo: mock.paseo });
    assert.equal(gJournalAfterMute.entries.length, 0);
    assert.equal(mock.calls.standaloneAgentsCreate.length, 0);

    // Global dream from muted projectA fails DISABLED
    await assert.rejects(
      () => server.invokeRpc(dreamStartRpc, { workspaceId: "ws_a", agentId: "agent_a", scope: "global" }, { paseo: mock.paseo }),
      /DISABLED/,
    );

    // Global dream from unmuted projectB succeeds
    const dreamB = await server.invokeRpc(
      dreamStartRpc,
      { workspaceId: "ws_b", agentId: "agent_b", scope: "global" },
      { paseo: mock.paseo },
    );
    assert.equal(dreamB.dream.status, "queued");
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("off is truly off: disables injection, hooks, journaling, and dreaming while UI CRUD works with revision checks and zero journal entries", async () => {
  const env = await createTempEnv("paseo-engineers-all-off-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({
      slug: "fe",
      name: "FE",
      globalMemoryEnabled: false,
      globalSkillsEnabled: false,
    });
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: {
        fe: {
          instructions: "",
          projectMemoryEnabled: false,
          projectSkillsEnabled: false,
        },
      },
    });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const ws = makeWorkspace({ id: "ws_off", projectId: "prj_off", projectRootPath: env.projectDir });
    const agent = makeAgent({ id: "agent_off", workspaceId: "ws_off", engineerSlug: "fe", engineerName: "FE" });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_off", projectDisplayName: "OffProj", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [agent],
    });

    // Seed memory file via UI CRUD while disabled -> journalId is null, zero journal entries
    const write1 = await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "memory" }, expectedRevision: null, text: "manual note 1\n" },
      { paseo: mock.paseo },
    );
    assert.equal(write1.journalId, null);
    assert.equal(typeof write1.revision, "string");

    // Stale revision rejected with CONFLICT
    await assert.rejects(
      () =>
        server.invokeRpc(
          knowledgeWriteRpc,
          { target: projTarget, file: { kind: "memory" }, expectedRevision: "stale", text: "overwrite" },
          { paseo: mock.paseo },
        ),
      /CONFLICT/,
    );

    const read1 = await server.invokeRpc(
      knowledgeReadRpc,
      { target: projTarget, file: { kind: "memory" } },
      { paseo: mock.paseo },
    );
    assert.equal(read1.text, "manual note 1\n");
    assert.equal(read1.revision, write1.revision);

    const list1 = await server.invokeRpc(knowledgeListRpc, { target: projTarget }, { paseo: mock.paseo });
    assert.equal(list1.memoryEnabled, false);
    assert.equal(list1.skillsEnabled, false);
    assert.equal(list1.items.length, 1);

    // open.before injects NO memory/decisions/private skills
    const openRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "agent_off",
          workspaceId: "ws_off",
          provider: "synth-off-native",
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
    const joined = (openRes.appendSystemPrompt ?? []).join("\n");
    assert.equal(joined.includes("manual note 1"), false);
    assert.equal(joined.includes("## Engineer Memory & Decisions"), false);

    // Turn edits (> 200 lines) while disabled create zero journal entries and zero dreams
    const hookAgent = makeHookAgent({
      id: "agent_off",
      workspaceId: "ws_off",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    const memPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    await server.invokeHook("agent.turn.before", { agent: hookAgent, turnId: "t_off" }, { paseo: mock.paseo });
    await writeFile(memPath, makeLines(250), "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookAgent, turnId: "t_off" }, { paseo: mock.paseo });

    assert.equal((await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo })).entries.length, 0);
    assert.equal(mock.calls.standaloneAgentsCreate.length, 0);

    // dreamStartRpc rejects with DISABLED
    await assert.rejects(
      () => server.invokeRpc(dreamStartRpc, { target: projTarget }, { paseo: mock.paseo }),
      /DISABLED/,
    );

    // UI delete works with revision check and still produces no journal entry
    const current = await server.invokeRpc(knowledgeReadRpc, { target: projTarget, file: { kind: "memory" } }, { paseo: mock.paseo });
    const delRes = await server.invokeRpc(
      knowledgeDeleteRpc,
      { target: projTarget, file: { kind: "memory" }, expectedRevision: current.revision },
      { paseo: mock.paseo },
    );
    assert.equal(delRes.journalId, null);
    assert.equal((await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo })).entries.length, 0);
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("worktree checkout stays separate from assignment fallback, and traversal/symlink/_shared escapes are rejected", async () => {
  const env = await createTempEnv("paseo-engineers-paths-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const mainRoot = path.join(env.root, "main-repo");
    const wtDir = path.join(env.root, "worktree-1");
    const outsideDir = path.join(env.root, "outside");
    await Promise.all([
      mkdir(mainRoot, { recursive: true }),
      mkdir(wtDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);

    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", globalMemoryEnabled: true }));
    await writeProjectTeam(mainRoot, {
      version: 1,
      engineers: {
        fe: { instructions: "From main repo.", projectMemoryEnabled: true, projectSkillsEnabled: true },
      },
    });

    const mock = createMockPaseo({
      projects: [{ projectId: "prj_wt", projectDisplayName: "WTRepo", projectRootPath: mainRoot }],
      workspaces: [
        makeWorkspace({
          id: "ws_wt",
          projectId: "prj_wt",
          projectRootPath: mainRoot,
          workspaceDirectory: wtDir,
        }),
      ],
    });

    // Assignment resolved from mainRoot fallback, writes land strictly in wtDir
    const resolvedWt = await resolveKnowledgeTarget(mock.paseo, {
      scope: "project",
      projectPath: wtDir,
      engineerSlug: "fe",
    });
    assert.equal(resolvedWt.assigned, true);
    assert.equal(resolvedWt.memoryEnabled, true);
    assert.equal(resolvedWt.rootDir, wtDir);

    await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: { scope: "project", projectPath: wtDir, engineerSlug: "fe" },
        file: { kind: "memory" },
        expectedRevision: null,
        text: "wt-only memory\n",
      },
      { paseo: mock.paseo },
    );
    assert.equal(existsSync(path.join(wtDir, ".paseo", "engineers", "fe", "memory.md")), true);
    assert.equal(existsSync(path.join(mainRoot, ".paseo", "engineers")), false);

    // Unregistered path and descendant subdir rejected
    await assert.rejects(
      () => resolveKnowledgeTarget(mock.paseo, { scope: "project", projectPath: outsideDir, engineerSlug: "fe" }),
      /INVALID/,
    );
    const subDir = path.join(wtDir, "src");
    await mkdir(subDir, { recursive: true });
    await assert.rejects(
      () => resolveKnowledgeTarget(mock.paseo, { scope: "project", projectPath: subDir, engineerSlug: "fe" }),
      /INVALID/,
    );

    // _shared rejected as engineer slug, topic id, and skill id
    assert.throws(() => validateEngineerSlugStrict("_shared"), /INVALID/);
    assert.throws(() => validateTopicId("_shared"), /INVALID/);
    assert.throws(() => validateSkillId("_shared"), /INVALID/);
    await assert.rejects(
      () => resolveKnowledgeTarget(mock.paseo, { scope: "global", engineerSlug: "_shared" }),
      /INVALID/,
    );
    await assert.rejects(
      () => resolveKnowledgeTarget(mock.paseo, { scope: "project", projectPath: wtDir, engineerSlug: "_shared" }),
      /INVALID/,
    );

    // Path traversal validation
    for (const badPath of [
      "../escape",
      "a/../b",
      "/abs/file.md",
      "a\\b.md",
      "a\0b.md",
      ".paseo-tmp-foo",
      "a/b/c/d/e/f/g/h/i.md",
    ]) {
      assert.throws(() => validateSkillRelativePath(badPath), /INVALID/, `Should reject ${badPath}`);
    }

    // Symlink escape tests on read & write
    const outsideSecret = path.join(outsideDir, "secret.md");
    await writeFile(outsideSecret, "TOP_SECRET\n", "utf8");

    // 1. Symlinked memory.md
    const symProj1 = path.join(env.root, "sym-proj-1");
    await mkdir(path.join(symProj1, ".paseo", "engineers", "fe"), { recursive: true });
    await symlink(outsideSecret, path.join(symProj1, ".paseo", "engineers", "fe", "memory.md"));
    // 2. Symlinked engineer dir
    const symProj2 = path.join(env.root, "sym-proj-2");
    await mkdir(path.join(symProj2, ".paseo", "engineers"), { recursive: true });
    await symlink(outsideDir, path.join(symProj2, ".paseo", "engineers", "fe"));
    // 3. Symlinked topic file
    const symProj3 = path.join(env.root, "sym-proj-3");
    await mkdir(path.join(symProj3, ".paseo", "engineers", "fe", "memory"), { recursive: true });
    await symlink(outsideSecret, path.join(symProj3, ".paseo", "engineers", "fe", "memory", "leak.md"));
    // 4. Symlinked skill directory
    const symProj4 = path.join(env.root, "sym-proj-4");
    await mkdir(path.join(symProj4, ".paseo", "engineers", "fe", "skills"), { recursive: true });
    await symlink(outsideDir, path.join(symProj4, ".paseo", "engineers", "fe", "skills", "bad-skill"));
    // 5. Symlinked file inside skill directory
    const symProj5 = path.join(env.root, "sym-proj-5");
    await mkdir(path.join(symProj5, ".paseo", "engineers", "fe", "skills", "s1"), { recursive: true });
    await symlink(outsideSecret, path.join(symProj5, ".paseo", "engineers", "fe", "skills", "s1", "SKILL.md"));

    const symMock = createMockPaseo({
      projects: [symProj1, symProj2, symProj3, symProj4, symProj5].map((p, i) => ({
        projectId: `prj_sym_${i}`,
        projectDisplayName: `Sym${i}`,
        projectRootPath: p,
      })),
    });

    const symlinkTargets = [
      { target: { scope: "project", projectPath: symProj1, engineerSlug: "fe" }, file: { kind: "memory" } },
      { target: { scope: "project", projectPath: symProj2, engineerSlug: "fe" }, file: { kind: "memory" } },
      { target: { scope: "project", projectPath: symProj3, engineerSlug: "fe" }, file: { kind: "topic", id: "leak" } },
      { target: { scope: "project", projectPath: symProj4, engineerSlug: "fe" }, file: { kind: "skill", id: "bad-skill", path: "SKILL.md" } },
      { target: { scope: "project", projectPath: symProj5, engineerSlug: "fe" }, file: { kind: "skill", id: "s1", path: "SKILL.md" } },
    ];
    for (const c of symlinkTargets) {
      await assert.rejects(
        () => server.invokeRpc(knowledgeReadRpc, c, { paseo: symMock.paseo }),
        /INVALID/,
      );
      await assert.rejects(
        () => server.invokeRpc(knowledgeWriteRpc, { ...c, expectedRevision: null, text: "pwnd" }, { paseo: symMock.paseo }),
        /INVALID/,
      );
    }

    // 6. Symlinked .paseo directory rejected by binding
    const symPaseoProj = path.join(env.root, "sym-paseo");
    await mkdir(symPaseoProj, { recursive: true });
    await symlink(outsideDir, path.join(symPaseoProj, ".paseo"));
    const symPaseoMock = createMockPaseo({
      projects: [{ projectId: "prj_sp", projectDisplayName: "SP", projectRootPath: symPaseoProj }],
    });
    await assert.rejects(
      () => resolveKnowledgeTarget(symPaseoMock.paseo, { scope: "project", projectPath: symPaseoProj, engineerSlug: "fe" }),
      /INVALID/,
    );
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("omitted flags default to ON across helpers, knowledge resolution, context injection, dreaming, and engineers_skill_manage while explicit false strictly disables", async () => {
  // Helper defaults and explicit overrides
  assert.equal(isGlobalMemoryEnabled({}), true);
  assert.equal(isGlobalMemoryEnabled({ globalMemoryEnabled: true }), true);
  assert.equal(isGlobalMemoryEnabled({ globalMemoryEnabled: false }), false);

  assert.equal(isGlobalSkillsEnabled({}), true);
  assert.equal(isGlobalSkillsEnabled({ globalSkillsEnabled: true }), true);
  assert.equal(isGlobalSkillsEnabled({ globalSkillsEnabled: false }), false);

  assert.equal(isProjectMemoryEnabled({}), true);
  assert.equal(isProjectMemoryEnabled({ projectMemoryEnabled: true }), true);
  assert.equal(isProjectMemoryEnabled({ projectMemoryEnabled: false }), false);

  assert.equal(isGlobalMemoryIncluded({}), true);
  assert.equal(isGlobalMemoryIncluded({ muteGlobalMemory: false }), true);
  assert.equal(isGlobalMemoryIncluded({ muteGlobalMemory: true }), false);

  assert.equal(isProjectSkillsEnabled({}), true);
  assert.equal(isProjectSkillsEnabled({ projectSkillsEnabled: true }), true);
  assert.equal(isProjectSkillsEnabled({ projectSkillsEnabled: false }), false);

  const env = await createTempEnv("paseo-engineers-default-on-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE" });
    assert.equal("globalMemoryEnabled" in eng, false);
    assert.equal("globalSkillsEnabled" in eng, false);
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: { instructions: "" } } });

    const ws = makeWorkspace({ id: "ws_on", projectId: "prj_on", projectRootPath: env.projectDir });
    const agent = makeAgent({ id: "a_on", workspaceId: "ws_on", engineerSlug: "fe", engineerName: "FE" });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_on", projectDisplayName: "OnProj", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents: [agent],
    });

    const projResolved = await resolveKnowledgeTarget(mock.paseo, {
      scope: "project",
      projectPath: env.projectDir,
      engineerSlug: "fe",
    });
    assert.equal(projResolved.memoryEnabled, true);
    assert.equal(projResolved.skillsEnabled, true);
    assert.equal(projResolved.muteGlobalMemory, false);

    const globalResolved = await resolveKnowledgeTarget(mock.paseo, {
      scope: "global",
      engineerSlug: "fe",
    });
    assert.equal(globalResolved.memoryEnabled, true);
    assert.equal(globalResolved.skillsEnabled, true);

    const ctx = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [],
      assignment: { instructions: "" },
      projectPath: env.projectDir,
      projectName: "OnProj",
      isAssignedEngineer: true,
    });
    assert.equal(ctx.globalMemoryEnabled, true);
    assert.equal(ctx.projectMemoryEnabled, true);
    assert.equal(ctx.globalSkillsEnabled, true);
    assert.equal(ctx.projectSkillsEnabled, true);
    assert.match(ctx.knowledgePrompt, /### Global Memory & Decisions/);
    assert.match(ctx.knowledgePrompt, /### Project Memory & Decisions/);

    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const toolCtx = makeToolContext(mock.paseo, {
      id: "a_on",
      workspaceId: "ws_on",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    assert.equal(
      (await skillTool.execute({ action: "create", id: "proj-default", text: "---\nname: proj-default\n---\n" }, toolCtx)).isError,
      undefined,
    );
    assert.equal(
      (await skillTool.execute({ action: "create", scope: "global", id: "glob-default", text: "---\nname: glob-default\n---\n" }, toolCtx)).isError,
      undefined,
    );

    assert.equal(
      (await server.invokeRpc(dreamStartRpc, { workspaceId: "ws_on", agentId: "a_on", scope: "project" }, { paseo: mock.paseo })).dream.status,
      "queued",
    );
    assert.equal(
      (await server.invokeRpc(dreamStartRpc, { workspaceId: "ws_on", agentId: "a_on", scope: "global" }, { paseo: mock.paseo })).dream.status,
      "queued",
    );

    // Explicit false strictly disables project scope with zero spillover to omitted/ON global
    await server.invokeRpc(
      saveProjectTeamRpc,
      {
        projectPath: env.projectDir,
        config: {
          version: 1,
          engineers: { fe: { instructions: "", projectMemoryEnabled: false, projectSkillsEnabled: false } },
        },
      },
      { paseo: mock.paseo },
    );
    const blockedSkill = await skillTool.execute(
      { action: "create", id: "no-spill", text: "---\nname: no-spill\n---\n" },
      toolCtx,
    );
    assert.equal(blockedSkill.isError, true);
    assert.match(blockedSkill.text, /DISABLED/);
    assert.equal(existsSync(path.join(path.dirname(env.engineersDir), "skills", "fe", "no-spill")), false);
    assert.equal(existsSync(path.join(path.dirname(env.engineersDir), "skills", "_shared", "no-spill")), false);

    await assert.rejects(
      () => server.invokeRpc(dreamStartRpc, { workspaceId: "ws_on", agentId: "a_on", scope: "project" }, { paseo: mock.paseo }),
      /DISABLED/,
    );
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("turn attribution, concurrent turn overlap -> 'disk', no double journaling on UI writes, and multipart _shared undo", async () => {
  const env = await createTempEnv("paseo-engineers-journal-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true, projectSkillsEnabled: true } },
    });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const ws = makeWorkspace({ id: "ws_j", projectId: "prj_j", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_j", projectDisplayName: "JProj", projectRootPath: env.projectDir }],
      workspaces: [ws],
    });
    const memPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    await mkdir(path.dirname(memPath), { recursive: true });

    const hookA = makeHookAgent({
      id: "agent_a",
      workspaceId: "ws_j",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    const hookB = makeHookAgent({
      id: "agent_b",
      workspaceId: "ws_j",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });

    // 1. Clean single turn direct edit -> source: "agent", agentId: "agent_a"
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "t1" }, { paseo: mock.paseo });
    await writeFile(memPath, "v1\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookA, turnId: "t1" }, { paseo: mock.paseo });

    // 2. External edit between turns -> source: "disk", agentId: null
    await writeFile(memPath, "v2-disk\n", "utf8");
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "t2" }, { paseo: mock.paseo });

    // 3. UI write during active turn advances baseline -> NO double journaling in turn.after
    const r2 = await server.invokeRpc(knowledgeReadRpc, { target: projTarget, file: { kind: "memory" } }, { paseo: mock.paseo });
    await server.invokeRpc(
      knowledgeWriteRpc,
      { target: projTarget, file: { kind: "memory" }, expectedRevision: r2.revision, text: "v3-ui\n" },
      { paseo: mock.paseo },
    );
    await server.invokeHook("agent.turn.after", { agent: hookA, turnId: "t2" }, { paseo: mock.paseo });

    // 4. Overlapping concurrent turns -> source: "disk", agentId: null
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "ov_a" }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.before", { agent: hookB, turnId: "ov_b" }, { paseo: mock.paseo });
    await writeFile(memPath, "v4-overlap\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookA, turnId: "ov_a" }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.after", { agent: hookB, turnId: "ov_b" }, { paseo: mock.paseo });

    // 5. Subsequent clean solo turn -> attributed back to "agent"
    await server.invokeHook("agent.turn.before", { agent: hookB, turnId: "t5" }, { paseo: mock.paseo });
    await writeFile(memPath, "v5-solo-b\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookB, turnId: "t5" }, { paseo: mock.paseo });

    const journal = await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo });
    const summary = journal.entries.map((e) => ({ source: e.source, agentId: e.agentId }));
    assert.deepEqual(summary, [
      { source: "agent", agentId: "agent_b" },
      { source: "disk", agentId: null },
      { source: "ui", agentId: null },
      { source: "disk", agentId: null },
      { source: "agent", agentId: "agent_a" },
    ]);

    // 6. Multipart _shared skill batch undo all-or-none including activation state
    const sharedTarget = { scope: "shared" };
    const createdRoot = await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: "combo-skill", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: combo-skill\ndescription: Combo\n---\n# Combo\n",
      },
      { paseo: mock.paseo },
    );
    // UI-created _shared skill is active immediately
    assert.equal((await readSharedSkillsState()).enabled["combo-skill"], true);

    await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: "combo-skill", path: "scripts/run.sh" },
        expectedRevision: null,
        text: "#!/bin/sh\necho ok\n",
      },
      { paseo: mock.paseo },
    );
    const afterAux = await server.invokeRpc(
      knowledgeReadRpc,
      { target: sharedTarget, file: { kind: "skill", id: "combo-skill", path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    assert.notEqual(createdRoot.revision, afterAux.revision);

    // Stale expectedRevision rejected with CONFLICT
    await assert.rejects(
      () =>
        server.invokeRpc(
          sharedSkillSetEnabledRpc,
          { id: "combo-skill", enabled: false, expectedRevision: createdRoot.revision },
          { paseo: mock.paseo },
        ),
      /CONFLICT/,
    );
    const disabledRes = await server.invokeRpc(
      sharedSkillSetEnabledRpc,
      { id: "combo-skill", enabled: false, expectedRevision: afterAux.revision },
      { paseo: mock.paseo },
    );
    assert.equal((await readSharedSkillsState()).enabled["combo-skill"], false);
    const enabledRes = await server.invokeRpc(
      sharedSkillSetEnabledRpc,
      { id: "combo-skill", enabled: true, expectedRevision: disabledRes.revision },
      { paseo: mock.paseo },
    );
    assert.equal((await readSharedSkillsState()).enabled["combo-skill"], true);

    // Delete entire skill -> single multipart journal entry with both files + beforeEnabled: true
    const delRes = await server.invokeRpc(
      knowledgeDeleteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: "combo-skill", path: "SKILL.md" },
        expectedRevision: enabledRes.revision,
      },
      { paseo: mock.paseo },
    );
    assert.equal((await readSharedSkillsState()).enabled["combo-skill"], undefined);
    const delDetail = await server.invokeRpc(
      journalGetRpc,
      { target: sharedTarget, id: delRes.journalId },
      { paseo: mock.paseo },
    );
    assert.equal(delDetail.changes.length, 2);
    assert.equal(delDetail.entry.canUndo, true);

    // If an extra file appears in the deleted skill dir, undo is blocked all-or-none
    const extraPath = path.join(path.dirname(env.engineersDir), "skills", "_shared", "combo-skill", "extra.txt");
    await mkdir(path.dirname(extraPath), { recursive: true });
    await writeFile(extraPath, "conflict", "utf8");
    await assert.rejects(
      () => server.invokeRpc(journalUndoRpc, { target: sharedTarget, id: delRes.journalId }, { paseo: mock.paseo }),
      /CONFLICT/,
    );
    // Remove conflicting extra file -> undo restores SKILL.md, scripts/run.sh, AND enabled: true
    const { unlink } = await import("node:fs/promises");
    await unlink(extraPath);

    await server.invokeRpc(journalUndoRpc, { target: sharedTarget, id: delRes.journalId }, { paseo: mock.paseo });
    const restoredRoot = await server.invokeRpc(
      knowledgeReadRpc,
      { target: sharedTarget, file: { kind: "skill", id: "combo-skill", path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    const restoredAux = await server.invokeRpc(
      knowledgeReadRpc,
      { target: sharedTarget, file: { kind: "skill", id: "combo-skill", path: "scripts/run.sh" } },
      { paseo: mock.paseo },
    );
    assert.match(restoredRoot.text ?? "", /# Combo/);
    assert.match(restoredAux.text ?? "", /echo ok/);
    assert.equal((await readSharedSkillsState()).enabled["combo-skill"], true);
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("regression: undoing skill SKILL.md creation is blocked with CONFLICT when supporting files exist", async () => {
  const env = await createTempEnv("paseo-engineers-reg-skill-undo-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectSkillsEnabled: true } },
    });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_r", projectDisplayName: "R", projectRootPath: env.projectDir }],
    });

    const createRes = await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "reg-skill", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: reg-skill\n---\n# Reg\n",
      },
      { paseo: mock.paseo },
    );
    await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "reg-skill", path: "scripts/helper.sh" },
        expectedRevision: null,
        text: "#!/bin/sh\necho helper\n",
      },
      { paseo: mock.paseo },
    );

    const journal = await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo });
    const e1 = journal.entries.find((e) => e.id === createRes.journalId);
    assert.ok(e1);
    assert.equal(
      e1.canUndo,
      false,
      "Undoing SKILL.md creation must be blocked while supporting files exist so SKILL.md is not deleted leaving orphans",
    );
    await assert.rejects(
      () => server.invokeRpc(journalUndoRpc, { target: projTarget, id: createRes.journalId }, { paseo: mock.paseo }),
      /CONFLICT/,
    );
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("regression: undoing supporting-file deletion is blocked with CONFLICT after SKILL.md is deleted", async () => {
  const env = await createTempEnv("paseo-engineers-reg-sup-undo-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectSkillsEnabled: true } },
    });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_su", projectDisplayName: "SU", projectRootPath: env.projectDir }],
    });

    await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "sup-undo", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: sup-undo\n---\n# Sup\n",
      },
      { paseo: mock.paseo },
    );
    const auxWrite = await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "sup-undo", path: "scripts/helper.sh" },
        expectedRevision: null,
        text: "#!/bin/sh\necho hi\n",
      },
      { paseo: mock.paseo },
    );
    const delAux = await server.invokeRpc(
      knowledgeDeleteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "sup-undo", path: "scripts/helper.sh" },
        expectedRevision: auxWrite.revision,
      },
      { paseo: mock.paseo },
    );

    const rootRead = await server.invokeRpc(
      knowledgeReadRpc,
      { target: projTarget, file: { kind: "skill", id: "sup-undo", path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    await server.invokeRpc(
      knowledgeDeleteRpc,
      {
        target: projTarget,
        file: { kind: "skill", id: "sup-undo", path: "SKILL.md" },
        expectedRevision: rootRead.revision,
      },
      { paseo: mock.paseo },
    );

    const auxDelDetail = await server.invokeRpc(
      journalGetRpc,
      { target: projTarget, id: delAux.journalId },
      { paseo: mock.paseo },
    );
    assert.equal(auxDelDetail.entry.canUndo, false);
    await assert.rejects(
      () => server.invokeRpc(journalUndoRpc, { target: projTarget, id: delAux.journalId }, { paseo: mock.paseo }),
      /CONFLICT/,
    );
    assert.equal(
      existsSync(path.join(env.projectDir, ".paseo", "engineers", "fe", "skills", "sup-undo", "scripts", "helper.sh")),
      false,
    );
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("regression: activeTurns cleans up when target is disabled/muted mid-turn or agent closes/archives", async () => {
  const env = await createTempEnv("paseo-engineers-reg-turns-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", globalMemoryEnabled: true }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true, muteGlobalMemory: false } },
    });

    const projTarget = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const globalTarget = { scope: "global", engineerSlug: "fe" };
    const ws = makeWorkspace({ id: "ws_rt", projectId: "prj_rt", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_rt", projectDisplayName: "RT", projectRootPath: env.projectDir }],
      workspaces: [ws],
    });

    const projMemPath = path.join(env.projectDir, ".paseo", "engineers", "fe", "memory.md");
    const globalMemPath = path.join(path.dirname(env.engineersDir), "memory", "fe", "memory.md");
    await mkdir(path.dirname(projMemPath), { recursive: true });
    await mkdir(path.dirname(globalMemPath), { recursive: true });

    const hookA = makeHookAgent({
      id: "agent_a",
      workspaceId: "ws_rt",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    const hookB = makeHookAgent({
      id: "agent_b",
      workspaceId: "ws_rt",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });

    // 1. Mid-turn projectMemoryEnabled -> false
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "t_mid_disable" }, { paseo: mock.paseo });
    await server.invokeRpc(
      saveProjectTeamRpc,
      {
        projectPath: env.projectDir,
        config: { version: 1, engineers: { fe: { instructions: "", projectMemoryEnabled: false, muteGlobalMemory: false } } },
      },
      { paseo: mock.paseo },
    );
    await server.invokeHook("agent.turn.after", { agent: hookA, turnId: "t_mid_disable" }, { paseo: mock.paseo });
    await server.invokeRpc(
      saveProjectTeamRpc,
      {
        projectPath: env.projectDir,
        config: { version: 1, engineers: { fe: { instructions: "", projectMemoryEnabled: true, muteGlobalMemory: false } } },
      },
      { paseo: mock.paseo },
    );
    await server.invokeHook("agent.turn.before", { agent: hookB, turnId: "t_after_reenable" }, { paseo: mock.paseo });
    await writeFile(projMemPath, "proj-clean-1\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookB, turnId: "t_after_reenable" }, { paseo: mock.paseo });
    const projJournal1 = await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo });
    assert.deepEqual(
      { source: projJournal1.entries[0]?.source, agentId: projJournal1.entries[0]?.agentId },
      { source: "agent", agentId: "agent_b" },
    );

    // 2. Mid-turn muteGlobalMemory -> true
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "t_mid_mute" }, { paseo: mock.paseo });
    await server.invokeRpc(
      saveProjectTeamRpc,
      {
        projectPath: env.projectDir,
        config: { version: 1, engineers: { fe: { instructions: "", projectMemoryEnabled: true, muteGlobalMemory: true } } },
      },
      { paseo: mock.paseo },
    );
    await server.invokeHook("agent.turn.after", { agent: hookA, turnId: "t_mid_mute" }, { paseo: mock.paseo });
    await server.invokeRpc(
      saveProjectTeamRpc,
      {
        projectPath: env.projectDir,
        config: { version: 1, engineers: { fe: { instructions: "", projectMemoryEnabled: true, muteGlobalMemory: false } } },
      },
      { paseo: mock.paseo },
    );
    await server.invokeHook("agent.turn.before", { agent: hookB, turnId: "t_after_unmute" }, { paseo: mock.paseo });
    await writeFile(globalMemPath, "global-clean-1\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookB, turnId: "t_after_unmute" }, { paseo: mock.paseo });
    const globalJournal = await server.invokeRpc(journalListRpc, { target: globalTarget }, { paseo: mock.paseo });
    assert.deepEqual(
      { source: globalJournal.entries[0]?.source, agentId: globalJournal.entries[0]?.agentId },
      { source: "agent", agentId: "agent_b" },
    );

    // 3. Abrupt agent.close.after without turn.after
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "t_close" }, { paseo: mock.paseo });
    await server.invokeHook("agent.close.after", { agent: hookA }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.before", { agent: hookB, turnId: "t_after_close" }, { paseo: mock.paseo });
    await writeFile(projMemPath, "proj-clean-2\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookB, turnId: "t_after_close" }, { paseo: mock.paseo });
    const projJournal2 = await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo });
    assert.deepEqual(
      { source: projJournal2.entries[0]?.source, agentId: projJournal2.entries[0]?.agentId },
      { source: "agent", agentId: "agent_b" },
    );

    // 4. Abrupt agent.archive.after without turn.after
    await server.invokeHook("agent.turn.before", { agent: hookA, turnId: "t_arch" }, { paseo: mock.paseo });
    await server.invokeHook("agent.archive.after", { agent: hookA }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.before", { agent: hookB, turnId: "t_after_arch" }, { paseo: mock.paseo });
    await writeFile(projMemPath, "proj-clean-3\n", "utf8");
    await server.invokeHook("agent.turn.after", { agent: hookB, turnId: "t_after_arch" }, { paseo: mock.paseo });
    const projJournal3 = await server.invokeRpc(journalListRpc, { target: projTarget }, { paseo: mock.paseo });
    assert.deepEqual(
      { source: projJournal3.entries[0]?.source, agentId: projJournal3.entries[0]?.agentId },
      { source: "agent", agentId: "agent_b" },
    );
  } finally {
    clearAllTurnBaselines();
    cleanup();
    await env.cleanup();
  }
});

test("recoverPendingJournalBatches recovers allBefore, partial, already-journaled, divergent, and _shared activation batches", async () => {
  const env = await createTempEnv("paseo-engineers-crash-recovery-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectMemoryEnabled: true } },
    });

    const pendingDir = path.join(env.dataDir, "pending");
    await mkdir(pendingDir, { recursive: true });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_cr", projectDisplayName: "CR", projectRootPath: env.projectDir }],
    });

    const target = { scope: "project", projectPath: env.projectDir, engineerSlug: "fe" };
    const targetKey = canonicalTargetKey(target);
    const pendingPath = path.join(pendingDir, `${hashTargetKey(targetKey)}.json`);
    const memPath = getKnowledgeFilePath(env.projectDir, target, { kind: "memory" });
    const decPath = getKnowledgeFilePath(env.projectDir, target, { kind: "decisions" });
    await mkdir(path.dirname(memPath), { recursive: true });

    // (a) allBefore: crash before any file touched disk -> dropped cleanly with no write/journal
    await writeFile(
      pendingPath,
      JSON.stringify({
        version: 1,
        batchId: "b_before",
        targetKey,
        rootDir: env.projectDir,
        target,
        entryId: "000000000000001-000001-aaaa1111",
        at: 1,
        source: "ui",
        agentId: null,
        recordJournal: true,
        changes: [{ file: { kind: "memory" }, before: null, after: "should-not-appear\n" }],
      }),
      "utf8",
    );
    await recoverPendingJournalBatches();
    assert.equal(existsSync(pendingPath), false);
    assert.equal(existsSync(memPath), false);

    // (b) partial 1-of-2 applied before journal write -> completes remaining file AND writes journal entry
    await writeFile(memPath, "partial-mem\n", "utf8");
    const partialEntryId = "000000000000002-000001-bbbb2222";
    await writeFile(
      pendingPath,
      JSON.stringify({
        version: 1,
        batchId: "b_partial",
        targetKey,
        rootDir: env.projectDir,
        target,
        entryId: partialEntryId,
        at: 2,
        source: "dream",
        agentId: null,
        recordJournal: true,
        changes: [
          { file: { kind: "memory" }, before: null, after: "partial-mem\n" },
          { file: { kind: "decisions" }, before: null, after: "partial-dec\n" },
        ],
      }),
      "utf8",
    );
    await recoverPendingJournalBatches();
    assert.equal(existsSync(pendingPath), false);
    assert.equal(await readFile(decPath, "utf8"), "partial-dec\n");
    const afterPartial = await server.invokeRpc(journalListRpc, { target }, { paseo: mock.paseo });
    assert.deepEqual(afterPartial.entries.map((e) => e.id), [partialEntryId]);

    // (c) already applied + already journaled -> pending removed, NO duplicate entry
    await writeFile(
      pendingPath,
      JSON.stringify({
        version: 1,
        batchId: "b_dup",
        targetKey,
        rootDir: env.projectDir,
        target,
        entryId: partialEntryId,
        at: 2,
        source: "dream",
        agentId: null,
        recordJournal: true,
        changes: [
          { file: { kind: "memory" }, before: null, after: "partial-mem\n" },
          { file: { kind: "decisions" }, before: null, after: "partial-dec\n" },
        ],
      }),
      "utf8",
    );
    await recoverPendingJournalBatches();
    assert.equal(existsSync(pendingPath), false);
    assert.equal((await server.invokeRpc(journalListRpc, { target }, { paseo: mock.paseo })).entries.length, 1);

    // (d) divergent disk edit -> batch dropped without clobbering user content
    await writeFile(memPath, "user-divergent\n", "utf8");
    const errors = [];
    const origErr = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    try {
      await writeFile(
        pendingPath,
        JSON.stringify({
          version: 1,
          batchId: "b_div",
          targetKey,
          rootDir: env.projectDir,
          target,
          entryId: "000000000000003-000001-cccc3333",
          at: 3,
          source: "ui",
          agentId: null,
          recordJournal: true,
          changes: [{ file: { kind: "memory" }, before: "old\n", after: "new\n" }],
        }),
        "utf8",
      );
      await recoverPendingJournalBatches();
    } finally {
      console.error = origErr;
    }
    assert.equal(existsSync(pendingPath), false);
    assert.equal(await readFile(memPath, "utf8"), "user-divergent\n");
    assert.ok(errors.some((line) => line.includes("divergent disk content")));

    // (e) _shared activation toggle pending batch recovery
    const globalRoot = path.dirname(env.engineersDir);
    const sharedTarget = { scope: "shared" };
    const sharedKey = canonicalTargetKey(sharedTarget);
    const sharedPendingPath = path.join(pendingDir, `${hashTargetKey(sharedKey)}.json`);
    const sharedSkillText = "---\nname: rec-skill\n---\n# Rec\n";
    const sharedSkillPath = getKnowledgeFilePath(globalRoot, sharedTarget, {
      kind: "skill",
      id: "rec-skill",
      path: "SKILL.md",
    });
    await mkdir(path.dirname(sharedSkillPath), { recursive: true });
    await writeFile(sharedSkillPath, sharedSkillText, "utf8");

    // Simulate file written + shared-skills.json already flipped? No, test file-applied/activation-pending
    // Wait: matchesBefore is false when text changed OR enabled changed. Put matching text + flipped enabled.
    await setSharedSkillEnabledUi({
      id: "rec-skill",
      enabled: true,
      expectedRevision: (await server.invokeRpc(knowledgeReadRpc, { target: sharedTarget, file: { kind: "skill", id: "rec-skill", path: "SKILL.md" } }, { paseo: mock.paseo })).revision,
    });
    const sharedEntryId = "000000000000004-000001-dddd4444";
    await writeFile(
      sharedPendingPath,
      JSON.stringify({
        version: 1,
        batchId: "b_shared",
        targetKey: sharedKey,
        rootDir: globalRoot,
        target: sharedTarget,
        entryId: sharedEntryId,
        at: 4,
        source: "ui",
        agentId: null,
        recordJournal: true,
        changes: [
          {
            file: { kind: "skill", id: "rec-skill", path: "SKILL.md" },
            before: sharedSkillText,
            after: sharedSkillText,
            beforeEnabled: false,
            afterEnabled: true,
          },
        ],
      }),
      "utf8",
    );
    await recoverPendingJournalBatches();
    assert.equal(existsSync(sharedPendingPath), false);
    assert.equal((await readSharedSkillsState()).enabled["rec-skill"], true);
    const sharedJournal = await server.invokeRpc(journalListRpc, { target: sharedTarget }, { paseo: mock.paseo });
    assert.ok(sharedJournal.entries.some((e) => e.id === sharedEntryId));
    assert.equal(sha256Text(sharedSkillText).length, 64);

    // Silence unused import warning cleanly
    assert.equal(typeof deleteKnowledgeFileUi, "function");
  } finally {
    cleanup();
    await env.cleanup();
  }
});
