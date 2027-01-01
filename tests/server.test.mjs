import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  buildDuplicateEngineer,
  ENGINEER_METADATA_KEY,
  EngineerConfigSchema,
  extractMentions,
  getDefaultProjectEngineerSlug,
  normalizeGuilds,
  ROUTING_TIMELINE_KIND,
  slugify,
} from "../shared/types.ts";
import contribute from "../index.server.ts";
import * as rpcContracts from "../shared/rpc.ts";
import { createEngineerTools } from "../server/tools.ts";
import {
  buildAdditiveInitialPrompt,
  buildEngineerRolePrompt,
  buildTeamRosterPrompt,
  formatAttributedMessage,
} from "../server/prompts.ts";
import {
  dispatchTarget,
  messageGuild,
  startOrMessageEngineer,
} from "../server/orchestrator.ts";
import {
  resolveBoundProjectPath,
  resolveBoundTarget,
  resolveBoundWorkspace,
} from "../server/project-binding.ts";
import {
  deleteEngineer,
  getEngineer,
  invalidateEngineersCache,
  listEngineers,
  readProjectTeam,
  saveEngineer,
  writeProjectTeam,
} from "../server/storage.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeAgent,
  makeEngineer,
  makeToolContext,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

test("extractMentions handles start, middle, end, punctuation, emails, and code blocks", () => {
  assert.deepEqual(extractMentions("@frontenddev please fix the header"), [
    "frontenddev",
  ]);
  assert.deepEqual(
    extractMentions("Please check this and loop in @uxteam and @frontenddev, thanks!"),
    ["uxteam", "frontenddev"],
  );
  assert.deepEqual(extractMentions("Ask (@qa-lead) about this."), ["qa-lead"]);
  assert.deepEqual(extractMentions("Contact me at alice@example.com please."), []);
  assert.deepEqual(
    extractMentions(
      "Ignore `@frontenddev` and ```ts\n// @uxteam\n``` but ping @backenddev.",
    ),
    ["backenddev"],
  );
  assert.deepEqual(
    extractMentions("@FrontendDev and @frontenddev again"),
    ["frontenddev"],
  );
});

test("slugify and normalizeGuilds behave consistently", () => {
  assert.equal(slugify("FrontendDev"), "frontenddev");
  assert.equal(slugify("UX Team / Design"), "ux-team-design");
  assert.deepEqual(normalizeGuilds([" UX ", "FrontendDev", "ux", ""]), [
    "UX",
    "FrontendDev",
  ]);
});

test("server storage CRUD, rename, collision rejection, and project team fallback", async () => {
  const env = await createTempEnv("paseo-engineers-server-crud-");

  try {
    const saved = await saveEngineer(
      makeEngineer({
        slug: "ux-designer",
        name: "UX Designer",
        guilds: ["UX", "Design"],
        goal: "Design clean user flows.",
        jobDescription: "Review layout and usability.",
        whenToCall: "When designing new screens.",
        whatNotToDo: "Do not ship untested CSS.",
      }),
    );

    assert.equal(saved.engineer.slug, "ux-designer");
    assert.equal((await listEngineers()).length, 1);
    assert.equal((await getEngineer("ux-designer"))?.name, "UX Designer");

    // Rename slug succeeds when target does not exist
    await saveEngineer(
      { ...saved.engineer, slug: "uxlead", name: "UX Lead" },
      "ux-designer",
    );
    assert.equal(await getEngineer("ux-designer"), null);
    assert.equal((await getEngineer("uxlead"))?.name, "UX Lead");

    // Rename collision rejection preserves both existing files
    await saveEngineer(
      makeEngineer({ slug: "beta", name: "Beta Engineer" }),
    );
    await assert.rejects(
      () =>
        saveEngineer(
          makeEngineer({ slug: "beta", name: "Renamed UX Lead" }),
          "uxlead",
        ),
      /already exists/,
    );
    assert.equal((await getEngineer("uxlead"))?.name, "UX Lead");
    assert.equal((await getEngineer("beta"))?.name, "Beta Engineer");

    // Project team read with worktree fallback
    const repoRoot = path.join(env.root, "repo");
    const worktreeDir = path.join(env.root, "worktree-a");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(worktreeDir, { recursive: true });

    await writeProjectTeam(repoRoot, {
      version: 1,
      engineers: {
        uxlead: { default: true },
      },
    });

    const fallbackRead = await readProjectTeam(worktreeDir, repoRoot);
    assert.equal(fallbackRead.exists, true);
    assert.equal(fallbackRead.config.engineers.uxlead?.default, true);

    // Deleting engineers removes them
    assert.deepEqual(await deleteEngineer("uxlead"), { deleted: true, slug: "uxlead" });
    assert.deepEqual(await deleteEngineer("missing"), { deleted: false, slug: "missing" });
    assert.equal((await listEngineers()).length, 1);
  } finally {
    await env.cleanup();
  }
});

