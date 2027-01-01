import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_SLUG = "PressWOW/paseo-plugin-factory";
const PACKAGE_NAME = "@presswow/factory";
const NPM_REGISTRY = "https://registry.npmjs.org";
const EXPECTED_LOGIN_ARGS = ["login", "--auth-type=web", `--registry=${NPM_REGISTRY}`];
const EXPECTED_PUBLISH_ARGS = ["publish", "--access", "public", "--ignore-scripts", "--auth-type=web", `--registry=${NPM_REGISTRY}`];
const EXPECTED_LOGOUT_ARGS = ["logout", `--registry=${NPM_REGISTRY}`];
const UNSET_NPM_ENV_KEYS = [
  "npm_config_offline",
  "NPM_CONFIG_OFFLINE",
  "npm_config_userconfig",
  "npm_config_registry",
  "npm_config_browser",
  "NPM_CONFIG_BROWSER",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
];
const POISONED_NPM_ENV = {
  npm_config_offline: "true",
  NPM_CONFIG_OFFLINE: "true",
  npm_config_userconfig: "/tmp/poisoned-lower-npmrc",
  NPM_CONFIG_USERCONFIG: "/tmp/poisoned-upper-npmrc",
  npm_config_registry: "https://poisoned-lower.example.test",
  NPM_CONFIG_REGISTRY: "https://poisoned-upper.example.test",
  npm_config_browser: "true",
  NPM_CONFIG_BROWSER: "true",
  NPM_TOKEN: "poisoned-npm-token",
  NODE_AUTH_TOKEN: "poisoned-node-auth-token",
};
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const PATH_DIRS = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);

async function runCmd(cmd, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: "utf8", ...opts });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, encoding: "utf8", env: GIT_ENV })).stdout.trim();
const readLog = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean) : []);
const readJsonLog = (p) => readLog(p).map((line) => JSON.parse(line));
const writeExec = (p, content) => { fs.writeFileSync(p, content); fs.chmodSync(p, 0o755); };
const findInPath = (bin) => PATH_DIRS.map((d) => path.join(d, bin)).find((p) => {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}) ?? null;

function assertEphemeralNpmCalls(calls, tmpDir) {
  assert.ok(calls.length > 0, "expected at least one npm invocation");
  const userconfigPath = calls[0].userconfig.path;
  assert.equal(typeof userconfigPath, "string");
  assert.equal(path.dirname(userconfigPath), tmpDir);
  assert.ok(path.basename(userconfigPath).startsWith("factory-release-npmrc."));
  for (const call of calls) {
    assert.equal(call.userconfig.path, userconfigPath);
    assert.equal(call.userconfig.mode, "0600");
    assert.equal(call.userconfig.content, "browser=false\n");
    assert.equal(call.env.NPM_CONFIG_USERCONFIG, userconfigPath);
    assert.equal(call.env.NPM_CONFIG_REGISTRY, NPM_REGISTRY);
    for (const key of UNSET_NPM_ENV_KEYS) {
      assert.equal(Object.hasOwn(call.env, key), false, `expected ${key} to be unset during npm ${call.args[0]}`);
    }
  }
  assert.equal(fs.existsSync(userconfigPath), false, "ephemeral NPM_CONFIG_USERCONFIG must be deleted after exit");
  assert.deepEqual(
    fs.readdirSync(tmpDir).filter((name) => name.startsWith("factory-release-npmrc.")),
    [],
    "no leftover factory-release-npmrc files may remain in TMPDIR",
  );
  return userconfigPath;
}

