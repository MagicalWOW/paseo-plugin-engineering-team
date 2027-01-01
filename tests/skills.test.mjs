import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  dreamStartRpc,
  journalUndoRpc,
  knowledgeReadRpc,
  knowledgeWriteRpc,
  learnRpc,
} from "../shared/rpc.ts";
import { ENGINEER_METADATA_KEY, KnowledgeTargetSchema } from "../shared/types.ts";
import { resolveEngineerContext } from "../server/context-resolver.ts";
import { DREAM_METADATA_KEY, getGlobalKnowledgeRoot } from "../server/knowledge.ts";
import { resolveActiveSkillsForEngineer } from "../server/skills.ts";
import { saveEngineer, writeProjectTeam } from "../server/storage.ts";
import { createEngineerTools } from "../server/tools.ts";
import {
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeAgent,
  makeEngineer,
  makeToolContext,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

test("2-tier skill precedence (project > global) and scope disable flags", async () => {
  const env = await createTempEnv("paseo-engineers-skill-prec-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const eng = makeEngineer({ slug: "fe", name: "FE", globalSkillsEnabled: true });
    await saveEngineer(eng);
    const assignOn = { projectSkillsEnabled: true };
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

    // Create deploy in both tiers
    await skillTool.execute(
      { action: "create", scope: "global", id: "deploy", text: "---\nname: deploy\ndescription: Global deploy\n---\n" },
      ctx,
    );
    await skillTool.execute(
      { action: "create", scope: "project", id: "deploy", text: "---\nname: deploy\ndescription: Project deploy\n---\n" },
      ctx,
    );

    const resolved1 = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [],
      assignment: assignOn,
      projectPath: env.projectDir,
      projectName: "P",
      isAssignedEngineer: true,
    });
    assert.equal(resolved1.activeSkills.find((s) => s.id === "deploy")?.scope, "project");
    assert.doesNotMatch(resolved1.skillsPrompt, /shared/i);

    // Turn off projectSkillsEnabled -> global wins
    const activeGlobal = await resolveActiveSkillsForEngineer({
      engineer: eng,
      assignment: { projectSkillsEnabled: false },
      projectPath: env.projectDir,
    });
    assert.equal(activeGlobal.find((s) => s.id === "deploy")?.scope, "global");

    // Turn off globalSkillsEnabled too -> no active skills
    const engOff = { ...eng, globalSkillsEnabled: false };
    const activeNone = await resolveActiveSkillsForEngineer({
      engineer: engOff,
      assignment: { projectSkillsEnabled: false },
      projectPath: env.projectDir,
    });
    assert.equal(activeNone.length, 0);
  } finally {
    cleanup();
    await env.cleanup();
  }
});