test("listEngineers skips unparseable and non-slug markdown files cleanly", async () => {
  const env = await createTempEnv("paseo-engineers-server-skip-");

  try {
    await saveEngineer(makeEngineer({ slug: "alpha", name: "Alpha" }));
    await saveEngineer(makeEngineer({ slug: "gamma", name: "Gamma" }));

    // Non-slug / hidden files must be ignored silently with zero console.error calls
    await writeFile(path.join(env.engineersDir, "README.md"), "# Team docs\n", "utf8");
    await writeFile(path.join(env.engineersDir, "Notes File.md"), "# Notes\n", "utf8");
    await writeFile(path.join(env.engineersDir, ".hidden.md"), "ignored\n", "utf8");

    invalidateEngineersCache(env.engineersDir);
    const nonSlugCheck = await captureConsoleErrors(() => listEngineers());
    assert.deepEqual(
      nonSlugCheck.result.map((e) => e.slug),
      ["alpha", "gamma"],
    );
    assert.equal(nonSlugCheck.errors.length, 0);

    // Unparseable slug-named files are skipped while logging errors
    await writeFile(path.join(env.engineersDir, "broken.md"), "not valid :::\n", "utf8");
    await writeFile(
      path.join(env.engineersDir, "unterminated.md"),
      "---\nslug: unterminated\n",
      "utf8",
    );

    invalidateEngineersCache(env.engineersDir);
    const brokenCheck = await captureConsoleErrors(() => listEngineers());
    assert.deepEqual(
      brokenCheck.result.map((e) => e.slug),
      ["alpha", "gamma"],
    );
    assert.equal(brokenCheck.errors.length, 2);

    // Warm cache returns null for skipped broken file
    assert.equal(await getEngineer("broken"), null);

    // Cold cache throws when explicitly loading unparseable file
    invalidateEngineersCache(env.engineersDir);
    await assert.rejects(() => getEngineer("broken"), /opening YAML/);
  } finally {
    await env.cleanup();
  }
});

test("storage cache serves cloned snapshots and invalidates on write, delete, and explicit clear", async () => {
  const env = await createTempEnv("paseo-engineers-server-cache-");

  try {
    await saveEngineer(
      makeEngineer({
        slug: "alpha",
        name: "Alpha",
        guilds: ["Core"],
        providerOptions: { retries: 1 },
      }),
    );

    // Warm cache
    const first = await listEngineers();
    assert.equal(first.length, 1);

    // Mutating returned object does not corrupt cached entry
    first[0].guilds.push("Mutated");
    first[0].providerOptions.retries = 99;
    const second = await listEngineers();
    assert.deepEqual(second[0].guilds, ["Core"]);
    assert.equal(second[0].providerOptions.retries, 1);

    // External disk write is not seen while cache is warm
    const externalMd = [
      "---",
      "slug: external",
      "name: External",
      "guilds: []",
      "modelConfigMode: custom",
      'agentProfileId: ""',
      "provider: codex",
      "model: gpt-5.4",
      'modeId: ""',
      'thinkingOptionId: ""',
      "providerOptions: {}",
      "---",
      "",
    ].join("\n");
    await writeFile(path.join(env.engineersDir, "external.md"), externalMd, "utf8");
    assert.deepEqual(
      (await listEngineers()).map((e) => e.slug),
      ["alpha"],
    );

    // saveEngineer invalidates cache
    await saveEngineer(makeEngineer({ slug: "beta", name: "Beta" }));
    assert.deepEqual(
      (await listEngineers()).map((e) => e.slug),
      ["alpha", "beta", "external"],
    );

    // deleteEngineer invalidates cache
    await deleteEngineer("external");
    assert.deepEqual(
      (await listEngineers()).map((e) => e.slug),
      ["alpha", "beta"],
    );

    // Direct overwrite + explicit invalidateEngineersCache reloads disk
    await writeFile(path.join(env.engineersDir, "direct.md"), externalMd.replace("external", "direct"), "utf8");
    assert.equal((await listEngineers()).length, 2);
    invalidateEngineersCache(env.engineersDir);
    assert.deepEqual(
      (await listEngineers()).map((e) => e.slug),
      ["alpha", "beta", "direct"],
    );
  } finally {
    await env.cleanup();
  }
});

test("malformed .paseo/engineers.json returns parseError, blocks silent overwrite, and allows force recovery", async () => {
  const env = await createTempEnv("paseo-engineers-malformed-team-");

  try {
    const dotPaseo = path.join(env.projectDir, ".paseo");
    const teamPath = path.join(dotPaseo, "engineers.json");
    await mkdir(dotPaseo, { recursive: true });

    // Case 1: invalid JSON syntax
    const brokenJson = "{ broken";
    await writeFile(teamPath, brokenJson, "utf8");

    const readBroken = await captureConsoleErrors(() => readProjectTeam(env.projectDir));
    assert.equal(readBroken.result.exists, true);
    assert.deepEqual(readBroken.result.config, { version: 1, engineers: {} });
    assert.match(readBroken.result.parseError ?? "", /Invalid JSON/);
    assert.equal(readBroken.errors.length, 1);

    // Without force, writeProjectTeam refuses to overwrite and preserves original bytes
    await assert.rejects(
      () =>
        writeProjectTeam(env.projectDir, {
          version: 1,
          engineers: { alpha: {} },
        }),
      /Refusing to overwrite malformed or unreadable project team file/,
    );
    assert.equal(await readFile(teamPath, "utf8"), brokenJson);

    // Case 2: schema-invalid version
    const wrongVersion = '{"version":2,"engineers":{}}';
    await writeFile(teamPath, wrongVersion, "utf8");
    const readWrongVersion = await captureConsoleErrors(() => readProjectTeam(env.projectDir));
    assert.equal(readWrongVersion.result.exists, true);
    assert.match(readWrongVersion.result.parseError ?? "", /Unsupported project team config version/);

    // Worktree fallback surfaces parseError from fallback root
    const worktreeDir = path.join(env.root, "worktree");
    await mkdir(worktreeDir, { recursive: true });
    const fallbackBroken = await captureConsoleErrors(() =>
      readProjectTeam(worktreeDir, env.projectDir),
    );
    assert.equal(fallbackBroken.result.exists, true);
    assert.equal(fallbackBroken.result.configPath, teamPath);
    assert.match(fallbackBroken.result.parseError ?? "", /Unsupported project team config version/);

    // Explicit force: true recovers the file
    const recovered = await writeProjectTeam(
      env.projectDir,
      {
        version: 1,
        engineers: { alpha: { default: true } },
      },
      { force: true },
    );
    assert.equal(recovered.config.engineers.alpha?.default, true);
    const readRecovered = await readProjectTeam(env.projectDir);
    assert.equal(readRecovered.parseError, undefined);
    assert.equal(readRecovered.config.engineers.alpha?.default, true);
  } finally {
    await env.cleanup();
  }
});

