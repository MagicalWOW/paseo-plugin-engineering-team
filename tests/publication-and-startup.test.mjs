import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import contribute from "../index.server.ts";
import { getEngineersDir as getCliEngineersDir, runCli } from "../scripts/paseo-engineers.mjs";
import { ensureDreamRecovered } from "../server/dreaming.ts";
import { ensureJournalRecovered } from "../server/journal.ts";
import { getGlobalKnowledgeRoot, getPluginDataDir } from "../server/knowledge.ts";
import { serializeEngineerMarkdown } from "../server/markdown.ts";
import { BUILTIN_SKILL_CREATOR_ID, ensureBuiltinSkillsSeeded } from "../server/skills.ts";
import {
  getEngineer,
  getEngineersDir as getStorageEngineersDir,
  invalidateEngineersCache,
  isEngineersDirWatchDegraded,
  listEngineers,
  startWatchingEngineersDir,
} from "../server/storage.ts";
import {
  dreamSettingsGetRpc,
  knowledgeListRpc,
  listEngineersRpc,
  listProjectSummariesRpc,
} from "../shared/rpc.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeEngineer,
  makeHookAgent,
} from "./helpers/mock-paseo.mjs";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const execFileAsync = promisify(execFile);
const ENV_KEYS = ["PASEO_HOME", "PASEO_ENGINEERS_DIR", "PASEO_ENGINEERS_DATA_DIR"];

const norm = (raw) => raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

const normalizeBin = (bin) =>
  bin && typeof bin === "object" && !Array.isArray(bin)
    ? Object.fromEntries(Object.keys(bin).sort().map((k) => [k, norm(String(bin[k]))]))
    : null;