describe("release, deploy, check, and paseo.json scripts", { concurrency: true }, () => {
  let suiteRoot, templateDir, noGhBinDir, ghBinDir, npmStubDir;

  before(async () => {
    suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "factory-release-suite-"));
    templateDir = path.join(suiteRoot, "template");
    noGhBinDir = path.join(suiteRoot, "no-gh-bin");
    ghBinDir = path.join(suiteRoot, "gh-bin");
    npmStubDir = path.join(suiteRoot, "npm-stub-bin");
    const originDir = path.join(templateDir, "origin.git"), repoDir = path.join(templateDir, "repo");

    for (const d of [originDir, path.join(repoDir, "bin"), path.join(repoDir, ".githooks"), noGhBinDir, ghBinDir, npmStubDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    for (const tool of ["bash", "sh", "cat", "chmod", "dirname", "env", "git", "mktemp", "mv", "node", "rm", "tr"]) {
      const resolved = findInPath(tool);
      if (resolved) fs.symlinkSync(resolved, path.join(noGhBinDir, tool));
    }
    writeExec(path.join(ghBinDir, "gh"), `#!/usr/bin/env bash
set -euo pipefail
[[ -n "\${TEST_GH_LOG:-}" ]] && (IFS=$'\\t'; printf '%s\\n' "$*") >> "$TEST_GH_LOG"
echo "unexpected gh invocation: $*" >&2
exit 1
`);
    writeExec(path.join(npmStubDir, "npm"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const cmd = args[0] ?? "";
const userconfig = process.env.NPM_CONFIG_USERCONFIG ?? null;
let mode = null;
let content = null;
if (userconfig && fs.existsSync(userconfig)) {
  mode = (fs.statSync(userconfig).mode & 0o777).toString(8).padStart(4, "0");
  content = fs.readFileSync(userconfig, "utf8");
}
const env = {};
for (const key of [
  "npm_config_offline",
  "NPM_CONFIG_OFFLINE",
  "npm_config_userconfig",
  "NPM_CONFIG_USERCONFIG",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
  "npm_config_browser",
  "NPM_CONFIG_BROWSER",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
]) {
  if (Object.hasOwn(process.env, key)) env[key] = process.env[key];
}
if (process.env.TEST_NPM_LOG) {
  fs.appendFileSync(process.env.TEST_NPM_LOG, JSON.stringify({ args, env, userconfig: { path: userconfig, mode, content } }) + "\\n");
}
if (cmd === "login" && process.env.TEST_FAIL_NPM_LOGIN === "1") {
  console.error("stub npm login failed");
  process.exit(1);
}
if (cmd === "publish" && process.env.TEST_FAIL_NPM_PUBLISH === "1") {
  console.error("stub npm publish failed");
  process.exit(1);
}
if (cmd === "logout" && process.env.TEST_FAIL_NPM_LOGOUT === "1") {
  console.error("stub npm logout failed");
  process.exit(1);
}
`);

    await Promise.all([git(originDir, "init", "--bare", "-b", "main"), git(repoDir, "init", "-b", "main")]);
    fs.appendFileSync(
      path.join(repoDir, ".git/config"),
      `\n[user]\n\tname = Test Maintainer\n\temail = maintainer@example.com\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[core]\n\thooksPath = .githooks\n[remote "origin"]\n\turl = ../origin.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    );
    for (const rel of ["bin/release", "bin/deploy", ".githooks/pre-push"]) {
      const dest = path.join(repoDir, rel);
      fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
      fs.chmodSync(dest, 0o755);
    }
    writeExec(path.join(repoDir, "bin/check"), `#!/usr/bin/env bash
set -euo pipefail
[[ -n "\${TEST_CHECK_LOG:-}" ]] && echo "offline=\${npm_config_offline:-}" >> "$TEST_CHECK_LOG"
[[ "\${TEST_FAIL_CHECK:-0}" == 1 ]] && { echo "stub check failed" >&2; exit 1; }
[[ "\${TEST_SKIP_STAMP:-0}" == 1 ]] && exit 0
gdir="$(git rev-parse --git-dir)"
if [[ -z "$(git status --porcelain)" ]]; then
  git rev-parse HEAD > "$gdir/check-passed.$$" && mv "$gdir/check-passed.$$" "$gdir/check-passed"
else
  rm -f "$gdir/check-passed"
fi
`);

    const pkg = {
      name: PACKAGE_NAME,
      version: "1.0.0",
      license: "MIT",
      repository: { type: "git", url: `git+https://github.com/${REPO_SLUG}.git` },
      publishConfig: { access: "public" },
    };
    fs.writeFileSync(path.join(repoDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    fs.writeFileSync(
      path.join(repoDir, "package-lock.json"),
      `${JSON.stringify({ name: pkg.name, version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: pkg.name, version: "1.0.0", license: "MIT" } } }, null, 2)}\n`,
    );

    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "Initial commit");
    fs.writeFileSync(path.join(repoDir, ".git/check-passed"), `${await git(repoDir, "rev-parse", "HEAD")}\n`);
    await git(repoDir, "push", "-u", "origin", "main");
    fs.rmSync(path.join(repoDir, ".git/check-passed"), { force: true });
  });

  after(() => fs.rmSync(suiteRoot, { recursive: true, force: true }));

  function makeSandbox({ hideGh = false, version } = {}) {
    const root = fs.mkdtempSync(path.join(suiteRoot, "sb-"));
    fs.cpSync(templateDir, root, { recursive: true });
    const repoDir = path.join(root, "repo"), originDir = path.join(root, "origin.git");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir);
    const checkLog = path.join(root, "check.log"), ghLog = path.join(root, "gh.tsv"), npmLog = path.join(root, "npm.jsonl");
    if (version) {
      for (const f of ["package.json", "package-lock.json"]) {
        const p = path.join(repoDir, f);
        fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll('"1.0.0"', JSON.stringify(version)));
      }
    }
    const env = {
      ...GIT_ENV,
      PATH: hideGh ? `${npmStubDir}:${noGhBinDir}` : `${npmStubDir}:${ghBinDir}:${process.env.PATH}`,
      TMPDIR: tmpDir,
      TEST_CHECK_LOG: checkLog,
      TEST_GH_LOG: ghLog,
      TEST_NPM_LOG: npmLog,
    };
    return {
      root, repoDir, originDir, tmpDir, checkLog, ghLog, npmLog, env,
      run: (script, args = [], extraEnv = {}) => runCmd(script, args, { cwd: repoDir, env: { ...env, ...extraEnv } }),
      git: (...args) => git(repoDir, ...args),
      origin: (...args) => git(originDir, ...args),
    };
  }

  async function advanceOrigin(sb) {
    const peerDir = path.join(sb.root, "peer");
    fs.cpSync(sb.repoDir, peerDir, { recursive: true });
    fs.writeFileSync(path.join(peerDir, "remote-only.txt"), "pushed elsewhere\n");
    await git(peerDir, "add", "remote-only.txt");
    await git(peerDir, "commit", "-m", "Remote advance");
    await git(peerDir, "-c", "core.hooksPath=/dev/null", "push", "origin", "main");
  }

  test("repository has no .github directory or GitHub Actions workflows", () => {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, ".github")), false, ".github directory must not exist");
  });

  test("paseo.json wires dev, check, deploy, merge, and an executable dry-run-safe release command", async () => {
    const paseo = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "paseo.json"), "utf8"));
    for (const key of ["dev", "check", "deploy", "merge", "release"]) {
      const cmd = paseo.scripts?.[key]?.command;
      assert.equal(typeof cmd, "string", `missing scripts.${key}.command`);
      const script = cmd.trim().split(/\s+/)[0].replace(/^\.\//, "");
      assert.equal(script, `bin/${key}`);
      const abs = path.join(REPO_ROOT, script);
      assert.ok(fs.existsSync(abs) && (fs.statSync(abs).mode & 0o111) !== 0);
    }
    const tokens = paseo.scripts.release.command.trim().split(/\s+/);
    assert.ok(tokens.includes("--dry-run"));
    const sb = makeSandbox({ hideGh: true });
    const headBefore = await sb.git("rev-parse", "HEAD");
    const res = await sb.run(`./${tokens[0].replace(/^\.\//, "")}`, tokens.slice(1));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await sb.git("rev-parse", "HEAD"), headBefore);
    assert.equal(await sb.origin("tag", "--list"), "");
    assert.equal(readJsonLog(sb.npmLog).length, 0);
  });

  test("bin/release validates arguments, stable semver format, and multi-digit semver ordering", async () => {
    const sb = makeSandbox({ version: "1.10.0" });
    const badArgs = [
      [""], ["--dry-run", "", "patch"], ["--dry-run", "patch", "minor"], ["--bogus"],
      ["--dry-run", "v1.10.1"], ["--dry-run", "1.10.1-alpha.1"], ["--dry-run", "1.10.1+build.1"],
      ["--dry-run", "01.10.1"], ["--dry-run", "1.2.0"],
    ];
    const [help, empty, dryMissing, upgrade, ...bad] = await Promise.all([
      sb.run("./bin/release", ["--help"]),
      sb.run("./bin/release", []),
      sb.run("./bin/release", ["--dry-run"]),
      sb.run("./bin/release", ["--dry-run", "1.11.0"]),
      ...badArgs.map((args) => sb.run("./bin/release", args)),
    ]);
    assert.deepEqual([help.status, empty.status, dryMissing.status, upgrade.status], [0, 2, 2, 0]);
    for (const res of bad) assert.ok(res.status !== 0 && res.stderr.trim().length > 0);
    assert.equal(readJsonLog(sb.npmLog).length, 0);
  });

  test("bin/release --dry-run calculates patch, security, minor, major, and same-version targets offline without mutating git, manifests, or invoking npm", async () => {
    const sb = makeSandbox({ hideGh: true });
    await sb.git("checkout", "-b", "feat/dry-run-check");
    const headBefore = await sb.git("rev-parse", "HEAD");
    const cases = [["patch", "1.0.1"], ["security", "1.0.1"], ["minor", "1.1.0"], ["major", "2.0.0"], ["1.0.0", "1.0.0"]];
    const failLog = path.join(sb.root, "check-fail.log");

    const [dryFail, ...results] = await Promise.all([
      sb.run("./bin/release", ["--dry-run", "patch"], { TEST_CHECK_LOG: failLog, TEST_FAIL_CHECK: "1" }),
      ...cases.map(async ([arg, expected]) => {
        const log = path.join(sb.root, `check-${arg}.log`);
        return { arg, expected, log, res: await sb.run("./bin/release", ["--dry-run", arg], { TEST_CHECK_LOG: log }) };
      }),
    ]);

    assert.notEqual(dryFail.status, 0);
    assert.deepEqual(readLog(failLog), ["offline=true"]);
    for (const { arg, expected, log, res } of results) {
      assert.equal(res.status, 0, `dry-run ${arg} failed: ${res.stderr}`);
      assert.ok(res.stdout.includes(PACKAGE_NAME) && res.stdout.includes(expected) && res.stdout.includes(`v${expected}`));
      assert.match(res.stdout, /ephemeral web auth/i);
      assert.deepEqual(readLog(log), ["offline=true"]);
    }
    assert.equal(await sb.git("rev-parse", "HEAD"), headBefore);
    assert.equal(await sb.git("tag", "--list"), "");
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.repoDir, "package.json"), "utf8")).version, "1.0.0");
    assert.equal(readJsonLog(sb.npmLog).length, 0);
    assert.equal(readLog(sb.ghLog).length, 0);
  });

  test("bin/release enforces clean synced main (including unfetched remote commits), rejects duplicate local or remote tags, and aborts if ls-remote fails", async () => {
    const realGit = findInPath("git");
    const guards = [
      { arg: "patch", err: /main/i, setup: (sb) => sb.git("checkout", "-b", "feat/not-main") },
      { arg: "patch", err: /clean/i, setup: (sb) => fs.writeFileSync(path.join(sb.repoDir, "dirty.tmp"), "dirty\n") },
      { arg: "patch", err: /clean/i, setup: async (sb) => { fs.writeFileSync(path.join(sb.repoDir, "dirty.tmp"), "dirty\n"); await sb.git("add", "dirty.tmp"); } },
      { arg: "1.0.0", err: /already exists/i, allowTag: true, setup: (sb) => sb.git("tag", "-a", "v1.0.0", "-m", "local") },
      { arg: "1.0.0", err: /already exists/i, allowTag: true, setup: async (sb) => sb.origin("update-ref", "refs/tags/v1.0.0", await sb.git("rev-parse", "HEAD")) },
      { arg: "patch", err: /origin\/main/i, setup: async (sb) => { fs.writeFileSync(path.join(sb.repoDir, "extra.txt"), "ahead\n"); await sb.git("add", "extra.txt"); await sb.git("commit", "-m", "ahead"); } },
      { arg: "patch", err: /origin\/main/i, setup: (sb) => advanceOrigin(sb) },
      {
        arg: "1.0.0",
        setup: (sb) => {
          const wrap = path.join(sb.root, "fail-ls-remote");
          fs.mkdirSync(wrap);
          writeExec(path.join(wrap, "git"), `#!/usr/bin/env bash\n[[ "\${1:-}" == ls-remote ]] && exit 128\nexec ${JSON.stringify(realGit)} "$@"\n`);
          return { PATH: `${wrap}:${sb.env.PATH}` };
        },
      },
    ];
    await Promise.all(guards.map(async ({ arg, err, allowTag, setup }) => {
      const sb = makeSandbox();
      const extraEnv = (await setup(sb)) ?? {};
      const headAfterSetup = await sb.git("rev-parse", "HEAD");
      const res = await sb.run("./bin/release", [arg], extraEnv);
      assert.notEqual(res.status, 0);
      if (err) assert.match(res.stderr, err);
      assert.equal(await sb.git("rev-parse", "HEAD"), headAfterSetup);
      assert.equal(readJsonLog(sb.npmLog).length, 0);
      if (!allowTag) {
        assert.equal(await sb.git("tag", "--list"), "");
        assert.equal(await sb.origin("tag", "--list"), "");
      }
    }));
  });

  test("bin/release tags, pushes, and publishes the current version via ephemeral npm web auth without an extra bump commit or gh", async () => {
    const sb = makeSandbox({ hideGh: true });
    const headBefore = await sb.git("rev-parse", "HEAD");
    const res = await sb.run("./bin/release", ["1.0.0"], POISONED_NPM_ENV);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes(`Published ${PACKAGE_NAME}@1.0.0 to npm and pushed main and v1.0.0.`));
    assert.ok(res.stdout.includes(`paseo plugin add npm:${PACKAGE_NAME}@1.0.0`));
    assert.doesNotMatch(res.stdout, /actions\/workflows|release\.yml/i);
    assert.equal(await sb.git("rev-parse", "HEAD"), headBefore);
    assert.equal(await sb.origin("rev-parse", "refs/tags/v1.0.0^{commit}"), headBefore);
    assert.equal(await sb.origin("cat-file", "-t", "refs/tags/v1.0.0"), "tag");
    assert.deepEqual(readLog(sb.checkLog), ["offline=true"]);

    const npmCalls = readJsonLog(sb.npmLog);
    assert.deepEqual(npmCalls.map((c) => c.args), [EXPECTED_LOGIN_ARGS, EXPECTED_PUBLISH_ARGS, EXPECTED_LOGOUT_ARGS]);
    assertEphemeralNpmCalls(npmCalls, sb.tmpDir);
  });

  test("bin/release bumps patch, security, minor, major, and explicit X.Y.Z versions across both manifests and publishes via ephemeral npm web auth without gh", async () => {
    const cases = [
      ["patch", "1.0.1", "Release v1.0.1"],
      ["security", "1.0.1", "Security release v1.0.1"],
      ["minor", "1.1.0", "Release v1.1.0"],
      ["major", "2.0.0", "Release v2.0.0"],
      ["1.2.0", "1.2.0", "Release v1.2.0"],
    ];
    await Promise.all(cases.map(async ([arg, version, title]) => {
      const sb = makeSandbox({ hideGh: true });
      const res = await sb.run("./bin/release", [arg], POISONED_NPM_ENV);
      assert.equal(res.status, 0, `${arg} failed: ${res.stderr}`);
      const head = await sb.git("rev-parse", "HEAD");
      assert.equal(await sb.git("log", "-1", "--pretty=%s"), title);
      assert.deepEqual((await sb.git("diff-tree", "--no-commit-id", "--name-only", "-r", head)).split("\n").sort(), ["package-lock.json", "package.json"]);
      const pkg = JSON.parse(fs.readFileSync(path.join(sb.repoDir, "package.json"), "utf8"));
      const lock = JSON.parse(fs.readFileSync(path.join(sb.repoDir, "package-lock.json"), "utf8"));
      assert.deepEqual([pkg.version, lock.version, lock.packages[""].version], [version, version, version]);
      assert.equal(await sb.origin("rev-parse", "refs/heads/main"), head);
      assert.equal(await sb.origin("rev-parse", `refs/tags/v${version}^{commit}`), head);
      assert.equal(await sb.origin("cat-file", "-t", `refs/tags/v${version}`), "tag");
      assert.ok(res.stdout.includes(`Published ${PACKAGE_NAME}@${version} to npm and pushed main and v${version}.`));
      assert.ok(res.stdout.includes(`paseo plugin add npm:${PACKAGE_NAME}@${version}`));

      const npmCalls = readJsonLog(sb.npmLog);
      assert.deepEqual(npmCalls.map((c) => c.args), [EXPECTED_LOGIN_ARGS, EXPECTED_PUBLISH_ARGS, EXPECTED_LOGOUT_ARGS]);
      assertEphemeralNpmCalls(npmCalls, sb.tmpDir);
      assert.equal(readLog(sb.ghLog).length, 0);
    }));
  });

  test("bin/release prevents partial remote updates on check failure, pre-push rejection, or remote tag rejection (atomic push), cleans up local tags, and never invokes npm", async () => {
    const [checkFail, noStamp, atomicReject] = [makeSandbox(), makeSandbox(), makeSandbox()];
    const [originCheck, originNoStamp, originAtomic] = await Promise.all(
      [checkFail, noStamp, atomicReject].map((sb) => sb.origin("rev-parse", "refs/heads/main")),
    );
    writeExec(
      path.join(atomicReject.originDir, "hooks/pre-receive"),
      `#!/usr/bin/env bash\nwhile read -r _ _ ref; do [[ "$ref" == refs/tags/* ]] && { echo "rejecting tag $ref" >&2; exit 1; }; done\n`,
    );
    const results = await Promise.all([
      checkFail.run("./bin/release", ["patch"], { TEST_FAIL_CHECK: "1" }),
      noStamp.run("./bin/release", ["patch"], { TEST_SKIP_STAMP: "1" }),
      atomicReject.run("./bin/release", ["patch"]),
    ]);
    for (const [res, sb, orig] of [[results[0], checkFail, originCheck], [results[1], noStamp, originNoStamp], [results[2], atomicReject, originAtomic]]) {
      assert.notEqual(res.status, 0);
      assert.equal(await sb.git("tag", "--list"), "");
      assert.equal(await sb.origin("tag", "--list"), "");
      assert.equal(await sb.origin("rev-parse", "refs/heads/main"), orig);
      assert.equal(readJsonLog(sb.npmLog).length, 0);
    }
    assert.equal(await checkFail.git("status", "--porcelain"), "");
  });

  test("bin/release handles npm login, publish, and logout failures while cleaning up ephemeral NPM_CONFIG_USERCONFIG and printing recovery instructions", async () => {
    const [publishFail, loginFail, logoutFail] = [
      makeSandbox({ hideGh: true }),
      makeSandbox({ hideGh: true }),
      makeSandbox({ hideGh: true }),
    ];
    const [publishRes, loginRes, logoutRes] = await Promise.all([
      publishFail.run("./bin/release", ["1.0.0"], { ...POISONED_NPM_ENV, TEST_FAIL_NPM_PUBLISH: "1" }),
      loginFail.run("./bin/release", ["1.0.0"], { ...POISONED_NPM_ENV, TEST_FAIL_NPM_LOGIN: "1" }),
      logoutFail.run("./bin/release", ["1.0.0"], { ...POISONED_NPM_ENV, TEST_FAIL_NPM_LOGOUT: "1" }),
    ]);

    assert.notEqual(publishRes.status, 0);
    assert.match(publishRes.stderr, /npm publish failed/i);
    assert.match(publishRes.stderr, /NPM_CONFIG_USERCONFIG/);
    assert.ok(publishRes.stderr.includes(`npm login --auth-type=web --registry=${NPM_REGISTRY}`));
    assert.ok(publishRes.stderr.includes(`npm publish --access public --ignore-scripts --auth-type=web --registry=${NPM_REGISTRY}`));
    assert.ok(publishRes.stderr.includes(`npm logout --registry=${NPM_REGISTRY}`));
    const publishCalls = readJsonLog(publishFail.npmLog);
    assert.deepEqual(publishCalls.map((c) => c.args), [EXPECTED_LOGIN_ARGS, EXPECTED_PUBLISH_ARGS, EXPECTED_LOGOUT_ARGS]);
    assertEphemeralNpmCalls(publishCalls, publishFail.tmpDir);

    assert.notEqual(loginRes.status, 0);
    assert.match(loginRes.stderr, /npm login failed/i);
    assert.match(loginRes.stderr, /NPM_CONFIG_USERCONFIG/);
    const loginCalls = readJsonLog(loginFail.npmLog);
    assert.deepEqual(loginCalls.map((c) => c.args), [EXPECTED_LOGIN_ARGS]);
    assertEphemeralNpmCalls(loginCalls, loginFail.tmpDir);

    assert.equal(logoutRes.status, 0, logoutRes.stderr);
    assert.match(logoutRes.stderr, /warning: npm logout failed/i);
    const logoutCalls = readJsonLog(logoutFail.npmLog);
    assert.deepEqual(logoutCalls.map((c) => c.args), [EXPECTED_LOGIN_ARGS, EXPECTED_PUBLISH_ARGS, EXPECTED_LOGOUT_ARGS]);
    assertEphemeralNpmCalls(logoutCalls, logoutFail.tmpDir);
  });

  test("bin/deploy works without gh, validates arguments, supports --dry-run offline checks, enforces clean synced main, adapts tag guidance, and references npm:@presswow/factory without GitHub Actions", async () => {
    const failGuards = [
      { setup: (sb) => fs.writeFileSync(path.join(sb.repoDir, "dirty.tmp"), "dirty\n") },
      { extraEnv: { TEST_FAIL_CHECK: "1" } },
      { setup: async (sb) => { fs.writeFileSync(path.join(sb.repoDir, "ahead.txt"), "ahead\n"); await sb.git("add", "ahead.txt"); await sb.git("commit", "-m", "ahead"); } },
      { setup: (sb) => advanceOrigin(sb), err: /origin\/main/i },
    ];
    await Promise.all([
      (async () => {
        const sb = makeSandbox({ hideGh: true });
        const headBefore = await sb.git("rev-parse", "HEAD");
        const [help, bogus, emptyArg] = await Promise.all([sb.run("./bin/deploy", ["--help"]), sb.run("./bin/deploy", ["--bogus"]), sb.run("./bin/deploy", [""])]);
        assert.deepEqual([help.status, bogus.status, emptyArg.status], [0, 2, 2]);
        await sb.git("checkout", "-b", "feat/deploy-test");
        assert.notEqual((await sb.run("./bin/deploy")).status, 0);
        fs.writeFileSync(path.join(sb.repoDir, "dirty.tmp"), "dirty\n");
        const dry = await sb.run("./bin/deploy", ["--dry-run"]);
        assert.equal(dry.status, 0, dry.stderr);
        assert.ok(dry.stdout.includes(`npm:${PACKAGE_NAME}`) && dry.stdout.includes(`npm:${PACKAGE_NAME}@1.0.0`));
        assert.ok(dry.stdout.includes("github.com/getpaseo/plugins"));
        assert.match(dry.stdout, /ephemeral web auth/i);
        assert.doesNotMatch(dry.stdout, /github actions|actions\/workflows|release\.yml|oidc/i);
        assert.ok(readLog(sb.checkLog).includes("offline=true"));
        assert.equal(await sb.git("rev-parse", "HEAD"), headBefore);
        assert.equal(await sb.origin("tag", "--list"), "");
      })(),
      (async () => {
        const sb = makeSandbox({ hideGh: true });
        const beforeTag = await sb.run("./bin/deploy");
        assert.equal(beforeTag.status, 0, beforeTag.stderr);
        assert.ok(beforeTag.stdout.includes("./bin/release 1.0.0"));
        assert.ok(beforeTag.stdout.includes(`npm:${PACKAGE_NAME}`));
        assert.doesNotMatch(beforeTag.stdout, /github actions|actions\/workflows|release\.yml|oidc/i);
        await sb.git("tag", "-a", "v1.0.0", "-m", "Release v1.0.0");
        const afterTag = await sb.run("./bin/deploy");
        assert.equal(afterTag.status, 0, afterTag.stderr);
        assert.notEqual(afterTag.stdout, beforeTag.stdout);
        assert.ok(afterTag.stdout.includes("Tag v1.0.0 exists"));
        assert.ok(afterTag.stdout.includes("./bin/release major, minor, patch or security"));
        assert.doesNotMatch(afterTag.stdout, /github actions|actions\/workflows|release\.yml|oidc/i);
      })(),
      ...failGuards.map(async ({ setup, extraEnv, err }) => {
        const sb = makeSandbox({ hideGh: true });
        if (setup) await setup(sb);
        const res = await sb.run("./bin/deploy", [], extraEnv);
        assert.notEqual(res.status, 0);
        if (err) assert.match(res.stderr, err);
      }),
    ]);
  });

  test("bin/check rejects tracked files under both .paseo/ and .paseo-factory/ while allowing untracked local files", async () => {
    async function makeCheckSandbox() {
      const repoDir = fs.mkdtempSync(path.join(suiteRoot, "check-sb-"));
      for (const dir of ["bin", ".githooks", "node_modules"]) {
        fs.mkdirSync(path.join(repoDir, dir), { recursive: true });
      }
      for (const rel of ["bin/check", ".githooks/pre-push"]) {
        const dest = path.join(repoDir, rel);
        fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
        fs.chmodSync(dest, 0o755);
      }
      fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n.paseo/\n.paseo-factory/\n");
      fs.writeFileSync(path.join(repoDir, "LICENSE"), "MIT License\n");
      fs.writeFileSync(path.join(repoDir, "package.json"), `${JSON.stringify({ name: PACKAGE_NAME, version: "1.0.0", scripts: {} }, null, 2)}\n`);
      fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}\n");
      for (const jsonFile of ["paseo.json", "paseo-plugin.json", "tsconfig.json", "tsconfig.server.json", "tsconfig.client.json"]) {
        fs.writeFileSync(path.join(repoDir, jsonFile), "{}\n");
      }
      const lockStamp = path.join(repoDir, "node_modules/.package-lock.json");
      fs.writeFileSync(lockStamp, "{}\n");
      const future = new Date(Date.now() + 10_000);
      fs.utimesSync(lockStamp, future, future);

      await git(repoDir, "init", "-b", "main");
      fs.appendFileSync(
        path.join(repoDir, ".git/config"),
        "\n[user]\n\tname = Test Maintainer\n\temail = maintainer@example.com\n[commit]\n\tgpgsign = false\n",
      );
      await git(repoDir, "add", ".");
      await git(repoDir, "commit", "-m", "Initial commit");
      return repoDir;
    }

    const [untrackedRepo, paseoTrackedRepo, factoryTrackedRepo] = await Promise.all([
      makeCheckSandbox(),
      makeCheckSandbox(),
      makeCheckSandbox(),
    ]);

    for (const rel of [".paseo/local.json", ".paseo-factory/local.json"]) {
      const target = path.join(untrackedRepo, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "{}\n");
    }

    fs.mkdirSync(path.join(paseoTrackedRepo, ".paseo"), { recursive: true });
    fs.writeFileSync(path.join(paseoTrackedRepo, ".paseo/state.json"), "{}\n");
    await git(paseoTrackedRepo, "add", "-f", ".paseo/state.json");

    fs.mkdirSync(path.join(factoryTrackedRepo, ".paseo-factory"), { recursive: true });
    fs.writeFileSync(path.join(factoryTrackedRepo, ".paseo-factory/workers.json"), "{}\n");
    await git(factoryTrackedRepo, "add", "-f", ".paseo-factory/workers.json");
    await git(factoryTrackedRepo, "commit", "-m", "Track factory local file");

    const [untrackedRes, paseoRes, factoryRes] = await Promise.all([
      runCmd("./bin/check", [], { cwd: untrackedRepo, env: GIT_ENV }),
      runCmd("./bin/check", [], { cwd: paseoTrackedRepo, env: GIT_ENV }),
      runCmd("./bin/check", [], { cwd: factoryTrackedRepo, env: GIT_ENV }),
    ]);

    assert.equal(untrackedRes.status, 0, `${untrackedRes.stdout}\n${untrackedRes.stderr}`);
    assert.notEqual(paseoRes.status, 0);
    assert.match(paseoRes.stderr, /\.paseo\/ and \.paseo-factory\//);
    assert.ok(paseoRes.stderr.includes(".paseo/state.json"));
    assert.notEqual(factoryRes.status, 0);
    assert.match(factoryRes.stderr, /\.paseo\/ and \.paseo-factory\//);
    assert.ok(factoryRes.stderr.includes(".paseo-factory/workers.json"));
  });
});