test("project-binding enforces exact canonical paths, pagination, and symlink rejection", async () => {
  const env = await createTempEnv("paseo-engineers-binding-");

  try {
    const projectRoot = path.join(env.root, "proj-main");
    const projectSub = path.join(projectRoot, "src");
    const projectSymlink = path.join(env.root, "proj-link");
    const wsDirPage2 = path.join(env.root, "ws-page-2");
    const wsDirSub = path.join(wsDirPage2, "nested");
    const unregisteredDir = path.join(env.root, "unregistered");
    const otherProjectRoot = path.join(env.root, "proj-other");
    const badRootSymlinkProj = path.join(env.root, "proj-symlink-paseo-root");
    const badWsDir = path.join(env.root, "ws-under-bad-root");
    const externalDir = path.join(env.root, "external-target");
    const externalFile = path.join(externalDir, "secret.json");

    await Promise.all([
      mkdir(projectSub, { recursive: true }),
      mkdir(wsDirSub, { recursive: true }),
      mkdir(unregisteredDir, { recursive: true }),
      mkdir(otherProjectRoot, { recursive: true }),
      mkdir(badRootSymlinkProj, { recursive: true }),
      mkdir(badWsDir, { recursive: true }),
      mkdir(externalDir, { recursive: true }),
    ]);
    await writeFile(externalFile, "{}", "utf8");
    await symlink(projectRoot, projectSymlink);
    await symlink(externalDir, path.join(badRootSymlinkProj, ".paseo"));

    const projects = [
      {
        projectId: "prj_main",
        projectDisplayName: "Main Project",
        projectRootPath: projectRoot,
      },
      {
        projectId: "prj_other",
        projectDisplayName: "Other Project",
        projectRootPath: otherProjectRoot,
      },
      {
        projectId: "prj_bad_root",
        projectDisplayName: "Bad Root Project",
        projectRootPath: badRootSymlinkProj,
      },
    ];

    const wsPage1 = makeWorkspace({
      id: "ws_other",
      projectId: "prj_other",
      projectDisplayName: "Other Project",
      projectRootPath: otherProjectRoot,
      workspaceDirectory: otherProjectRoot,
      title: "Other WS",
    });
    const wsPage2 = makeWorkspace({
      id: "ws_main_wt",
      projectId: "prj_main",
      projectDisplayName: "Main Project",
      projectRootPath: projectRoot,
      workspaceDirectory: wsDirPage2,
      title: "Main WT",
    });
    const wsBadRoot = makeWorkspace({
      id: "ws_bad_root",
      projectId: "prj_bad_root",
      projectDisplayName: "Bad Root Project",
      projectRootPath: badRootSymlinkProj,
      workspaceDirectory: badWsDir,
      title: "Bad Root WT",
    });
    const wsUnboundProject = makeWorkspace({
      id: "ws_orphan",
      projectId: "prj_missing",
      projectDisplayName: "Orphan",
      projectRootPath: unregisteredDir,
      workspaceDirectory: unregisteredDir,
      title: "Orphan WS",
    });

    const { paseo } = createMockPaseo({
      projects,
      workspaces: [wsPage1, wsPage2, wsBadRoot, wsUnboundProject],
      workspacePages: [
        { entries: [wsPage1], pageInfo: { hasMore: true, nextCursor: "1" } },
        {
          entries: [wsPage2, wsBadRoot, wsUnboundProject],
          pageInfo: { hasMore: false, nextCursor: null },
        },
      ],
    });

    // Exact projectRootPath and symlink to projectRootPath succeed
    const boundRoot = await resolveBoundProjectPath(paseo, projectRoot);
    assert.equal(boundRoot.projectId, "prj_main");
    assert.equal(boundRoot.projectPath, projectRoot);
    const boundSymlink = await resolveBoundProjectPath(paseo, projectSymlink);
    assert.equal(boundSymlink.projectPath, projectRoot);

    // Exact workspaceDirectory on page 2 succeeds
    const boundWsDir = await resolveBoundProjectPath(paseo, wsDirPage2);
    assert.equal(boundWsDir.projectId, "prj_main");
    assert.equal(boundWsDir.workspaceId, "ws_main_wt");

    // Reject empty, missing, unregistered, orphan projectId, and descendant paths
    await assert.rejects(() => resolveBoundProjectPath(paseo, "   "), /required/);
    await assert.rejects(() => resolveBoundProjectPath(paseo, path.join(env.root, "nope")), /does not exist/);
    await assert.rejects(() => resolveBoundProjectPath(paseo, unregisteredDir), /not a registered Paseo project/);
    await assert.rejects(() => resolveBoundProjectPath(paseo, projectSub), /not a registered Paseo project/);
    await assert.rejects(() => resolveBoundProjectPath(paseo, wsDirSub), /not a registered Paseo project/);

    // Reject workspace whose linked projectRootPath has symlinked .paseo
    await assert.rejects(
      () => resolveBoundProjectPath(paseo, badWsDir),
      /symlinked "\.paseo" directory/,
    );

    // Reject non-directory .paseo
    const fileDotPaseoProj = path.join(env.root, "proj-file-paseo");
    await mkdir(fileDotPaseoProj, { recursive: true });
    await writeFile(path.join(fileDotPaseoProj, ".paseo"), "not a dir", "utf8");
    const { paseo: paseoFileDot } = createMockPaseo({
      projects: [{ projectId: "prj_f", projectDisplayName: "F", projectRootPath: fileDotPaseoProj }],
    });
    await assert.rejects(
      () => resolveBoundProjectPath(paseoFileDot, fileDotPaseoProj),
      /not a directory/,
    );

    // Reject symlinked .paseo/engineers.json and non-file .paseo/engineers.json
    const symFileProj = path.join(env.root, "proj-sym-file");
    await mkdir(path.join(symFileProj, ".paseo"), { recursive: true });
    await symlink(externalFile, path.join(symFileProj, ".paseo", "engineers.json"));
    const { paseo: paseoSymFile } = createMockPaseo({
      projects: [{ projectId: "prj_sf", projectDisplayName: "SF", projectRootPath: symFileProj }],
    });
    await assert.rejects(
      () => resolveBoundProjectPath(paseoSymFile, symFileProj),
      /symlinked "\.paseo\/engineers\.json" file/,
    );

    const dirFileProj = path.join(env.root, "proj-dir-file");
    await mkdir(path.join(dirFileProj, ".paseo", "engineers.json"), { recursive: true });
    const { paseo: paseoDirFile } = createMockPaseo({
      projects: [{ projectId: "prj_df", projectDisplayName: "DF", projectRootPath: dirFileProj }],
    });
    await assert.rejects(
      () => resolveBoundProjectPath(paseoDirFile, dirFileProj),
      /not a regular file/,
    );

    // resolveBoundWorkspace: refresh fallback to paginated list + projectRootPath fallback + errors
    const wsByRootOnly = makeWorkspace({
      id: "ws_root_only",
      projectId: null,
      projectDisplayName: "Main Project",
      projectRootPath: projectRoot,
      workspaceDirectory: projectRoot,
      title: "Root Only",
    });
    const { paseo: paseoFallback } = createMockPaseo({
      projects,
      workspacePages: [
        { entries: [wsPage1], pageInfo: { hasMore: true, nextCursor: "1" } },
        { entries: [wsByRootOnly], pageInfo: { hasMore: false, nextCursor: null } },
      ],
      onWorkspaceRefresh: async () => {
        throw new Error("refresh unavailable");
      },
    });
    const resolvedFallback = await resolveBoundWorkspace(paseoFallback, "ws_root_only");
    assert.equal(resolvedFallback.projectId, "prj_main");
    assert.equal(resolvedFallback.projectPath, projectRoot);

    await assert.rejects(() => resolveBoundWorkspace(paseo, ""), /required/);
    await assert.rejects(() => resolveBoundWorkspace(paseo, "ws_unknown"), /not registered/);
    await assert.rejects(() => resolveBoundWorkspace(paseo, "ws_orphan"), /not bound to a registered Paseo project/);
    await assert.rejects(() => resolveBoundWorkspace(paseo, "ws_bad_root"), /symlinked "\.paseo" directory/);

    const stale = { ...wsByRootOnly, projectId: "prj_missing" };
    await assert.rejects(() => resolveBoundWorkspace(paseo, stale.id, stale), /not bound/);
    const conflicting = { ...wsByRootOnly, projectId: "prj_other" };
    await assert.rejects(() => resolveBoundWorkspace(paseo, conflicting.id, conflicting), /conflicting project root/);
    const mismatch = createMockPaseo({ projects, onWorkspaceRefresh: () => wsPage1 });
    await assert.rejects(() => resolveBoundWorkspace(mismatch.paseo, "wrong"), /not registered/);

    // resolveBoundTarget combinations
    await assert.rejects(() => resolveBoundTarget(paseo, {}), /Either workspaceId or projectPath/);
    assert.equal((await resolveBoundTarget(paseo, { projectPath: projectRoot })).projectId, "prj_main");
    assert.equal((await resolveBoundTarget(paseo, { workspaceId: "ws_main_wt" })).projectId, "prj_main");
    assert.equal(
      (await resolveBoundTarget(paseo, { workspaceId: "ws_main_wt", projectPath: projectRoot })).workspaceId,
      "ws_main_wt",
    );
    await assert.rejects(
      () => resolveBoundTarget(paseo, { workspaceId: "ws_main_wt", projectPath: otherProjectRoot }),
      /does not belong to project/,
    );
  } finally {
    await env.cleanup();
  }
});