test("engineers_skill_manage supports all 8 actions across project and global scopes, rejects shared scope, and enforces assignment/scope binding", async () => {
  const env = await createTempEnv("paseo-engineers-skill-tool-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    await saveEngineer(makeEngineer({ slug: "fe", name: "FE", globalSkillsEnabled: false }));
    await saveEngineer(makeEngineer({ slug: "outsider", name: "Outsider", globalSkillsEnabled: true }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { fe: { projectSkillsEnabled: true } },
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

    // Input schema accepts only the 8 actions and only project/global scopes
    for (const forbidden of ["enable", "disable", "activate"]) {
      assert.equal(skillTool.input.safeParse({ action: forbidden, id: "x" }).success, false);
    }
    assert.equal(skillTool.input.safeParse({ action: "list", scope: "shared" }).success, false);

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

test("learnRpc sends queued prompt to the same focused agent for project/global scopes and enforces guards", async () => {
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
        fe: { projectSkillsEnabled: true },
        "fe-off": { projectSkillsEnabled: false },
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

    for (const scope of ["project", "global"]) {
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

    // Rejects removed shared scope at schema boundary
    assert.equal(
      learnRpc.input.safeParse({ workspaceId: "ws_l", agentId: "a_fe", scope: "shared", instructions: "" }).success,
      false,
    );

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

test("removed shared scope is rejected at schema/RPC boundaries, legacy _shared disk files are ignored, global skill CRUD and UI undo work end to end", async () => {
  const env = await createTempEnv("paseo-engineers-skill-e2e-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    // No shared-skill RPC or schema scope remains registered
    assert.equal(
      server.rpcNames().some((name) => name.includes("shared")),
      false,
      "No shared-skill RPC may be registered",
    );
    assert.equal(KnowledgeTargetSchema.safeParse({ scope: "shared" }).success, false);
    assert.equal(
      dreamStartRpc.input.safeParse({ workspaceId: "ws_1", agentId: "a_1", scope: "shared" }).success,
      false,
    );

    const eng = makeEngineer({ slug: "fe", name: "FE" });
    await saveEngineer(eng);
    await writeProjectTeam(env.projectDir, { version: 1, engineers: { fe: {} } });

    // Pre-existing legacy _shared directory on disk is ignored even while valid global skills load
    const legacySharedSkill = path.join(getGlobalKnowledgeRoot(), "skills", "_shared", "legacy-team", "SKILL.md");
    await mkdir(path.dirname(legacySharedSkill), { recursive: true });
    await writeFile(legacySharedSkill, "---\nname: legacy-team\ndescription: Old shared\n---\nBody\n", "utf8");

    const mock = createMockPaseo({
      projects: [{ projectId: "prj_e2e", projectDisplayName: "E2E", projectRootPath: env.projectDir }],
      workspaces: [makeWorkspace({ id: "ws_e2e", projectId: "prj_e2e", projectRootPath: env.projectDir })],
    });

    // Global scope tool CRUD (create -> patch -> write_file -> remove_file -> delete)
    const skillTool = createEngineerTools().find((t) => t.name === "engineers_skill_manage");
    const toolCtx = makeToolContext(mock.paseo, {
      id: "agent_fe",
      workspaceId: "ws_e2e",
      cwd: env.projectDir,
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    });
    const gCreate = await skillTool.execute(
      {
        action: "create",
        scope: "global",
        id: "global-habit",
        text: "---\nname: global-habit\ndescription: Global workflow\n---\nStep 1\n",
      },
      toolCtx,
    );
    assert.equal(gCreate.isError, undefined);
    const gPatch = await skillTool.execute(
      {
        action: "patch",
        scope: "global",
        id: "global-habit",
        oldText: "Step 1",
        newText: "Step 1 updated",
        expectedRevision: gCreate.structuredContent.revision,
      },
      toolCtx,
    );
    assert.equal(gPatch.isError, undefined);
    const gSub = await skillTool.execute(
      {
        action: "write_file",
        scope: "global",
        id: "global-habit",
        path: "notes/extra.md",
        text: "Extra\n",
      },
      toolCtx,
    );
    assert.equal(gSub.isError, undefined);

    // Valid global skill resolves and appears in skillsPrompt while legacy _shared skill is absent
    const active = await resolveActiveSkillsForEngineer({
      engineer: eng,
      assignment: {},
      projectPath: env.projectDir,
    });
    assert.equal(active.some((s) => s.id === "global-habit" && s.scope === "global"), true);
    assert.equal(active.some((s) => s.id === "legacy-team"), false);

    const resolvedCtx = await resolveEngineerContext({
      paseo: mock.paseo,
      engineer: eng,
      assigned: [{ engineer: eng, activeInstances: [] }],
      assignment: {},
      projectPath: env.projectDir,
      projectName: "E2E",
      isAssignedEngineer: true,
    });
    assert.match(resolvedCtx.skillsPrompt, /global-habit/);
    assert.equal(resolvedCtx.skillsPrompt.includes("legacy-team"), false);

    const gRem = await skillTool.execute(
      {
        action: "remove_file",
        scope: "global",
        id: "global-habit",
        path: "notes/extra.md",
        expectedRevision: gSub.structuredContent.revision,
      },
      toolCtx,
    );
    assert.equal(gRem.isError, undefined);
    const gRead = await skillTool.execute({ action: "read", scope: "global", id: "global-habit" }, toolCtx);
    const gDel = await skillTool.execute(
      { action: "delete", scope: "global", id: "global-habit", expectedRevision: gRead.structuredContent.revision },
      toolCtx,
    );
    assert.equal(gDel.structuredContent.deleted, true);

    // UI-created global skill can be undone (removed from disk) and undone again (restored)
    const globalTarget = { scope: "global", engineerSlug: "fe" };
    const skillFile = { kind: "skill", id: "release-check", path: "SKILL.md" };
    const skillContent = "---\nname: release-check\ndescription: Check release\n---\n1. Run check.\n";
    const created = await server.invokeRpc(
      knowledgeWriteRpc,
      { target: globalTarget, file: skillFile, expectedRevision: null, text: skillContent },
      { paseo: mock.paseo },
    );
    assert.ok(created.journalId);
    assert.equal(
      (await resolveActiveSkillsForEngineer({ engineer: eng, assignment: {}, projectPath: env.projectDir }))
        .some((s) => s.id === "release-check" && s.scope === "global"),
      true,
    );

    const undone = await server.invokeRpc(
      journalUndoRpc,
      { target: globalTarget, id: created.journalId },
      { paseo: mock.paseo },
    );
    assert.ok(undone.journalId);
    assert.equal(
      (await server.invokeRpc(knowledgeReadRpc, { target: globalTarget, file: skillFile }, { paseo: mock.paseo })).text,
      null,
    );

    const redone = await server.invokeRpc(
      journalUndoRpc,
      { target: globalTarget, id: undone.journalId },
      { paseo: mock.paseo },
    );
    assert.ok(redone.journalId);
    assert.equal(
      (await server.invokeRpc(knowledgeReadRpc, { target: globalTarget, file: skillFile }, { paseo: mock.paseo })).text,
      skillContent,
    );
  } finally {
    cleanup();
    await env.cleanup();
  }
});
