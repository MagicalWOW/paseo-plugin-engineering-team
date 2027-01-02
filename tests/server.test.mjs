import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  ROUTING_TIMELINE_KIND,
  WORKER_METADATA_KEY,
  WorkerConfigSchema,
  buildDuplicateWorker,
  extractMentions,
  getDefaultProjectWorkerSlug,
  normalizeTeams,
  slugify,
} from "../shared/types.ts";
import contribute from "../index.server.ts";
import * as rpcContracts from "../shared/rpc.ts";
import { createFactoryTools } from "../server/tools.ts";
import {
  buildAdditiveInitialPrompt,
  buildWorkerRolePrompt,
  buildWorkforceRosterPrompt,
  formatAttributedMessage,
} from "../server/prompts.ts";
import {
  dispatchTarget,
  messageTeam,
  startOrMessageWorker,
} from "../server/orchestrator.ts";
import {
  resolveBoundProjectPath,
  resolveBoundTarget,
  resolveBoundWorkspace,
} from "../server/project-binding.ts";
import {
  deleteWorker,
  getWorker,
  invalidateWorkersCache,
  listWorkers,
  readProjectWorkforce,
  saveWorker,
  writeProjectWorkforce,
} from "../server/storage.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeAgent,
  makeToolContext,
  makeWorker,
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

test("slugify and normalizeTeams behave consistently", () => {
  assert.equal(slugify("FrontendDev"), "frontenddev");
  assert.equal(slugify("UX Team / Design"), "ux-team-design");
  assert.deepEqual(normalizeTeams([" UX ", "FrontendDev", "ux", ""]), [
    "UX",
    "FrontendDev",
  ]);
});

test("server storage CRUD, rename, collision rejection, and project workforce fallback", async () => {
  const env = await createTempEnv("paseo-factory-server-crud-");

  try {
    const saved = await saveWorker(
      makeWorker({
        slug: "ux-designer",
        name: "UX Designer",
        teams: ["UX", "Design"],
        goal: "Design clean user flows.",
        jobDescription: "Review layout and usability.",
        whenToCall: "When designing new screens.",
        whatNotToDo: "Do not ship untested CSS.",
      }),
    );

    assert.equal(saved.worker.slug, "ux-designer");
    assert.equal((await listWorkers()).length, 1);
    assert.equal((await getWorker("ux-designer"))?.name, "UX Designer");

    // Rename slug succeeds when target does not exist
    await saveWorker(
      { ...saved.worker, slug: "uxlead", name: "UX Lead" },
      "ux-designer",
    );
    assert.equal(await getWorker("ux-designer"), null);
    assert.equal((await getWorker("uxlead"))?.name, "UX Lead");

    // Rename collision rejection preserves both existing files
    await saveWorker(
      makeWorker({ slug: "beta", name: "Beta Worker" }),
    );
    await assert.rejects(
      () =>
        saveWorker(
          makeWorker({ slug: "beta", name: "Renamed UX Lead" }),
          "uxlead",
        ),
      /already exists/,
    );
    assert.equal((await getWorker("uxlead"))?.name, "UX Lead");
    assert.equal((await getWorker("beta"))?.name, "Beta Worker");

    // Project workforce read with worktree fallback
    const repoRoot = path.join(env.root, "repo");
    const worktreeDir = path.join(env.root, "worktree-a");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(worktreeDir, { recursive: true });

    await writeProjectWorkforce(repoRoot, {
      version: 1,
      workers: {
        uxlead: { default: true },
      },
    });

    const fallbackRead = await readProjectWorkforce(worktreeDir, repoRoot);
    assert.equal(fallbackRead.exists, true);
    assert.equal(fallbackRead.config.workers.uxlead?.default, true);

    // Deleting workers removes them
    assert.deepEqual(await deleteWorker("uxlead"), { deleted: true, slug: "uxlead" });
    assert.deepEqual(await deleteWorker("missing"), { deleted: false, slug: "missing" });
    assert.equal((await listWorkers()).length, 1);
  } finally {
    await env.cleanup();
  }
});