function isCoveredByFiles(filesList, target) {
  const rel = norm(target);
  let included = false;
  for (const raw of filesList) {
    if (typeof raw !== "string") continue;
    const entry = raw.trim();
    if (!entry) continue;
    const neg = entry.startsWith("!");
    const pat = norm(neg ? entry.slice(1) : entry);
    if (!pat) continue;
    const re = new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}(?:/.*)?$`);
    if (re.test(rel)) included = !neg;
  }
  return included;
}

const snapshotEnv = () => Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function setEnv(patch) {
  for (const k of ENV_KEYS) {
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  invalidateEngineersCache();
}

test("package.json private guard, no npm publish lifecycle, manifest media/icon assets, lockfile sync, and OVERVIEW.md", () => {
  const readJson = (rel) => JSON.parse(readFileSync(path.join(PLUGIN_ROOT, rel), "utf8"));
  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const manifest = readJson("paseo-plugin.json");
  const overview = readFileSync(path.join(PLUGIN_ROOT, "OVERVIEW.md"), "utf8");

  assert.equal(pkg.private, true);
  assert.equal(pkg.publishConfig, undefined);
  for (const hook of ["prepublish", "prepublishOnly", "publish", "postpublish", "prepare"]) {
    assert.equal(pkg.scripts?.[hook], undefined, `Unexpected publish lifecycle script "${hook}"`);
  }
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    assert.doesNotMatch(String(cmd), /\bnpm\s+publish\b/i, `Script "${name}" must not invoke npm publish`);
  }

  assert.equal(pkg.name, "paseo-engineers");
  assert.equal(manifest.id, "paseo-engineers");
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  assert.ok(manifest.name?.trim() && manifest.description?.trim() && manifest.requirements?.paseo?.trim());
  if (Object.prototype.hasOwnProperty.call(pkg, "license")) {
    assert.ok(typeof pkg.license === "string" && pkg.license.trim().length > 0);
  }
  if (typeof pkg.repository === "string") assert.ok(pkg.repository.trim().length > 0);
  else assert.ok(pkg.repository?.type === "git" && pkg.repository?.url?.trim());
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);

  const lockRoot = lock.packages?.[""];
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lockRoot?.name, pkg.name);
  assert.equal(lockRoot?.version, pkg.version);
  assert.deepEqual(normalizeBin(lockRoot?.bin), normalizeBin(pkg.bin));
  assert.deepEqual(lockRoot?.devDependencies ?? {}, pkg.devDependencies ?? {});
  assert.deepEqual(lockRoot?.dependencies ?? {}, pkg.dependencies ?? {});

  const cliRel = norm(pkg.bin?.["paseo-engineers"] ?? "");
  assert.ok(cliRel);
  const cliStat = statSync(path.join(PLUGIN_ROOT, cliRel));
  assert.equal(cliStat.isFile(), true);
  if (process.platform !== "win32") assert.notEqual(cliStat.mode & 0o111, 0);
  assert.equal(readFileSync(path.join(PLUGIN_ROOT, cliRel), "utf8").split(/\r?\n/, 1)[0], "#!/usr/bin/env node");

  for (const rel of [
    "paseo-plugin.json", "OVERVIEW.md", "index.client.tsx", "index.server.ts",
    "client", "server", "server/engineer-format.mjs", "shared", "shared/slash-commands.mjs",
    cliRel, "skills", "skills/paseo-engineers/SKILL.md", "skills/paseo-engineers/references/cli-reference.md",
  ]) {
    assert.equal(existsSync(path.join(PLUGIN_ROOT, rel)), true, `Missing "${rel}"`);
    assert.equal(isCoveredByFiles(pkg.files, rel), true, `package.json files must cover "${rel}"`);
  }
  assert.equal(isCoveredByFiles(pkg.files, "tests"), false);
  assert.equal(isCoveredByFiles(pkg.files, ".paseo"), false);

  assert.ok(Array.isArray(manifest.media) && manifest.media.includes("assets/engineering-team.png"));
  const assetRefs = [...manifest.media, ...(typeof manifest.icon === "string" ? [manifest.icon] : [])];
  for (const loc of Object.values(manifest.translations ?? {})) {
    if (Array.isArray(loc?.media)) assetRefs.push(...loc.media);
  }
  for (const ref of assetRefs) {
    if (typeof ref !== "string" || /^https?:\/\//i.test(ref)) continue;
    const rel = norm(ref);
    assert.equal(statSync(path.join(PLUGIN_ROOT, rel)).isFile(), true, `Missing asset "${rel}"`);
    assert.equal(isCoveredByFiles(pkg.files, rel), true, `package.json files must cover asset "${rel}"`);
  }

  assert.ok(overview.trim().length > 0);
  assert.doesNotMatch(overview, /\b(?:paseo plugin add|npm install|npm i)\b/i);
});

test("CLI and server env path parity across PASEO_HOME, PASEO_ENGINEERS_DIR, and PASEO_ENGINEERS_DATA_DIR", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-eng-env-")));
  const prevEnv = snapshotEnv();
  const prevCwd = process.cwd();
  const defaultHome = path.join(os.homedir(), ".paseo");

  try {
    process.chdir(root);
    const cases = [
      [{}, path.join(defaultHome, "paseo-engineers", "engineers"), path.join(defaultHome, "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "   ", PASEO_ENGINEERS_DIR: "   ", PASEO_ENGINEERS_DATA_DIR: "   " }, path.join(defaultHome, "paseo-engineers", "engineers"), path.join(defaultHome, "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "  ./rel-paseo  " }, path.join(path.resolve("./rel-paseo"), "paseo-engineers", "engineers"), path.join(path.resolve("./rel-paseo"), "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "../rel-paseo" }, path.join(path.resolve("../rel-paseo"), "paseo-engineers", "engineers"), path.join(path.resolve("../rel-paseo"), "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "./base-home", PASEO_ENGINEERS_DIR: "  ./rel-eng  " }, path.resolve("./rel-eng"), path.join(path.resolve("./base-home"), "plugin-data", "paseo-engineers")],
      [{ PASEO_HOME: "./base-home", PASEO_ENGINEERS_DATA_DIR: "  ./rel-data  " }, path.join(path.resolve("./base-home"), "paseo-engineers", "engineers"), path.resolve("./rel-data")],
    ];
    for (const [patch, expEng, expData] of cases) {
      setEnv(patch);
      const storageDir = getStorageEngineersDir();
      assert.equal(path.isAbsolute(storageDir), true);
      assert.equal(storageDir, expEng);
      assert.equal(getCliEngineersDir(process.env), expEng);
      assert.equal(getGlobalKnowledgeRoot(), path.dirname(expEng));
      assert.equal(getPluginDataDir(), expData);
    }

    let stdout = "";
    let stderr = "";
    const code = runCli(["list", "--json"], {
      env: { PASEO_HOME: "  ./empty-home  ", PASEO_ENGINEERS_DIR: "   " },
      cwd: root,
      stdout: { write: (s) => { stdout += String(s); } },
      stderr: { write: (s) => { stderr += String(s); } },
    });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), []);
    assert.equal(existsSync(path.join(root, "empty-home")), false);
  } finally {
    process.chdir(prevCwd);
    setEnv(prevEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("clean host startup on a fresh non-existent PASEO_HOME seeds skill-creator, serves defaults, handles hooks safely, and tears down cleanly", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-eng-clean-")));
  const freshHome = path.join(root, "uninitialized", "paseo-home");
  const prevEnv = snapshotEnv();
  let cleanup = null;

  try {
    assert.equal(existsSync(freshHome), false);
    setEnv({ PASEO_HOME: freshHome });

    const mock = createMockPaseo({ projects: [], workspaces: [], agents: [], agentProfiles: [], providerSnapshot: [] });
    const server = createMockPluginServer();
    cleanup = contribute(server);
    await Promise.all([ensureBuiltinSkillsSeeded(), ensureJournalRecovered(), ensureDreamRecovered()]);

    const skillPath = path.join(freshHome, "paseo-engineers", "skills", "_shared", BUILTIN_SKILL_CREATOR_ID, "SKILL.md");
    assert.equal(existsSync(skillPath), true);
    assert.deepEqual(
      listEngineersRpc.output.parse(await server.invokeRpc(listEngineersRpc, {}, { paseo: mock.paseo })),
      { engineers: [], storageDir: path.join(freshHome, "paseo-engineers", "engineers") },
    );
    assert.deepEqual(
      listProjectSummariesRpc.output.parse(await server.invokeRpc(listProjectSummariesRpc, {}, { paseo: mock.paseo })),
      { summaries: [] },
    );
    assert.deepEqual(
      dreamSettingsGetRpc.output.parse(await server.invokeRpc(dreamSettingsGetRpc, {}, { paseo: mock.paseo })),
      { config: { mode: "inherit" }, revision: null },
    );
    const shared = knowledgeListRpc.output.parse(
      await server.invokeRpc(knowledgeListRpc, { target: { scope: "shared" } }, { paseo: mock.paseo }),
    );
    assert.equal(shared.items.length, 1);
    assert.equal(shared.items[0].file.id, BUILTIN_SKILL_CREATOR_ID);
    assert.equal(shared.items[0].enabled, true);

    const openRes = await server.invokeHook(
      "agent.open.before",
      {
        request: {
          agentId: "a_clean", workspaceId: null, provider: "synth-empty", cwd: root,
          reason: "create", purpose: "interactive", background: false, labels: {}, metadata: {},
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          tools: [],
        },
      },
      { paseo: mock.paseo },
    );
    assert.equal(openRes.appendSystemPrompt, undefined);
    assert.equal(openRes.tools.length, 6);

    const hookAgent = makeHookAgent({ workspaceId: null, cwd: root });
    await server.invokeHook("agent.turn.before", { agent: hookAgent, turnId: "t1" }, { paseo: mock.paseo });
    await server.invokeHook("agent.turn.after", { agent: hookAgent, turnId: "t1" }, { paseo: mock.paseo });
    assert.equal(mock.calls.agentsCreate.length, 0);
    assert.equal(mock.calls.agentsSend.length, 0);

    await cleanup();
    cleanup = null;
    assert.equal(server.hookCount(), 0);
  } finally {
    if (cleanup) await cleanup();
    setEnv(prevEnv);
    await rm(root, { recursive: true, force: true });
  }
});

test("fs.watch EMFILE and watcher errors invalidate cache and bypass stale reads until stop()", async () => {
  const env = await createTempEnv("paseo-eng-watch-err-");
  const noop = { write: () => {} };
  const extPath = path.join(env.engineersDir, "ext-eng.md");
  let stop = null;

  try {
    const startCapture = await captureConsoleErrors(() => {
      stop = startWatchingEngineersDir({
        watch: () => { throw Object.assign(new Error("simulated EMFILE"), { code: "EMFILE" }); },
      });
    });
    assert.match(startCapture.errors.flat().join(" "), /Could not watch engineers directory/);
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), true);
    assert.deepEqual(await listEngineers(), []);
    assert.equal(await getEngineer("ext-eng"), null);

    assert.equal(runCli(["create", "--name", "Ext Eng", "--goal", "v1", "--json"], { engineersDir: env.engineersDir, stdout: noop, stderr: noop }), 0);
    assert.deepEqual((await listEngineers()).map((e) => [e.slug, e.goal]), [["ext-eng", "v1"]]);
    assert.equal((await getEngineer("ext-eng"))?.goal, "v1");

    await writeFile(extPath, serializeEngineerMarkdown(makeEngineer({ slug: "ext-eng", name: "Ext Eng", goal: "v2" })), "utf8");
    assert.equal((await listEngineers())[0]?.goal, "v2");
    assert.equal((await getEngineer("ext-eng"))?.goal, "v2");
    stop();
    stop = null;
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), false);

    let closed = false;
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close() { closed = true; throw new Error("close failure"); },
    });
    stop = startWatchingEngineersDir({ watch: () => fakeWatcher });
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), false);
    assert.equal((await listEngineers())[0]?.goal, "v2");
    assert.equal((await getEngineer("ext-eng"))?.goal, "v2");

    const errCapture = await captureConsoleErrors(() => {
      fakeWatcher.emit("error", new Error("runtime watch failure"));
    });
    assert.match(errCapture.errors.flat().join(" "), /Engineers directory watcher error/);
    assert.equal(closed, true);
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), true);

    await writeFile(extPath, serializeEngineerMarkdown(makeEngineer({ slug: "ext-eng", name: "Ext Eng", goal: "v3" })), "utf8");
    assert.equal((await listEngineers())[0]?.goal, "v3");
    assert.equal((await getEngineer("ext-eng"))?.goal, "v3");
    await unlink(extPath);
    assert.deepEqual(await listEngineers(), []);
    assert.equal(await getEngineer("ext-eng"), null);
    assert.doesNotThrow(() => stop());
    stop = null;
    assert.equal(isEngineersDirWatchDegraded(env.engineersDir), false);
  } finally {
    if (stop) stop();
    await env.cleanup();
  }
});

test("packaged plugin copy executes CLI standalone via symlinked bin and shebang without node_modules", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-eng-pkg-cli-")));
  const installedDir = path.join(root, "plugins", "paseo-engineers");
  const binDir = path.join(root, "bin");
  const symlinkBin = path.join(binDir, "paseo-engineers");
  const paseoHome = path.join(root, "paseo-home");
  const repoDir = path.join(root, "sample-repo");

  try {
    const pkg = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    await mkdir(installedDir, { recursive: true });
    await cp(path.join(PLUGIN_ROOT, "package.json"), path.join(installedDir, "package.json"));
    for (const rawEntry of pkg.files ?? []) {
      if (typeof rawEntry !== "string" || rawEntry.startsWith("!") || rawEntry.includes("*")) {
        continue;
      }
      const rel = norm(rawEntry);
      const src = path.join(PLUGIN_ROOT, rel);
      if (!existsSync(src)) continue;
      const dst = path.join(installedDir, rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: true });
    }

    assert.equal(existsSync(path.join(installedDir, "node_modules")), false);
    const installedCli = path.join(installedDir, norm(pkg.bin["paseo-engineers"]));
    assert.equal(existsSync(installedCli), true);
    assert.equal(existsSync(path.join(installedDir, "skills/paseo-engineers/SKILL.md")), true);
    assert.equal(
      existsSync(path.join(installedDir, "skills/paseo-engineers/references/cli-reference.md")),
      true,
    );

    await mkdir(binDir, { recursive: true });
    await symlink(installedCli, symlinkBin);
    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    const subEnv = {
      ...process.env,
      PASEO_HOME: paseoHome,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    delete subEnv.PASEO_ENGINEERS_DIR;

    // Invoke via symlinked bin through Node (exercises isDirectExecution symlink resolution)
    const helpRes = await execFileAsync(process.execPath, [symlinkBin, "--help"], {
      cwd: repoDir,
      env: subEnv,
    });
    assert.equal(helpRes.stderr, "");
    assert.match(helpRes.stdout, /^Usage:\s+paseo-engineers <command>/m);

    // Invoke directly via shebang on symlinked bin on POSIX
    const runner = process.platform === "win32" ? process.execPath : symlinkBin;
    const prefix = process.platform === "win32" ? [symlinkBin] : [];

    const createRes = await execFileAsync(
      runner,
      [...prefix, "create", "--name", "Installed Agent", "--provider", "codex", "--json"],
      { cwd: repoDir, env: subEnv },
    );
    assert.equal(createRes.stderr, "");
    assert.equal(JSON.parse(createRes.stdout).slug, "installed-agent");

    const assignRes = await execFileAsync(
      runner,
      [...prefix, "project", "assign", "installed-agent", "--default", "--json"],
      { cwd: repoDir, env: subEnv },
    );
    assert.equal(assignRes.stderr, "");
    assert.equal(JSON.parse(assignRes.stdout).default, true);

    const listRes = await execFileAsync(
      runner,
      [...prefix, "project", "list", "--json"],
      { cwd: repoDir, env: subEnv },
    );
    assert.equal(listRes.stderr, "");
    const listed = JSON.parse(listRes.stdout);
    assert.equal(listed.projectPath, repoDir);
    assert.equal(listed.engineers.length, 1);
    assert.equal(listed.engineers[0].slug, "installed-agent");
    assert.equal(listed.engineers[0].exists, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