test("prompt builders preserve additive engineer context and user messages", () => {
  const eng = makeEngineer({
    guilds: ["UX", "FrontendDev"],
    goal: "Own UI quality.",
    jobDescription: "Build React Native screens.",
    whenToCall: "UI tasks.",
    whatNotToDo: "Skip typechecks.",
    model: "",
  });

  const role = buildEngineerRolePrompt(eng);
  assert.match(role, /FrontendDev/);
  assert.match(role, /Own UI quality\./);
  assert.match(role, /Skip typechecks\./);

  const roster = buildTeamRosterPrompt(
    [
      {
        engineer: eng,
        activeInstances: [],
      },
    ],
    null,
  );
  assert.match(roster, /@frontenddev/);
  assert.match(roster, /engineers_call/);

  const attributed = formatAttributedMessage({
    message: "Please review spacing.",
    fromLabel: "User (from Main)",
    fromAgentId: "agent_1",
  });
  assert.match(attributed, /Please review spacing\./);
  assert.match(attributed, /User \(from Main\)/);

  const additive = buildAdditiveInitialPrompt({
    rolePrompt: role,
    rosterPrompt: roster,
    message: "Fix the modal padding.",
  });
  assert.match(additive, /\[Engineering Team Context\]/);
  assert.match(additive, /Fix the modal padding\./);
});