test("listWorkers skips unparseable and non-slug markdown files cleanly", async () => {
  const env = await createTempEnv("paseo-factory-server-skip-");

  try {
    await saveWorker(makeWorker({ slug: "alpha", name: "Alpha" }));
    await saveWorker(makeWorker({ slug: "gamma", name: "Gamma" }));

    // Non-slug / hidden files must be ignored silently with zero console.error calls
    await writeFile(path.join(env.workersDir, "README.md"), "# Workforce docs\n", "utf8");
    await writeFile(path.join(env.workersDir, "Notes File.md"), "# Notes\n", "utf8");
    await writeFile(path.join(env.workersDir, ".hidden.md"), "ignored\n", "utf8");

    invalidateWorkersCache(env.workersDir);
    const nonSlugCheck = await captureConsoleErrors(() => listWorkers());
    assert.deepEqual(
      nonSlugCheck.result.map((w) => w.slug),
      ["alpha", "gamma"],
    );
    assert.equal(nonSlugCheck.errors.length, 0);

    // Unparseable slug-named files are skipped while logging errors
    await writeFile(path.join(env.workersDir, "broken.md"), "not valid :::\n", "utf8");
    await writeFile(
      path.join(env.workersDir, "unterminated.md"),
      "---\nslug: unterminated\n",
      "utf8",
    );

    invalidateWorkersCache(env.workersDir);
    const brokenCheck = await captureConsoleErrors(() => listWorkers());
    assert.deepEqual(
      brokenCheck.result.map((w) => w.slug),
      ["alpha", "gamma"],
    );
    assert.equal(brokenCheck.errors.length, 2);

    // Warm cache returns null for skipped broken file
    assert.equal(await getWorker("broken"), null);

    // Cold cache throws when explicitly loading unparseable file
    invalidateWorkersCache(env.workersDir);
    await assert.rejects(() => getWorker("broken"), /opening YAML/);
  } finally {
    await env.cleanup();
  }
});

