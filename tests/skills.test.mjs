import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import contribute from "../index.server.ts";
import {
  journalUndoRpc,
  knowledgeDeleteRpc,
  knowledgeListRpc,
  knowledgeReadRpc,
  knowledgeWriteRpc,
  learnRpc,
  sharedSkillSetEnabledRpc,
} from "../shared/rpc.ts";
import { ENGINEER_METADATA_KEY } from "../shared/types.ts";
import { resolveEngineerContext } from "../server/context-resolver.ts";
import {
  DREAM_METADATA_KEY,
  getSharedSkillsStatePath,
  readSharedSkillsState,
} from "../server/knowledge.ts";
import {
  BUILTIN_SKILL_CREATOR_ID,
  ensureBuiltinSkillsSeeded,
  resolveActiveSkillsForEngineer,
} from "../server/skills.ts";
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

const execFileAsync = promisify(execFile);
const LOADER_PATH = path.resolve(import.meta.dirname, "../scripts/test-ts-loader.mjs");
const SKILLS_MODULE_PATH = path.resolve(import.meta.dirname, "../server/skills.ts");

async function runColdSeed(env) {
  await execFileAsync(
    process.execPath,
    [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--import",
      LOADER_PATH,
      "-e",
      `import(${JSON.stringify(SKILLS_MODULE_PATH)}).then((m) => m.ensureBuiltinSkillsSeeded())`,
    ],
    {
      env: {
        ...process.env,
        PASEO_ENGINEERS_DIR: env.engineersDir,
        PASEO_ENGINEERS_DATA_DIR: env.dataDir,
      },
    },
  );
}

function makeToolContext(paseo, agentOverrides = {}) {
  return {
    paseo,
    agent: makeHookAgent(agentOverrides),
    notifications: {},
    signal: new AbortController().signal,
  };
}