test("all RPC and subscription contracts have valid lowercase Paseo names", () => {
  const valid = /^[a-z][a-z0-9._-]*$/;
  const contracts = Object.values(rpcContracts);
  assert.ok(contracts.length >= 9);
  for (const contract of contracts) {
    assert.match(contract.name, valid);
  }
});

test("timeline renderer kind and agent tool names satisfy Paseo identifier rules", () => {
  assert.match(ROUTING_TIMELINE_KIND, /^[a-z][a-z0-9-]*$/);

  const tools = createEngineerTools();
  assert.ok(tools.length >= 5);
  for (const tool of tools) {
    assert.match(tool.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(tool.name.length <= 64);
  }
});

test("buildDuplicateEngineer creates unique non-colliding copies without mutating source", () => {
  const source = makeEngineer({
    guilds: ["UX", "FrontendDev"],
    successCriteria: "Zero layout shifts across viewports.",
    modeId: "full-access",
    thinkingOptionId: "high",
    providerOptions: { fast_mode: true },
  });

  const first = buildDuplicateEngineer(source, ["frontenddev"]);
  assert.equal(first.slug, "frontenddev-copy");
  assert.equal(first.name, "FrontendDev Copy");
  assert.deepEqual(first.guilds, ["UX", "FrontendDev"]);
  assert.equal(first.successCriteria, "Zero layout shifts across viewports.");
  assert.deepEqual(first.providerOptions, { fast_mode: true });

  first.guilds.push("QA");
  first.providerOptions.fast_mode = false;
  assert.deepEqual(source.guilds, ["UX", "FrontendDev"]);
  assert.equal(source.providerOptions.fast_mode, true);

  const second = buildDuplicateEngineer(source, ["frontenddev", "frontenddev-copy"]);
  assert.equal(second.slug, "frontenddev-copy-2");
  assert.equal(second.name, "FrontendDev Copy 2");

  const fromCopy = buildDuplicateEngineer(
    { ...source, slug: "frontenddev-copy", name: "FrontendDev Copy" },
    ["frontenddev", "frontenddev-copy", "frontenddev-copy-2"],
  );
  assert.equal(fromCopy.slug, "frontenddev-copy-3");
  assert.equal(fromCopy.name, "FrontendDev Copy 3");
});

test("prompts and orchestrator enforce project-assigned-only Engineers", async () => {
  const env = await createTempEnv("paseo-engineers-scope-test-");

  try {
    await saveEngineer(makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["Frontend"] }));
    await saveEngineer(makeEngineer({ slug: "backenddev", name: "BackendDev", guilds: ["Backend"] }));

    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: {
        frontenddev: {},
      },
    });

    const assignedEng = await getEngineer("frontenddev");
    assert.ok(assignedEng);
    assert.match(
      buildEngineerRolePrompt(assignedEng),
      /Only collaborate with Engineers who are assigned to the current project/,
    );

    const soloRoster = buildTeamRosterPrompt(
      [{ engineer: assignedEng, activeInstances: [] }],
      "frontenddev",
      "demo-project",
    );
    assert.match(soloRoster, /Strict project scope/);
    assert.match(soloRoster, /You are the only Engineer assigned to project "demo-project"/);

    const { paseo } = createMockPaseo({
      workspaces: [makeWorkspace({ id: "ws_demo", projectRootPath: env.projectDir })],
      projects: [
        {
          projectId: "prj_demo",
          projectDisplayName: "demo-project",
          projectRootPath: env.projectDir,
        },
      ],
      onAgentCreate: async () => {
        throw new Error("Should not create unassigned engineer");
      },
    });

    await assert.rejects(
      () =>
        startOrMessageEngineer(paseo, {
          workspaceId: "ws_demo",
          engineerSlug: "backenddev",
          message: "Help with DB",
          source: "tool",
        }),
      /not assigned to project "demo-project".*@frontenddev/,
    );

    await assert.rejects(
      () =>
        dispatchTarget(paseo, {
          workspaceId: "ws_demo",
          target: "@backenddev",
          message: "Help with DB",
          source: "slash",
        }),
      /not assigned to project "demo-project".*@frontenddev/,
    );
  } finally {
    await env.cleanup();
  }
});