test("storage cache serves cloned snapshots and invalidates on write, delete, and explicit clear", async () => {
  const env = await createTempEnv("paseo-factory-server-cache-");

  try {
    await saveWorker(
      makeWorker({
        slug: "alpha",
        name: "Alpha",
        teams: ["Core"],
        providerOptions: { retries: 1 },
      }),
    );

    // Warm cache
    const first = await listWorkers();
    assert.equal(first.length, 1);

    // Mutating returned object does not corrupt cached entry
    first[0].teams.push("Mutated");
    first[0].providerOptions.retries = 99;
    const second = await listWorkers();
    assert.deepEqual(second[0].teams, ["Core"]);
    assert.equal(second[0].providerOptions.retries, 1);

    // External disk write is not seen while cache is warm
    const externalMd = [
      "---",
      "slug: external",
      "name: External",
      "teams: []",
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
    await writeFile(path.join(env.workersDir, "external.md"), externalMd, "utf8");
    assert.deepEqual(
      (await listWorkers()).map((w) => w.slug),
      ["alpha"],
    );

    // saveWorker invalidates cache
    await saveWorker(makeWorker({ slug: "beta", name: "Beta" }));
    assert.deepEqual(
      (await listWorkers()).map((w) => w.slug),
      ["alpha", "beta", "external"],
    );

    // deleteWorker invalidates cache
    await deleteWorker("external");
    assert.deepEqual(
      (await listWorkers()).map((w) => w.slug),
      ["alpha", "beta"],
    );

    // Direct overwrite + explicit invalidateWorkersCache reloads disk
    await writeFile(path.join(env.workersDir, "direct.md"), externalMd.replace("external", "direct"), "utf8");
    assert.equal((await listWorkers()).length, 2);
    invalidateWorkersCache(env.workersDir);
    assert.deepEqual(
      (await listWorkers()).map((w) => w.slug),
      ["alpha", "beta", "direct"],
    );
  } finally {
    await env.cleanup();
  }
});

test("malformed .paseo-factory/config.json returns parseError, blocks silent overwrite, and allows force recovery", async () => {
  const env = await createTempEnv("paseo-factory-malformed-config-");

  try {
    const dotFactory = path.join(env.projectDir, ".paseo-factory");
    const configPath = path.join(dotFactory, "config.json");
    await mkdir(dotFactory, { recursive: true });

    // Case 1: invalid JSON syntax
    const brokenJson = "{ broken";
    await writeFile(configPath, brokenJson, "utf8");

    const readBroken = await captureConsoleErrors(() => readProjectWorkforce(env.projectDir));
    assert.equal(readBroken.result.exists, true);
    assert.deepEqual(readBroken.result.config, { version: 1, workers: {} });
    assert.match(readBroken.result.parseError ?? "", /Invalid JSON/);
    assert.equal(readBroken.errors.length, 1);

    // Without force, writeProjectWorkforce refuses to overwrite and preserves original bytes
    await assert.rejects(
      () =>
        writeProjectWorkforce(env.projectDir, {
          version: 1,
          workers: { alpha: {} },
        }),
      /Refusing to overwrite malformed or unreadable project workforce file/,
    );
    assert.equal(await readFile(configPath, "utf8"), brokenJson);

    // Case 2: schema-invalid version
    const wrongVersion = '{"version":2,"workers":{}}';
    await writeFile(configPath, wrongVersion, "utf8");
    const readWrongVersion = await captureConsoleErrors(() => readProjectWorkforce(env.projectDir));
    assert.equal(readWrongVersion.result.exists, true);
    assert.match(readWrongVersion.result.parseError ?? "", /Unsupported project workforce config version/);

    // Worktree fallback surfaces parseError from fallback root
    const worktreeDir = path.join(env.root, "worktree");
    await mkdir(worktreeDir, { recursive: true });
    const fallbackBroken = await captureConsoleErrors(() =>
      readProjectWorkforce(worktreeDir, env.projectDir),
    );
    assert.equal(fallbackBroken.result.exists, true);
    assert.equal(fallbackBroken.result.configPath, configPath);
    assert.match(fallbackBroken.result.parseError ?? "", /Unsupported project workforce config version/);

    // Explicit force: true recovers the file
    const recovered = await writeProjectWorkforce(
      env.projectDir,
      {
        version: 1,
        workers: { alpha: { default: true } },
      },
      { force: true },
    );
    assert.equal(recovered.config.workers.alpha?.default, true);
    const readRecovered = await readProjectWorkforce(env.projectDir);
    assert.equal(readRecovered.parseError, undefined);
    assert.equal(readRecovered.config.workers.alpha?.default, true);
  } finally {
    await env.cleanup();
  }
});

test("project-binding enforces exact canonical paths, pagination, and symlink rejection", async () => {
  const env = await createTempEnv("paseo-factory-binding-");

  try {
    const projectRoot = path.join(env.root, "proj-main");
    const projectSub = path.join(projectRoot, "src");
    const projectSymlink = path.join(env.root, "proj-link");
    const wsDirPage2 = path.join(env.root, "ws-page-2");
    const wsDirSub = path.join(wsDirPage2, "nested");
    const unregisteredDir = path.join(env.root, "unregistered");
    const otherProjectRoot = path.join(env.root, "proj-other");
    const badRootSymlinkProj = path.join(env.root, "proj-symlink-factory-root");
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
    await symlink(externalDir, path.join(badRootSymlinkProj, ".paseo-factory"));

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

    // Reject workspace whose linked projectRootPath has symlinked .paseo-factory
    await assert.rejects(
      () => resolveBoundProjectPath(paseo, badWsDir),
      /symlinked "\.paseo-factory" directory/,
    );

    // Reject non-directory .paseo-factory
    const fileDotFactoryProj = path.join(env.root, "proj-file-factory");
    await mkdir(fileDotFactoryProj, { recursive: true });
    await writeFile(path.join(fileDotFactoryProj, ".paseo-factory"), "not a dir", "utf8");
    const { paseo: paseoFileDot } = createMockPaseo({
      projects: [{ projectId: "prj_f", projectDisplayName: "F", projectRootPath: fileDotFactoryProj }],
    });
    await assert.rejects(
      () => resolveBoundProjectPath(paseoFileDot, fileDotFactoryProj),
      /not a directory/,
    );

    // Reject symlinked .paseo-factory/config.json and non-file .paseo-factory/config.json
    const symFileProj = path.join(env.root, "proj-sym-file");
    await mkdir(path.join(symFileProj, ".paseo-factory"), { recursive: true });
    await symlink(externalFile, path.join(symFileProj, ".paseo-factory", "config.json"));
    const { paseo: paseoSymFile } = createMockPaseo({
      projects: [{ projectId: "prj_sf", projectDisplayName: "SF", projectRootPath: symFileProj }],
    });
    await assert.rejects(
      () => resolveBoundProjectPath(paseoSymFile, symFileProj),
      /symlinked "\.paseo-factory\/config\.json" file/,
    );

    const dirFileProj = path.join(env.root, "proj-dir-file");
    await mkdir(path.join(dirFileProj, ".paseo-factory", "config.json"), { recursive: true });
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
    await assert.rejects(() => resolveBoundWorkspace(paseo, "ws_bad_root"), /symlinked "\.paseo-factory" directory/);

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

test("prompt builders preserve additive worker context and user messages", () => {
  const worker = makeWorker({
    teams: ["UX", "FrontendDev"],
    goal: "Own UI quality.",
    jobDescription: "Build React Native screens.",
    whenToCall: "UI tasks.",
    whatNotToDo: "Skip typechecks.",
    model: "",
  });

  const role = buildWorkerRolePrompt(worker);
  assert.match(role, /FrontendDev/);
  assert.match(role, /Own UI quality\./);
  assert.match(role, /Skip typechecks\./);

  const roster = buildWorkforceRosterPrompt(
    [
      {
        worker,
        activeInstances: [],
      },
    ],
    null,
  );
  assert.match(roster, /@frontenddev/);
  assert.match(roster, /factory_call/);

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
  assert.match(additive, /\[Factory Workforce Context\]/);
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

  const tools = createFactoryTools();
  assert.ok(tools.length >= 5);
  for (const tool of tools) {
    assert.match(tool.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(tool.name.length <= 64);
  }
});

test("buildDuplicateWorker creates unique non-colliding copies without mutating source", () => {
  const source = makeWorker({
    teams: ["UX", "FrontendDev"],
    successCriteria: "Zero layout shifts across viewports.",
    modeId: "full-access",
    thinkingOptionId: "high",
    providerOptions: { fast_mode: true },
  });

  const first = buildDuplicateWorker(source, ["frontenddev"]);
  assert.equal(first.slug, "frontenddev-copy");
  assert.equal(first.name, "FrontendDev Copy");
  assert.deepEqual(first.teams, ["UX", "FrontendDev"]);
  assert.equal(first.successCriteria, "Zero layout shifts across viewports.");
  assert.deepEqual(first.providerOptions, { fast_mode: true });

  first.teams.push("QA");
  first.providerOptions.fast_mode = false;
  assert.deepEqual(source.teams, ["UX", "FrontendDev"]);
  assert.equal(source.providerOptions.fast_mode, true);

  const second = buildDuplicateWorker(source, ["frontenddev", "frontenddev-copy"]);
  assert.equal(second.slug, "frontenddev-copy-2");
  assert.equal(second.name, "FrontendDev Copy 2");

  const fromCopy = buildDuplicateWorker(
    { ...source, slug: "frontenddev-copy", name: "FrontendDev Copy" },
    ["frontenddev", "frontenddev-copy", "frontenddev-copy-2"],
  );
  assert.equal(fromCopy.slug, "frontenddev-copy-3");
  assert.equal(fromCopy.name, "FrontendDev Copy 3");
});

test("prompts and orchestrator enforce project-assigned-only Workers", async () => {
  const env = await createTempEnv("paseo-factory-scope-test-");

  try {
    await saveWorker(makeWorker({ slug: "frontenddev", name: "FrontendDev", teams: ["Frontend"] }));
    await saveWorker(makeWorker({ slug: "backenddev", name: "BackendDev", teams: ["Backend"] }));

    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        frontenddev: {},
      },
    });

    const assignedWorker = await getWorker("frontenddev");
    assert.ok(assignedWorker);
    assert.match(
      buildWorkerRolePrompt(assignedWorker),
      /Only collaborate with Workers who are assigned to the current project/,
    );

    const soloRoster = buildWorkforceRosterPrompt(
      [{ worker: assignedWorker, activeInstances: [] }],
      "frontenddev",
      "demo-project",
    );
    assert.match(soloRoster, /Strict project scope/);
    assert.match(soloRoster, /You are the only Worker assigned to project "demo-project"/);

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
        throw new Error("Should not create unassigned worker");
      },
    });

    await assert.rejects(
      () =>
        startOrMessageWorker(paseo, {
          workspaceId: "ws_demo",
          workerSlug: "backenddev",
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

test("messaging active Workers and teams defaults to steer and honors activeTurnBehavior override", async () => {
  const env = await createTempEnv("paseo-factory-steer-test-");

  try {
    await saveWorker(makeWorker({ slug: "frontenddev", name: "FrontendDev", teams: ["UX"] }));
    await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: { frontenddev: {} },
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
          workerSlug: "frontenddev",
          workerName: "FrontendDev",
          workerTeams: ["UX"],
        }),
      ],
    });

    await startOrMessageWorker(paseo, {
      workspaceId: "ws_steer",
      workerSlug: "frontenddev",
      message: "Quick check",
      fromAgentId: "agent_caller",
      fromLabel: "Caller",
      source: "tool",
    });
    assert.equal(calls.agentsSend[0].options.activeTurnBehavior, "steer");

    await messageTeam(paseo, {
      workspaceId: "ws_steer",
      team: "ux",
      message: "Spacing update",
      fromAgentId: "agent_caller",
      fromLabel: "Caller",
      source: "tool",
    });
    assert.equal(calls.agentsSend[1].options.activeTurnBehavior, "steer");

    await startOrMessageWorker(paseo, {
      workspaceId: "ws_steer",
      workerSlug: "frontenddev",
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

test("project default worker flag normalizes to at most one default and persists cleanly", async () => {
  const env = await createTempEnv("paseo-factory-default-test-");

  try {
    const written = await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        alpha: { default: true },
        beta: { default: true },
      },
    });
    assert.equal(getDefaultProjectWorkerSlug(written.config), "alpha");
    assert.equal(written.config.workers.alpha?.default, true);
    assert.equal(written.config.workers.beta?.default, undefined);

    const readBack = await readProjectWorkforce(env.projectDir);
    assert.equal(getDefaultProjectWorkerSlug(readBack.config), "alpha");

    const cleared = await writeProjectWorkforce(env.projectDir, {
      version: 1,
      workers: {
        alpha: {},
        beta: { default: true },
      },
    });
    assert.equal(getDefaultProjectWorkerSlug(cleared.config), "beta");
  } finally {
    await env.cleanup();
  }
});

test("buildWorkforceRosterPrompt is deterministic across activeInstances changes and omits volatile workspace status", () => {
  const fe = makeWorker({
    slug: "fe",
    name: "Frontend",
    teams: ["UX"],
    goal: "Own UI.",
    whenToCall: "UI changes.",
  });
  const qa = makeWorker({
    slug: "qa",
    name: "QA",
    teams: ["UX", "QA"],
    goal: "Guard quality.",
    whenToCall: "After edits.",
  });

  const emptyEntries = [
    { worker: fe, activeInstances: [] },
    { worker: qa, activeInstances: [] },
  ];
  const populatedEntries = [
    {
      worker: fe,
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
      worker: qa,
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

  const promptEmpty = buildWorkforceRosterPrompt(emptyEntries, "fe", "Demo");
  const promptPopulated = buildWorkforceRosterPrompt(populatedEntries, "fe", "Demo");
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
  assert.match(promptPopulated, /factory_list/);

  assert.equal(buildWorkforceRosterPrompt([], null, "Demo"), "");
  assert.match(
    buildWorkforceRosterPrompt([], "fe", "Demo"),
    /No Workers are assigned to project "Demo"/,
  );
});

test("buildWorkerRolePrompt includes Success Criteria right after Job Description while buildWorkforceRosterPrompt omits it", () => {
  const sentinel = "All critical user journeys pass automated checks.";
  const worker = makeWorker({
    slug: "qa",
    name: "QA Architect",
    teams: ["QA"],
    goal: "Protect reliability.",
    jobDescription: "Design meaningful tests.",
    successCriteria: sentinel,
    whenToCall: "After code changes.",
    whatNotToDo: "Avoid slop tests.",
  });

  const role = buildWorkerRolePrompt(worker);
  assert.match(role, new RegExp(`### Success Criteria\\n\\n${sentinel}`));
  const jobIdx = role.indexOf("### Job Description");
  const scIdx = role.indexOf("### Success Criteria");
  const callIdx = role.indexOf("### When to Call");
  assert.ok(jobIdx !== -1 && jobIdx < scIdx && scIdx < callIdx);

  // Without jobDescription, Success Criteria still renders before When to Call.
  const noJobRole = buildWorkerRolePrompt({ ...worker, jobDescription: "" });
  assert.ok(noJobRole.includes("### Success Criteria"));
  assert.equal(noJobRole.includes("### Job Description"), false);
  assert.ok(noJobRole.indexOf("### Success Criteria") < noJobRole.indexOf("### When to Call"));

  // Empty and whitespace-only successCriteria omit the section.
  assert.doesNotMatch(buildWorkerRolePrompt({ ...worker, successCriteria: "" }), /Success Criteria/);
  assert.doesNotMatch(
    buildWorkerRolePrompt({ ...worker, successCriteria: "   \n  " }),
    /Success Criteria/,
  );

  // Roster prompt omits successCriteria to keep routing summaries concise.
  const roster = buildWorkforceRosterPrompt(
    [{ worker, activeInstances: [] }],
    "fe",
    "Demo",
  );
  assert.equal(roster.includes("Success Criteria"), false);
  assert.equal(roster.includes(sentinel), false);

  // WorkerConfigSchema defaults missing successCriteria to "".
  const parsed = WorkerConfigSchema.parse({
    slug: "legacy",
    name: "Legacy",
  });
  assert.equal(parsed.successCriteria, "");
});

test("saveWorker, getWorker, and buildWorkerRolePrompt preserve full fields containing ## subheadings", async () => {
  const env = await createTempEnv("paseo-factory-h2-fields-");
  try {
    const input = makeWorker({
      slug: "markdown-heavy",
      name: "Markdown Heavy",
      teams: ["Core"],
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

    await saveWorker(input);
    invalidateWorkersCache();
    const reloaded = await getWorker("markdown-heavy");
    assert.deepEqual(reloaded, input);

    const rolePrompt = buildWorkerRolePrompt(reloaded);
    assert.ok(rolePrompt.includes(`### Goal\n\n${input.goal}`));
    assert.ok(rolePrompt.includes(`### Job Description\n\n${input.jobDescription}`));
    assert.ok(rolePrompt.includes(`### Success Criteria\n\n${input.successCriteria}`));
    assert.ok(rolePrompt.includes(`### When to Call\n\n${input.whenToCall}`));
    assert.ok(rolePrompt.includes(`### What Not to Do\n\n${input.whatNotToDo}`));
  } finally {
    await env.cleanup();
  }
});

test("buildWorkforceRosterPrompt and formatAttributedMessage include steering and anti-queue collaboration guidance", () => {
  const antiQueuePattern = /(?:never|not|avoid|don't|do not|instead of|rather than)[^.\n]*\bqueu(?:e|ed|ing|eing)\b/i;
  const fe = makeWorker({ slug: "fe", name: "Frontend", teams: ["UX"] });
  const qa = makeWorker({ slug: "qa", name: "QA", teams: ["QA"] });
  const entries = [
    { worker: fe, activeInstances: [] },
    { worker: qa, activeInstances: [] },
  ];

  for (const selfSlug of ["fe", null]) {
    const roster = buildWorkforceRosterPrompt(entries, selfSlug, "Demo");
    const sectionIdx = roster.indexOf("### Collaborating with Project Workers");
    assert.notEqual(sectionIdx, -1, `Expected collaboration section for selfSlug=${selfSlug}`);
    const collab = roster.slice(sectionIdx);

    assert.match(collab, /factory_(?:call|message|\*)/);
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

  assert.match(replyHint, /factory_message/);
  assert.match(replyHint, /agentId: "agent_1"/);
  assert.match(replyHint, /\bsteer(?:ing)?\b/i);
  assert.match(replyHint, antiQueuePattern);

  const withoutSender = formatAttributedMessage({
    message: "Please review spacing.",
    fromLabel: "Frontend (@fe)",
    fromAgentId: null,
  });
  assert.doesNotMatch(withoutSender, /factory_message/);
});

test("unknown instructions field in .paseo-factory/config.json is silently ignored across read/context RPCs and dropped on next save without force", async () => {
  const env = await createTempEnv("paseo-factory-legacy-instr-");
  const server = createMockPluginServer();
  const cleanup = contribute(server);

  try {
    const fe = makeWorker({ slug: "fe", name: "Frontend", teams: ["UX"] });
    await saveWorker(fe);

    const legacyText = "LEGACY_PROJECT_INSTRUCTIONS_SHOULD_NOT_APPEAR";
    const configPath = path.join(env.projectDir, ".paseo-factory", "config.json");
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify(
        {
          version: 1,
          workers: {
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

    // 1. Storage read and getProjectWorkforceRpc succeed without parseError and strip instructions
    const directRead = await readProjectWorkforce(env.projectDir);
    assert.equal(directRead.parseError, undefined);
    assert.equal(directRead.exists, true);
    assert.deepEqual(directRead.config.workers.fe, {
      default: true,
      projectMemoryEnabled: false,
      projectSkillsEnabled: true,
    });
    assert.equal("instructions" in directRead.config.workers.fe, false);

    const rpcRead = await server.invokeRpc(
      rpcContracts.getProjectWorkforceRpc,
      { projectPath: env.projectDir },
      { paseo: mock.paseo },
    );
    assert.equal(rpcRead.parseError, undefined);
    assert.equal("instructions" in rpcRead.config.workers.fe, false);

    // 2. Context injection (open.before, previewRoleContextRpc, factory_get_context) ignores unknown instructions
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
          metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    const appendedText = (openRes?.appendSystemPrompt ?? []).join("\n");
    assert.match(appendedText, /Worker Role: Frontend \(@fe\)/);
    assert.equal(appendedText.includes(legacyText), false);

    const preview = await server.invokeRpc(
      rpcContracts.previewRoleContextRpc,
      { workerSlug: "fe", projectPath: env.projectDir, provider: "acp" },
      { paseo: mock.paseo },
    );
    assert.equal(preview.assigned, true);
    assert.equal(preview.needsInlineContext, true);
    assert.match(preview.contextBlock, /Worker Role: Frontend \(@fe\)/);
    assert.equal(preview.contextBlock.includes(legacyText), false);

    const getCtxTool = createFactoryTools().find((t) => t.name === "factory_get_context");
    const ctxRes = await getCtxTool.execute(
      {},
      makeToolContext(mock.paseo, {
        id: "a_leg",
        workspaceId: "ws_leg",
        cwd: env.projectDir,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
      }),
    );
    assert.match(ctxRes.text, /Worker: Frontend \(@fe\)/);
    assert.equal(ctxRes.text.includes(legacyText), false);
    assert.equal(JSON.stringify(ctxRes.structuredContent).includes(legacyText), false);

    // 3. saveProjectWorkforceRpc (without force) succeeds and drops instructions from disk even if a stale caller payload still carries them
    const stalePayload = {
      version: 1,
      workers: {
        fe: {
          ...rpcRead.config.workers.fe,
          instructions: legacyText,
        },
      },
    };
    const saved = await server.invokeRpc(
      rpcContracts.saveProjectWorkforceRpc,
      { projectPath: env.projectDir, config: stalePayload },
      { paseo: mock.paseo },
    );
    assert.deepEqual(saved.config.workers.fe, {
      default: true,
      projectMemoryEnabled: false,
      projectSkillsEnabled: true,
    });
    const rawOnDisk = await readFile(configPath, "utf8");
    assert.equal(rawOnDisk.includes("instructions"), false);
    assert.equal(rawOnDisk.includes(legacyText), false);
    assert.deepEqual(JSON.parse(rawOnDisk).workers.fe, {
      default: true,
      projectMemoryEnabled: false,
      projectSkillsEnabled: true,
    });
  } finally {
    cleanup();
    await env.cleanup();
  }
});