test("skill-creator seeds once exclusively, stays edited/disabled/deleted across cold restarts, and recreates pending", async () => {
  const env = await createTempEnv("paseo-engineers-skill-seed-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE", globalSkillsEnabled: true });
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectSkillsEnabled: true } },
    });

    const sharedTarget = { scope: "shared" };
    const globalRoot = path.dirname(env.engineersDir);
    const skillCreatorPath = path.join(globalRoot, "skills", "_shared", BUILTIN_SKILL_CREATOR_ID, "SKILL.md");
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_s", projectDisplayName: "S", projectRootPath: env.projectDir }],
      workspaces: [makeWorkspace({ id: "ws_s", projectId: "prj_s", projectRootPath: env.projectDir })],
    });

    // 1. First seed creates skill-creator and auto-enables it
    await ensureBuiltinSkillsSeeded();
    assert.equal(existsSync(skillCreatorPath), true);
    const seededState = await readSharedSkillsState();
    assert.equal(seededState.seededBuiltins[BUILTIN_SKILL_CREATOR_ID], true);
    assert.equal(seededState.enabled[BUILTIN_SKILL_CREATOR_ID], true);

    // 2. Edit persists across cold restart
    const read1 = await server.invokeRpc(
      knowledgeReadRpc,
      { target: sharedTarget, file: { kind: "skill", id: BUILTIN_SKILL_CREATOR_ID, path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    const edited = await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: BUILTIN_SKILL_CREATOR_ID, path: "SKILL.md" },
        expectedRevision: read1.revision,
        text: "---\nname: skill-creator\ndescription: Custom edited\n---\n# Edited\n",
      },
      { paseo: mock.paseo },
    );
    await runColdSeed(env);
    assert.match(await readFile(skillCreatorPath, "utf8"), /Custom edited/);

    // 3. Disable persists across cold restart
    await server.invokeRpc(
      sharedSkillSetEnabledRpc,
      { id: BUILTIN_SKILL_CREATOR_ID, enabled: false, expectedRevision: edited.revision },
      { paseo: mock.paseo },
    );
    await runColdSeed(env);
    assert.equal((await readSharedSkillsState()).enabled[BUILTIN_SKILL_CREATOR_ID], false);

    // 4. Delete persists across cold restart AND clears enabled state
    const readBeforeDel = await server.invokeRpc(
      knowledgeReadRpc,
      { target: sharedTarget, file: { kind: "skill", id: BUILTIN_SKILL_CREATOR_ID, path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    await server.invokeRpc(
      knowledgeDeleteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: BUILTIN_SKILL_CREATOR_ID, path: "SKILL.md" },
        expectedRevision: readBeforeDel.revision,
      },
      { paseo: mock.paseo },
    );
    await runColdSeed(env);
    assert.equal(existsSync(skillCreatorPath), false);
    assert.equal((await readSharedSkillsState()).enabled[BUILTIN_SKILL_CREATOR_ID], undefined);

    // 5. Recreating skill-creator via agent tool starts pending (enabled: false)
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const recreated = await skillTool.execute(
      {
        action: "create",
        scope: "shared",
        id: BUILTIN_SKILL_CREATOR_ID,
        text: "---\nname: skill-creator\ndescription: Recreated\n---\n# New\n",
      },
      makeToolContext(mock.paseo, {
        id: "agent_fe",
        workspaceId: "ws_s",
        cwd: env.projectDir,
        metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
      }),
    );
    assert.equal(recreated.isError, undefined);
    assert.equal(recreated.structuredContent.enabled, false);
    assert.equal((await readSharedSkillsState()).enabled[BUILTIN_SKILL_CREATOR_ID], false);

    // 6. Pre-existing skill-creator file before first seed is NOT overwritten or auto-enabled
    const preEnv = await createTempEnv("paseo-engineers-preseed-");
    try {
      const prePath = path.join(path.dirname(preEnv.engineersDir), "skills", "_shared", BUILTIN_SKILL_CREATOR_ID, "SKILL.md");
      await mkdir(path.dirname(prePath), { recursive: true });
      await writeFile(prePath, "---\nname: skill-creator\ndescription: Preexisting\n---\n", "utf8");
      await runColdSeed(preEnv);
      assert.match(await readFile(prePath, "utf8"), /Preexisting/);
      const preState = JSON.parse(await readFile(path.join(preEnv.dataDir, "shared-skills.json"), "utf8"));
      assert.equal(preState.seededBuiltins[BUILTIN_SKILL_CREATOR_ID], true);
      assert.equal(preState.enabled[BUILTIN_SKILL_CREATOR_ID], undefined);
    } finally {
      await preEnv.cleanup();
    }
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("3-tier skill precedence (project > global > shared) and pending _shared exclusion", async () => {
  const env = await createTempEnv("paseo-engineers-skill-prec-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE", globalSkillsEnabled: true });
    await saveEngineer(eng);
    const assignOn = { instructions: "", projectSkillsEnabled: true };
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: assignOn } });

    const mock = createMockPaseo({
      projects: [{ projectId: "prj_p", projectDisplayName: "P", projectRootPath: env.projectDir }],
      workspaces: [makeWorkspace({ id: "ws_p", projectId: "prj_p", projectRootPath: env.projectDir })],
    });
    const ctx = makeToolContext(mock.paseo, {
      id: "agent_fe",
      workspaceId: "ws_p",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");

    // Create deploy in all 3 tiers
    await skillTool.execute(
      { action: "create", scope: "shared", id: "deploy", text: "---\nname: deploy\ndescription: Shared deploy\n---\n" },
      ctx,
    );
    await skillTool.execute(
      { action: "create", scope: "global", id: "deploy", text: "---\nname: deploy\ndescription: Global deploy\n---\n" },
      ctx,
    );
    await skillTool.execute(
      { action: "create", scope: "project", id: "deploy", text: "---\nname: deploy\ndescription: Project deploy\n---\n" },
      ctx,
    );
    // Create a pending-only shared skill
    await skillTool.execute(
      { action: "create", scope: "shared", id: "pending-only", text: "---\nname: pending-only\ndescription: Wait for UI\n---\n" },
      ctx,
    );

    // Pending _shared skill appears in list as pending, NOT in prompt index
    const sharedList = await skillTool.execute({ action: "list", scope: "shared" }, ctx);
    assert.match(sharedList.text, /pending-only \[pending UI activation\]/);

    const resolved1 = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [],
      assignment: assignOn,
      projectPath: env.projectDir,
      projectName: "P",
      isAssignedEngineer: true,
    });
    assert.equal(resolved1.activeSkills.find((s) => s.id === "pending-only"), undefined);
    assert.equal(resolved1.skillsPrompt.includes("pending-only"), false);
    assert.equal(resolved1.activeSkills.find((s) => s.id === "deploy")?.scope, "project");

    // Turn off projectSkillsEnabled -> global wins
    const activeGlobal = await resolveActiveSkillsForEngineer({
      engineer: eng,
      assignment: { instructions: "", projectSkillsEnabled: false },
      projectPath: env.projectDir,
    });
    assert.equal(activeGlobal.find((s) => s.id === "deploy")?.scope, "global");

    // Turn off globalSkillsEnabled -> shared deploy still pending -> excluded
    const engOff = { ...eng, globalSkillsEnabled: false };
    const activeNone = await resolveActiveSkillsForEngineer({
      engineer: engOff,
      assignment: { instructions: "", projectSkillsEnabled: false },
      projectPath: env.projectDir,
    });
    assert.equal(activeNone.find((s) => s.id === "deploy"), undefined);

    // Enable shared deploy -> shared wins
    const deploySharedRead = await server.invokeRpc(
      knowledgeReadRpc,
      { target: { scope: "shared" }, file: { kind: "skill", id: "deploy", path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    await server.invokeRpc(
      sharedSkillSetEnabledRpc,
      { id: "deploy", enabled: true, expectedRevision: deploySharedRead.revision },
      { paseo: mock.paseo },
    );
    const activeShared = await resolveActiveSkillsForEngineer({
      engineer: engOff,
      assignment: { instructions: "", projectSkillsEnabled: false },
      projectPath: env.projectDir,
    });
    assert.equal(activeShared.find((s) => s.id === "deploy")?.scope, "shared");
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("engineers_skill_manage supports all 8 actions, forbids activation, and enforces assignment/scope binding", async () => {
  const env = await createTempEnv("paseo-engineers-skill-tool-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", globalSkillsEnabled: false }));
    await saveEngineer(makeEngineer({ slug: "outsider", name: "Outsider", globalSkillsEnabled: true }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { instructions: "", projectSkillsEnabled: true } },
    });

    const mock = createMockPaseo({
      projects: [{ projectId: "prj_t", projectDisplayName: "T", projectRootPath: env.projectDir }],
      workspaces: [makeWorkspace({ id: "ws_t", projectId: "prj_t", projectRootPath: env.projectDir })],
    });
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const ctx = makeToolContext(mock.paseo, {
      id: "agent_fe",
      workspaceId: "ws_t",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });

    // Input schema accepts only the 8 actions (no enable/disable/activate)
    for (const forbidden of ["enable", "disable", "activate"]) {
      assert.equal(skillTool.input.safeParse({ action: forbidden, id: "x" }).success, false);
    }

    // create (default scope = project)
    const c1 = await skillTool.execute(
      { action: "create", id: "check-flow", text: "---\nname: check-flow\ndescription: Checks\n---\nStep A\nStep A\nUnique line\n" },
      ctx,
    );
    assert.equal(c1.isError, undefined);
    const rev1 = c1.structuredContent.revision;

    // create duplicate -> CONFLICT
    assert.match((await skillTool.execute({ action: "create", id: "check-flow", text: "dup" }, ctx)).text, /CONFLICT/);
    // create with non-null expectedRevision -> INVALID
    assert.match((await skillTool.execute({ action: "create", id: "other-flow", text: "x", expectedRevision: "abc" }, ctx)).text, /INVALID/);

    // list + read
    const listed = await skillTool.execute({ action: "list" }, ctx);
    assert.match(listed.text, /check-flow/);
    const readRoot = await skillTool.execute({ action: "read", id: "check-flow" }, ctx);
    assert.match(readRoot.text, /Unique line/);

    // patch: 0 matches -> CONFLICT, >1 matches -> CONFLICT, unique match succeeds
    assert.match((await skillTool.execute({ action: "patch", id: "check-flow", oldText: "Missing", newText: "X" }, ctx)).text, /CONFLICT/);
    assert.match((await skillTool.execute({ action: "patch", id: "check-flow", oldText: "Step A", newText: "Step B" }, ctx)).text, /matched 2 locations/);
    const patched = await skillTool.execute(
      { action: "patch", id: "check-flow", oldText: "Unique line", newText: "Patched line", expectedRevision: rev1 },
      ctx,
    );
    assert.equal(patched.isError, undefined);
    const rev2 = patched.structuredContent.revision;

    // edit: stale rev -> CONFLICT, identical -> journalId: null, new -> updates
    assert.match((await skillTool.execute({ action: "edit", id: "check-flow", text: "x", expectedRevision: rev1 }, ctx)).text, /CONFLICT/);
    const noop = await skillTool.execute(
      { action: "edit", id: "check-flow", text: "---\nname: check-flow\ndescription: Checks\n---\nStep A\nStep A\nPatched line\n", expectedRevision: rev2 },
      ctx,
    );
    assert.equal(noop.structuredContent.journalId, null);
    const edited = await skillTool.execute(
      { action: "edit", id: "check-flow", text: "---\nname: check-flow\ndescription: v2\n---\nBody\n", expectedRevision: rev2 },
      ctx,
    );
    assert.equal(edited.isError, undefined);

    // write_file: creates supporting file, rejects SKILL.md, missing skill, traversal, overwrite without expectedRevision
    const wf = await skillTool.execute(
      { action: "write_file", id: "check-flow", path: "scripts/deep/run.sh", text: "#!/bin/sh\necho 1\n" },
      ctx,
    );
    assert.equal(wf.isError, undefined);
    assert.match((await skillTool.execute({ action: "write_file", id: "check-flow", path: "SKILL.md", text: "no" }, ctx)).text, /INVALID/);
    assert.match((await skillTool.execute({ action: "write_file", id: "missing", path: "a.txt", text: "no" }, ctx)).text, /INVALID/);
    assert.match((await skillTool.execute({ action: "write_file", id: "check-flow", path: "../escape", text: "no" }, ctx)).text, /INVALID/);
    assert.match((await skillTool.execute({ action: "write_file", id: "check-flow", path: "scripts/deep/run.sh", text: "dup" }, ctx)).text, /CONFLICT/);

    // patch supporting file + remove_file (prunes empty subdirs)
    const pf = await skillTool.execute(
      { action: "patch", id: "check-flow", path: "scripts/deep/run.sh", oldText: "echo 1", newText: "echo 2" },
      ctx,
    );
    assert.equal(pf.isError, undefined);
    assert.match((await skillTool.execute({ action: "remove_file", id: "check-flow", path: "SKILL.md" }, ctx)).text, /INVALID/);
    const rf = await skillTool.execute(
      { action: "remove_file", id: "check-flow", path: "scripts/deep/run.sh", expectedRevision: pf.structuredContent.revision },
      ctx,
    );
    assert.equal(rf.isError, undefined);
    assert.equal(existsSync(path.join(env.projectDir, ".paseo", "engineers", "fe", "skills", "check-flow", "scripts")), false);

    // delete whole skill
    const readFinal = await skillTool.execute({ action: "read", id: "check-flow" }, ctx);
    const del = await skillTool.execute(
      { action: "delete", id: "check-flow", expectedRevision: readFinal.structuredContent.revision },
      ctx,
    );
    assert.equal(del.structuredContent.deleted, true);

    // Scope & caller guards
    assert.match((await skillTool.execute({ action: "list", scope: "global" }, ctx)).text, /DISABLED/);
    const unassignedRes = await skillTool.execute(
      { action: "list" },
      makeToolContext(mock.paseo, {
        id: "agent_out",
        workspaceId: "ws_t",
        cwd: env.projectDir,
        metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "outsider" } },
      }),
    );
    assert.match(unassignedRes.text, /UNASSIGNED/);
    assert.match(
      (await skillTool.execute({ action: "list" }, makeToolContext(mock.paseo, { id: "plain", workspaceId: "ws_t", metadata: {} }))).text,
      /UNASSIGNED/,
    );
    assert.match(
      (await skillTool.execute({ action: "list" }, makeToolContext(mock.paseo, { background: true, workspaceId: "ws_t", metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } } }))).text,
      /DISABLED/,
    );
    assert.match(
      (await skillTool.execute({ action: "list" }, makeToolContext(mock.paseo, { workspaceId: "ws_t", metadata: { [DREAM_METADATA_KEY]: "d1", [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } } }))).text,
      /DISABLED/,
    );
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("learnRpc sends queued prompt to the same focused agent and enforces scope/assignment/availability guards", async () => {
  const env = await createTempEnv("paseo-engineers-learn-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", globalSkillsEnabled: true }));
    await saveEngineer(makeEngineer({ slug: "fe-off", name: "FE Off", globalSkillsEnabled: false }));
    await saveEngineer(makeEngineer({ slug: "outsider", name: "Outsider" }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: {
        fe: { instructions: "", projectSkillsEnabled: true },
        "fe-off": { instructions: "", projectSkillsEnabled: false },
      },
    });

    const ws = makeWorkspace({ id: "ws_l", projectId: "prj_l", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a_fe", workspaceId: "ws_l", engineerSlug: "fe", engineerName: "FE" }),
      makeAgent({ id: "a_off", workspaceId: "ws_l", engineerSlug: "fe-off", engineerName: "FE Off" }),
      makeAgent({ id: "a_out", workspaceId: "ws_l", engineerSlug: "outsider", engineerName: "Outsider" }),
      makeAgent({ id: "a_plain", workspaceId: "ws_l", title: "Plain" }),
      makeAgent({ id: "a_arch", workspaceId: "ws_l", archivedAt: "2026-01-01T00:00:00Z", engineerSlug: "fe" }),
      makeAgent({ id: "a_bg", workspaceId: "ws_l", background: true, engineerSlug: "fe" }),
      makeAgent({ id: "a_other_ws", workspaceId: "ws_other", engineerSlug: "fe" }),
    ];
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_l", projectDisplayName: "L", projectRootPath: env.projectDir }],
      workspaces: [ws],
      agents,
    });

    for (const scope of ["project", "global", "shared"]) {
      const res = await server.invokeRpc(
        learnRpc,
        { workspaceId: "ws_l", agentId: "a_fe", scope, instructions: `Capture ${scope}` },
        { paseo: mock.paseo },
      );
      assert.deepEqual(res, { sent: true });
      const sent = mock.calls.agentsSend.at(-1);
      assert.equal(sent.agentId, "a_fe");
      assert.equal(sent.options.activeTurnBehavior, "queue");
      assert.match(sent.text, new RegExp(`scope: "${scope}"`));
      assert.match(sent.text, new RegExp(`Capture ${scope}`));
    }
    assert.equal(mock.calls.agentsCreate.length, 0);

    // Guards
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_off", scope: "project", instructions: "" }, { paseo: mock.paseo }), /DISABLED/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_off", scope: "global", instructions: "" }, { paseo: mock.paseo }), /DISABLED/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_bg", scope: "project", instructions: "" }, { paseo: mock.paseo }), /DISABLED/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_out", scope: "project", instructions: "" }, { paseo: mock.paseo }), /UNASSIGNED/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_plain", scope: "project", instructions: "" }, { paseo: mock.paseo }), /UNASSIGNED/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_arch", scope: "project", instructions: "" }, { paseo: mock.paseo }), /UNAVAILABLE/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_missing", scope: "project", instructions: "" }, { paseo: mock.paseo }), /UNAVAILABLE/);
    await assert.rejects(() => server.invokeRpc(learnRpc, { workspaceId: "ws_l", agentId: "a_other_ws", scope: "project", instructions: "" }, { paseo: mock.paseo }), /INVALID/);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("regression: corrupt shared-skills.json throws UNAVAILABLE without wiping activations or re-seeding skill-creator", async () => {
  const env = await createTempEnv("paseo-engineers-reg-corrupt-shared-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const sharedTarget = { scope: "shared" };
    const globalRoot = path.dirname(env.engineersDir);
    const skillCreatorPath = path.join(globalRoot, "skills", "_shared", BUILTIN_SKILL_CREATOR_ID, "SKILL.md");
    const statePath = getSharedSkillsStatePath();
    const mock = createMockPaseo({});

    // Seed skill-creator, create & enable keep-me, then delete skill-creator
    await ensureBuiltinSkillsSeeded();
    const keepWrite = await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: "keep-me", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: keep-me\n---\n# Keep\n",
      },
      { paseo: mock.paseo },
    );
    await server.invokeRpc(
      sharedSkillSetEnabledRpc,
      { id: "keep-me", enabled: true, expectedRevision: keepWrite.revision },
      { paseo: mock.paseo },
    );
    const creatorRead = await server.invokeRpc(
      knowledgeReadRpc,
      { target: sharedTarget, file: { kind: "skill", id: BUILTIN_SKILL_CREATOR_ID, path: "SKILL.md" } },
      { paseo: mock.paseo },
    );
    await server.invokeRpc(
      knowledgeDeleteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: BUILTIN_SKILL_CREATOR_ID, path: "SKILL.md" },
        expectedRevision: creatorRead.revision,
      },
      { paseo: mock.paseo },
    );
    assert.equal(existsSync(skillCreatorPath), false);

    // Overwrite shared-skills.json with invalid JSON
    const corruptRaw = "{ corrupt json\n";
    await writeFile(statePath, corruptRaw, "utf8");

    await assert.rejects(() => readSharedSkillsState(), /UNAVAILABLE/);
    await assert.rejects(() => runColdSeed(env), /UNAVAILABLE/);
    await assert.rejects(
      () => server.invokeRpc(knowledgeListRpc, { target: sharedTarget }, { paseo: mock.paseo }),
      /UNAVAILABLE/,
    );
    await assert.rejects(
      () =>
        server.invokeRpc(
          sharedSkillSetEnabledRpc,
          { id: "keep-me", enabled: false, expectedRevision: "any" },
          { paseo: mock.paseo },
        ),
      /UNAVAILABLE/,
    );

    // File must remain untouched and skill-creator must NOT be re-seeded
    assert.equal(await readFile(statePath, "utf8"), corruptRaw);
    assert.equal(existsSync(skillCreatorPath), false);

    // Also reject invalid schema version and non-boolean enabled flag
    await writeFile(statePath, '{"version":2,"enabled":{},"seededBuiltins":{}}\n', "utf8");
    await assert.rejects(() => readSharedSkillsState(), /UNAVAILABLE/);

    await writeFile(statePath, '{"version":1,"enabled":{"keep-me":"yes"},"seededBuiltins":{}}\n', "utf8");
    await assert.rejects(() => readSharedSkillsState(), /UNAVAILABLE/);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("UI-created _shared skills activate immediately and undo cleanly, while agent-created _shared skills start pending", async () => {
  const env = await createTempEnv("paseo-engineers-shared-ui-vs-agent-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE" });
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: { instructions: "" } } });

    const sharedTarget = { scope: "shared" };
    const globalRoot = path.dirname(env.engineersDir);
    const uiSkillPath = path.join(globalRoot, "skills", "_shared", "ui-shared-skill", "SKILL.md");
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_sa", projectDisplayName: "SA", projectRootPath: env.projectDir }],
      workspaces: [makeWorkspace({ id: "ws_sa", projectId: "prj_sa", projectRootPath: env.projectDir })],
    });

    // 1. UI-created _shared skill is immediately active
    const createUi = await server.invokeRpc(
      knowledgeWriteRpc,
      {
        target: sharedTarget,
        file: { kind: "skill", id: "ui-shared-skill", path: "SKILL.md" },
        expectedRevision: null,
        text: "---\nname: ui-shared-skill\ndescription: Created in UI\n---\n# UI\n",
      },
      { paseo: mock.paseo },
    );
    assert.equal((await readSharedSkillsState()).enabled["ui-shared-skill"], true);
    const activeAfterUi = await resolveActiveSkillsForEngineer({
      engineer: eng,
      assignment: { instructions: "" },
      projectPath: env.projectDir,
    });
    assert.equal(activeAfterUi.find((s) => s.id === "ui-shared-skill")?.enabled, true);

    // Undo creation removes file and clears enabled state
    const undoCreate = await server.invokeRpc(
      journalUndoRpc,
      { target: sharedTarget, id: createUi.journalId },
      { paseo: mock.paseo },
    );
    assert.equal(existsSync(uiSkillPath), false);
    assert.equal((await readSharedSkillsState()).enabled["ui-shared-skill"], undefined);
    const activeAfterUndo = await resolveActiveSkillsForEngineer({
      engineer: eng,
      assignment: { instructions: "" },
      projectPath: env.projectDir,
    });
    assert.equal(activeAfterUndo.find((s) => s.id === "ui-shared-skill"), undefined);

    // Undo of the undo restores SKILL.md AND enabled: true
    await server.invokeRpc(
      journalUndoRpc,
      { target: sharedTarget, id: undoCreate.journalId },
      { paseo: mock.paseo },
    );
    assert.equal(existsSync(uiSkillPath), true);
    assert.equal((await readSharedSkillsState()).enabled["ui-shared-skill"], true);

    // 2. Agent-created _shared skill still starts pending (enabled: false)
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const agentCreate = await skillTool.execute(
      {
        action: "create",
        scope: "shared",
        id: "agent-shared-skill",
        text: "---\nname: agent-shared-skill\ndescription: Created by agent\n---\n# Agent\n",
      },
      makeToolContext(mock.paseo, {
        id: "agent_fe",
        workspaceId: "ws_sa",
        cwd: env.projectDir,
        metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
      }),
    );
    assert.equal(agentCreate.structuredContent.enabled, false);
    assert.equal((await readSharedSkillsState()).enabled["agent-shared-skill"], false);
    const activeAfterAgent = await resolveActiveSkillsForEngineer({
      engineer: eng,
      assignment: { instructions: "" },
      projectPath: env.projectDir,
    });
    assert.equal(activeAfterAgent.find((s) => s.id === "agent-shared-skill"), undefined);
  } finally {
    cleanup();
    await env.cleanup();
  }
});