test("messaging active Engineers and guilds defaults to steer and honors activeTurnBehavior override", async () => {
  const env = await createTempEnv("paseo-engineers-steer-test-");

  try {
    await saveEngineer(makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] }));
    await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: { frontenddev: {} },
    });

    const { paseo, calls } = createMockPaseo({
      workspaces: [
        makeWorkspace({
          id: "ws_steer",
          projectId: "prj_steer",
          projectDisplayName: "steer-project",
          projectRootPath: env.projectDir,
          title: "steer-ws",
        }),
      ],
      projects: [
        {
          projectId: "prj_steer",
          projectDisplayName: "steer-project",
          projectRootPath: env.projectDir,
        },
      ],
      agents: [
        makeAgent({
          id: "agent_fe_1",
          workspaceId: "ws_steer",
          title: "FrontendDev",
          status: "running",
          engineerSlug: "frontenddev",
          engineerName: "FrontendDev",
          engineerGuilds: ["UX"],
        }),
      ],
    });

    await startOrMessageEngineer(paseo, {
      workspaceId: "ws_steer",
      engineerSlug: "frontenddev",
      message: "Quick check",
      fromAgentId: "agent_caller",
      fromLabel: "Caller",
      source: "tool",
    });
    assert.equal(calls.agentsSend[0].options.activeTurnBehavior, "steer");

    await messageGuild(paseo, {
      workspaceId: "ws_steer",
      guild: "ux",
      message: "Spacing update",
      fromAgentId: "agent_caller",
      fromLabel: "Caller",
      source: "tool",
    });
    assert.equal(calls.agentsSend[1].options.activeTurnBehavior, "steer");

    await startOrMessageEngineer(paseo, {
      workspaceId: "ws_steer",
      engineerSlug: "frontenddev",
      message: "Low priority follow-up",
      fromAgentId: "agent_caller",
      fromLabel: "Caller",
      source: "tool",
      activeTurnBehavior: "queue",
    });
    assert.equal(calls.agentsSend[2].options.activeTurnBehavior, "queue");
  } finally {
    await env.cleanup();
  }
});

test("project default engineer flag normalizes to at most one default and persists cleanly", async () => {
  const env = await createTempEnv("paseo-engineers-default-test-");

  try {
    const written = await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: {
        alpha: { default: true },
        beta: { default: true },
      },
    });
    assert.equal(getDefaultProjectEngineerSlug(written.config), "alpha");
    assert.equal(written.config.engineers.alpha?.default, true);
    assert.equal(written.config.engineers.beta?.default, undefined);

    const readBack = await readProjectTeam(env.projectDir);
    assert.equal(getDefaultProjectEngineerSlug(readBack.config), "alpha");

    const cleared = await writeProjectTeam(env.projectDir, {
      version: 1,
      engineers: {
        alpha: {},
        beta: { default: true },
      },
    });
    assert.equal(getDefaultProjectEngineerSlug(cleared.config), "beta");
  } finally {
    await env.cleanup();
  }
});

test("buildTeamRosterPrompt is deterministic across activeInstances changes and omits volatile workspace status", () => {
  const fe = makeEngineer({
    slug: "fe",
    name: "Frontend",
    guilds: ["UX"],
    goal: "Own UI.",
    whenToCall: "UI changes.",
  });
  const qa = makeEngineer({
    slug: "qa",
    name: "QA",
    guilds: ["UX", "QA"],
    goal: "Guard quality.",
    whenToCall: "After edits.",
  });

  const emptyEntries = [
    { engineer: fe, activeInstances: [] },
    { engineer: qa, activeInstances: [] },
  ];
  const populatedEntries = [
    {
      engineer: fe,
      activeInstances: [
        {
          agentId: "agent_fe_run",
          workspaceId: "ws_1",
          workspaceName: "Demo",
          title: "Frontend",
          status: "running",
          provider: "codex",
          model: "gpt-5.4",
        },
        {
          agentId: "agent_fe_idle",
          workspaceId: "ws_1",
          workspaceName: "Demo",
          title: "Frontend",
          status: "idle",
          provider: "codex",
          model: "gpt-5.4",
        },
      ],
    },
    {
      engineer: qa,
      activeInstances: [
        {
          agentId: "agent_qa_closed",
          workspaceId: "ws_1",
          workspaceName: "Demo",
          title: "QA",
          status: "closed",
          provider: "codex",
          model: "gpt-5.4",
        },
      ],
    },
  ];

  const promptEmpty = buildTeamRosterPrompt(emptyEntries, "fe", "Demo");
  const promptPopulated = buildTeamRosterPrompt(populatedEntries, "fe", "Demo");
  assert.equal(promptEmpty, promptPopulated);

  for (const forbidden of [
    "Workspace status:",
    "active in this workspace",
    "agent_fe_run",
    "agent_fe_idle",
    "agent_qa_closed",
    "[running]",
    "[idle]",
    "[closed]",
    "inactive",
  ]) {
    assert.equal(promptPopulated.includes(forbidden), false, `Unexpected volatile text: ${forbidden}`);
  }
  assert.match(promptPopulated, /engineers_list/);

  assert.equal(buildTeamRosterPrompt([], null, "Demo"), "");
  assert.match(
    buildTeamRosterPrompt([], "fe", "Demo"),
    /No Engineers are assigned to project "Demo"/,
  );
});

test("buildEngineerRolePrompt includes Success Criteria right after Job Description while buildTeamRosterPrompt omits it", () => {
  const sentinel = "All critical user journeys pass automated checks.";
  const eng = makeEngineer({
    slug: "qa",
    name: "QA Architect",
    guilds: ["QA"],
    goal: "Protect reliability.",
    jobDescription: "Design meaningful tests.",
    successCriteria: sentinel,
    whenToCall: "After code changes.",
    whatNotToDo: "Avoid slop tests.",
  });

  const role = buildEngineerRolePrompt(eng);
  assert.match(role, new RegExp(`### Success Criteria\\n\\n${sentinel}`));
  const jobIdx = role.indexOf("### Job Description");
  const scIdx = role.indexOf("### Success Criteria");
  const callIdx = role.indexOf("### When to Call");
  assert.ok(jobIdx !== -1 && jobIdx < scIdx && scIdx < callIdx);

  // Without jobDescription, Success Criteria still renders before When to Call.
  const noJobRole = buildEngineerRolePrompt({ ...eng, jobDescription: "" });
  assert.ok(noJobRole.includes("### Success Criteria"));
  assert.equal(noJobRole.includes("### Job Description"), false);
  assert.ok(noJobRole.indexOf("### Success Criteria") < noJobRole.indexOf("### When to Call"));

  // Empty and whitespace-only successCriteria omit the section.
  assert.doesNotMatch(buildEngineerRolePrompt({ ...eng, successCriteria: "" }), /Success Criteria/);
  assert.doesNotMatch(
    buildEngineerRolePrompt({ ...eng, successCriteria: "   \n  " }),
    /Success Criteria/,
  );

  // Roster prompt omits successCriteria to keep routing summaries concise.
  const roster = buildTeamRosterPrompt(
    [{ engineer: eng, activeInstances: [] }],
    "fe",
    "Demo",
  );
  assert.equal(roster.includes("Success Criteria"), false);
  assert.equal(roster.includes(sentinel), false);

  // EngineerConfigSchema defaults missing successCriteria to "".
  const parsed = EngineerConfigSchema.parse({
    slug: "legacy",
    name: "Legacy",
  });
  assert.equal(parsed.successCriteria, "");
});

test("saveEngineer, getEngineer, and buildEngineerRolePrompt preserve full fields containing ## subheadings", async () => {
  const env = await createTempEnv("paseo-engineers-h2-fields-");
  try {
    const input = makeEngineer({
      slug: "markdown-heavy",
      name: "Markdown Heavy",
      guilds: ["Core"],
      goal: "Preserve headings.\n\n## Goal Details\nKeep goal complete.",
      jobDescription: [
        "Lead architecture.",
        "",
        "## Core Principles",
        "- Keep all sections intact.",
        "",
        "## Goal",
        "Even reserved heading names stay inside Job Description.",
      ].join("\n"),
      successCriteria: "## Exit Checks\n- Every line renders in the prompt.",
      whenToCall: "## Trigger Matrix\nWhen editing markdown definitions.",
      whatNotToDo: "## Forbidden Shortcuts\nNever truncate after ##.",
    });

    await saveEngineer(input);
    invalidateEngineersCache();
    const reloaded = await getEngineer("markdown-heavy");
    assert.deepEqual(reloaded, input);

    const rolePrompt = buildEngineerRolePrompt(reloaded);
    assert.ok(rolePrompt.includes(`### Goal\n\n${input.goal}`));
    assert.ok(rolePrompt.includes(`### Job Description\n\n${input.jobDescription}`));
    assert.ok(rolePrompt.includes(`### Success Criteria\n\n${input.successCriteria}`));
    assert.ok(rolePrompt.includes(`### When to Call\n\n${input.whenToCall}`));
    assert.ok(rolePrompt.includes(`### What Not to Do\n\n${input.whatNotToDo}`));
  } finally {
    await env.cleanup();
  }
});

test("buildTeamRosterPrompt and formatAttributedMessage include steering and anti-queue collaboration guidance", () => {
  const antiQueuePattern = /(?:never|not|avoid|don't|do not|instead of|rather than)[^.\n]*\bqueu(?:e|ed|ing|eing)\b/i;
  const fe = makeEngineer({ slug: "fe", name: "Frontend", guilds: ["UX"] });
  const qa = makeEngineer({ slug: "qa", name: "QA", guilds: ["QA"] });
  const entries = [
    { engineer: fe, activeInstances: [] },
    { engineer: qa, activeInstances: [] },
  ];

  for (const selfSlug of ["fe", null]) {
    const roster = buildTeamRosterPrompt(entries, selfSlug, "Demo");
    const sectionIdx = roster.indexOf("### Collaborating with Project Engineers");
    assert.notEqual(sectionIdx, -1, `Expected collaboration section for selfSlug=${selfSlug}`);
    const collab = roster.slice(sectionIdx);

    assert.match(collab, /engineers_(?:call|message|\*)/);
    assert.match(collab, /\bsteer(?:ing)?\b/i);
    assert.match(collab, antiQueuePattern);
    assert.match(collab, /send_agent_prompt/);
    assert.match(collab, /\binterrupt\b/i);
  }

  const attributed = formatAttributedMessage({
    message: "Please review spacing.",
    fromLabel: "Frontend (@fe)",
    fromAgentId: "agent_1",
  });
  const bodyIdx = attributed.indexOf("Please review spacing.");
  assert.notEqual(bodyIdx, -1);
  const replyHint = attributed.slice(bodyIdx + "Please review spacing.".length);

  assert.match(replyHint, /engineers_message/);
  assert.match(replyHint, /agentId: "agent_1"/);
  assert.match(replyHint, /\bsteer(?:ing)?\b/i);
  assert.match(replyHint, antiQueuePattern);

  const withoutSender = formatAttributedMessage({
    message: "Please review spacing.",
    fromLabel: "Frontend (@fe)",
    fromAgentId: null,
  });
  assert.doesNotMatch(withoutSender, /engineers_message/);
});

test("legacy .paseo/engineers.json with saved instructions is silently ignored across read/context RPCs and dropped on next save without force", async () => {
  const env = await createTempEnv("paseo-engineers-legacy-instr-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const fe = makeEngineer({ slug: "fe", name: "Frontend", guilds: ["UX"] });
    await saveEngineer(fe);

    const legacyText = "LEGACY_PROJECT_INSTRUCTIONS_SHOULD_NOT_APPEAR";
    const configPath = path.join(env.projectDir, ".paseo", "engineers.json");
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify(
        {
          version: 1,
          engineers: {
            fe: {
              instructions: legacyText,
              default: true,
              projectMemoryEnabled: false,
              projectSkillsEnabled: true,
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const ws = makeWorkspace({
      id: "ws_leg",
      projectId: "prj_leg",
      projectDisplayName: "LegacyProj",
      projectRootPath: env.projectDir,
    });
    const mock = createMockPaseo({
      projects: [{ projectId: "prj_leg", projectDisplayName: "LegacyProj", projectRootPath: env.projectDir }],
      workspaces: [ws],
    });

    // 1. Storage read and getProjectTeamRpc succeed without parseError and strip instructions
    const directRead = await readProjectTeam(env.projectDir);
    assert.equal(directRead.parseError, undefined);
    assert.equal(directRead.exists, true);
    assert.deepEqual(directRead.config.engineers.fe, {
      default: true,
      projectMemoryEnabled: false,
      projectSkillsEnabled: true,
    });
    assert.equal("instructions" in directRead.config.engineers.fe, false);

    const rpcRead = await server.invokeRpc(
      rpcContracts.getProjectTeamRpc,
      { projectPath: env.projectDir },
      { paseo: mock.paseo },
    );
    assert.equal(rpcRead.parseError, undefined);
    assert.equal("instructions" in rpcRead.config.engineers.fe, false);

    // 2. Context injection (open.before, previewRoleContextRpc, engineers_get_context) ignores legacy instructions
    const openRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a_leg",
          workspaceId: "ws_leg",
          provider: "codex",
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
    const appendedText = (openRes?.appendSystemPrompt ?? []).join("\n");
    assert.match(appendedText, /Engineer Role: Frontend \(@fe\)/);
    assert.equal(appendedText.includes(legacyText), false);

    const preview = await server.invokeRpc(
      rpcContracts.previewRoleContextRpc,
      { engineerSlug: "fe", projectPath: env.projectDir, provider: "acp" },
      { paseo: mock.paseo },
    );
    assert.equal(preview.assigned, true);
    assert.equal(preview.needsInlineContext, true);
    assert.match(preview.contextBlock, /Engineer Role: Frontend \(@fe\)/);
    assert.equal(preview.contextBlock.includes(legacyText), false);

    const getCtxTool = createEngineerTools().find((t) => t.name === "engineers_get_context");
    const ctxRes = await getCtxTool.execute(
      {},
      makeToolContext(mock.paseo, {
        id: "a_leg",
        workspaceId: "ws_leg",
        cwd: env.projectDir,
        metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
      }),
    );
    assert.match(ctxRes.text, /Engineer: Frontend \(@fe\)/);
    assert.equal(ctxRes.text.includes(legacyText), false);
    assert.equal(JSON.stringify(ctxRes.structuredContent).includes(legacyText), false);

    // 3. saveProjectTeamRpc (without force) succeeds and drops instructions from disk even if a stale caller payload still carries them
    const stalePayload = {
      version: 1,
      engineers: {
        fe: {
          ...rpcRead.config.engineers.fe,
          instructions: legacyText,
        },
      },
    };
    const saved = await server.invokeRpc(
      rpcContracts.saveProjectTeamRpc,
      { projectPath: env.projectDir, config: stalePayload },
      { paseo: mock.paseo },
    );
    assert.deepEqual(saved.config.engineers.fe, {
      default: true,
      projectMemoryEnabled: false,
      projectSkillsEnabled: true,
    });
    const rawOnDisk = await readFile(configPath, "utf8");
    assert.equal(rawOnDisk.includes("instructions"), false);
    assert.equal(rawOnDisk.includes(legacyText), false);
    assert.deepEqual(JSON.parse(rawOnDisk).engineers.fe, {
      default: true,
      projectMemoryEnabled: false,
      projectSkillsEnabled: true,
    });
  } finally {
    cleanup();
    await env.cleanup();
  }
});
