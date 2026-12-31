import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_SLUG = "PressWOW/paseo-plugin-engineering-team";
const PACKAGE_NAME = "@presswow/paseo-engineers";

function scanUnquoted(s, onChar) {
  let q = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) { if (ch === "\\" && q === '"') i += 1; else if (ch === q) q = null; }
    else if (ch === "'" || ch === '"') q = ch;
    else if (onChar(ch, i) === false) return i;
  }
  return -1;
}

const stripComment = (line) => {
  const i = scanUnquoted(line, (ch, idx) => !(ch === "#" && (idx === 0 || /\s/.test(line[idx - 1]))));
  return (i < 0 ? line : line.slice(0, i)).trimEnd();
};
const stripComments = (text) => text.split(/\r?\n/).map(stripComment).join("\n");

function splitFlow(inner) {
  const out = [];
  let start = 0;
  scanUnquoted(inner, (ch, i) => { if (ch === ",") { out.push(inner.slice(start, i).trim()); start = i + 1; } });
  const tail = inner.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitKv(s) {
  const i = scanUnquoted(s, (ch, idx) => !(ch === ":" && (idx + 1 === s.length || /\s/.test(s[idx + 1]))));
  if (i < 0) return null;
  const k = s.slice(0, i).trim();
  const quoted = (k.startsWith("'") && k.endsWith("'")) || (k.startsWith('"') && k.endsWith('"'));
  return [String(quoted ? parseScalar(k) : k), s.slice(i + 1).trim()];
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true" || s === "false") return s === "true";
  if (s === "null" || s === "~") return null;
  if (s === "{}") return {};
  if (s.startsWith("{") && s.endsWith("}")) {
    return Object.fromEntries(splitFlow(s.slice(1, -1)).map(splitKv).filter(Boolean).map(([k, v]) => [k, parseScalar(v)]));
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith('"') && s.endsWith('"')) return JSON.parse(s);
  if (s.startsWith("[") && s.endsWith("]")) return splitFlow(s.slice(1, -1)).map(parseScalar);
  return s;
}

function parseWorkflowYaml(text) {
  const lines = text.split(/\r?\n/).map((raw) => ({ raw, indent: raw.search(/\S|$/), content: stripComment(raw).trim() }));
  const skip = (i) => { while (i < lines.length && !lines[i].content) i += 1; return i; };
  const readVal = (rest, i, parentIndent, minChild) => {
    if (/^[|>][+-]?$/.test(rest)) {
      const body = [];
      let blockIndent = null;
      for (; i < lines.length && (!lines[i].raw.trim() || lines[i].indent > parentIndent); i += 1) {
        if (!lines[i].raw.trim()) { body.push(""); continue; }
        blockIndent ??= lines[i].indent;
        body.push(lines[i].raw.slice(blockIndent));
      }
      return [`${body.join("\n").replace(/\n+$/, "")}\n`, i];
    }
    return rest === "" ? parseNode(i, minChild) : [parseScalar(rest), i];
  };
  const parseMap = (i, base, obj = {}) => {
    for (; (i = skip(i)) < lines.length && lines[i].indent === base;) {
      const kv = splitKv(lines[i].content);
      if (!kv) break;
      [obj[kv[0]], i] = readVal(kv[1], i + 1, base, base + 1);
    }
    return [obj, i];
  };
  const parseNode = (i, minIndent) => {
    i = skip(i);
    if (i >= lines.length || lines[i].indent < minIndent) return [null, i];
    const base = lines[i].indent;
    if (lines[i].content !== "-" && !lines[i].content.startsWith("- ")) return parseMap(i, base);
    const arr = [];
    for (; (i = skip(i)) < lines.length && lines[i].indent === base && (lines[i].content === "-" || lines[i].content.startsWith("- "));) {
      const item = lines[i].content.slice(1).trim(), kv = item ? splitKv(item) : null;
      let val;
      if (!item) [val, i] = parseNode(i + 1, base + 1);
      else if (kv) {
        const obj = {};
        [obj[kv[0]], i] = readVal(kv[1], i + 1, base, base + 3);
        const next = skip(i);
        [val, i] = parseMap(i, next < lines.length && lines[next].indent >= base + 2 ? lines[next].indent : base + 2, obj);
      } else { val = parseScalar(item); i += 1; }
      arr.push(val);
    }
    return [arr, i];
  };
  return parseNode(0, 0)[0];
}

// GitHub Actions default Linux bash runner executes with `bash -eo pipefail` (without `-u`).
async function runActionsBash(script, cwd, env) {
  try {
    const { stdout, stderr } = await execFileAsync("bash", ["-eo", "pipefail", "-c", script], { cwd, env, encoding: "utf8" });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const flagVal = (argv, flag) => {
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

describe("GitHub Actions automated release workflow", { concurrency: true }, () => {
  const workflowPath = path.join(REPO_ROOT, ".github/workflows/release.yml");

  test("configures a sole tag-triggered OIDC npm publish workflow with minimal permissions, SHA-pinned actions, repo guard, and zero secrets", async (t) => {
    assert.deepEqual(fs.readdirSync(path.join(REPO_ROOT, ".github/workflows")).sort(), ["release.yml"]);
    const rawYaml = fs.readFileSync(workflowPath, "utf8");
    const wf = parseWorkflowYaml(rawYaml);
    assert.deepEqual(wf.on, { push: { tags: ["v[0-9]+.[0-9]+.[0-9]+"] } });
    assert.deepEqual(wf.permissions, {});
    assert.doesNotMatch(rawYaml, /\bNPM_TOKEN\b|\bNODE_AUTH_TOKEN\b|\bsecrets\s*[.[]|\btoJSON\s*\(\s*secrets\b/);
    assert.deepEqual(Object.keys(wf.jobs ?? {}).sort(), ["publish", "release"]);

    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (typeof step.uses !== "string") continue;
        assert.match(step.uses, /^[^@]+@[0-9a-f]{40}$/, `${name} action "${step.uses}" must be SHA-pinned`);
        if (step.uses.startsWith("actions/checkout@")) assert.equal(step.with?.["persist-credentials"], false);
      }
    }

    const pub = wf.jobs.publish;
    assert.deepEqual(pub.permissions, { contents: "read", "id-token": "write" });
    assert.equal(typeof pub.environment === "string" ? pub.environment : pub.environment?.name, "npm-release");
    const guard = String(pub.if ?? "").trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    assert.equal(guard.includes("||"), false);
    const clauses = guard.split("&&").map((c) => c.trim().replace(/^\((.*)\)$/, "$1").trim());
    assert.ok(clauses.includes(`github.repository == '${REPO_SLUG}'`) || clauses.includes(`github.repository == "${REPO_SLUG}"`));
    assert.ok(clauses.includes("!github.event.deleted"));

    const checkoutIdx = pub.steps.findIndex((s) => s.uses?.startsWith("actions/checkout@"));
    const nodeIdx = pub.steps.findIndex((s) => s.uses?.startsWith("actions/setup-node@"));
    assert.ok(checkoutIdx >= 0 && nodeIdx >= 0);
    const setupNode = pub.steps[nodeIdx].with ?? {};
    assert.equal(setupNode["registry-url"], "https://registry.npmjs.org");
    assert.equal(setupNode["package-manager-cache"], false);
    assert.ok(Number.parseInt(String(setupNode["node-version"] ?? ""), 10) >= 24);

    const publishIndices = pub.steps.flatMap((s, i) => (typeof s.run === "string" && /\bnpm\s+publish\b/.test(stripComments(s.run)) ? [i] : []));
    assert.equal(publishIndices.length, 1);
    const publishStep = pub.steps[publishIndices[0]];
    assert.ok(publishStep["continue-on-error"] !== true && publishStep.if === undefined);
    const publishLine = stripComments(publishStep.run).split("\n").find((l) => /\bnpm\s+publish\b/.test(l));
    assert.ok(publishLine && !/--dry-run\b/.test(publishLine));
    for (const flag of [/--access(?:=|\s+)public\b/, /--provenance\b/, /--ignore-scripts\b/]) assert.match(publishLine, flag);

    const verifyIdx = pub.steps.findIndex((s) => typeof s.run === "string" && s.run.includes("package.json") && s.run.includes("GITHUB_REF"));
    assert.ok(verifyIdx > checkoutIdx && verifyIdx > nodeIdx && verifyIdx < publishIndices[0]);
    const verifyStep = pub.steps[verifyIdx];
    assert.ok(verifyStep["continue-on-error"] !== true && verifyStep.if === undefined);

    const { version } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-eng-wf-verify-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const fx = (id, data) => {
      const dir = path.join(tmp, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(data));
      return dir;
    };
    const cases = [
      [REPO_ROOT, `refs/tags/v${version}`, true, "matching stable tag"],
      [REPO_ROOT, "refs/tags/v999.0.0", false, "mismatched tag"],
      [REPO_ROOT, `refs/tags/${version}`, false, "missing v prefix"],
      [REPO_ROOT, "refs/heads/main", false, "branch ref"],
      [REPO_ROOT, "", false, "empty GITHUB_REF"],
      [REPO_ROOT, undefined, false, "unset GITHUB_REF"],
      [fx("no-name", { version }), `refs/tags/v${version}`, false, "missing package name"],
      [fx("wrong-name", { name: "@other/paseo-engineers", version }), `refs/tags/v${version}`, false, "wrong package name"],
      [fx("wrong-pkg-in-scope", { name: "@presswow/other-package", version }), `refs/tags/v${version}`, false, "wrong package under presswow scope"],
      [fx("unscoped", { name: "paseo-engineers", version }), `refs/tags/v${version}`, false, "unscoped package name"],
      [fx("no-ver", { name: PACKAGE_NAME }), "refs/tags/vundefined", false, "missing version"],
      ...["1.0.0-alpha.1", "1.0.0+build.1", "01.0.0", "1.00.0", "1.0.01"].map((v, i) => [
        fx(`bad-ver-${i}`, { name: PACKAGE_NAME, version: v }), `refs/tags/v${v}`, false, `bad version ${v}`,
      ]),
    ];

    const baseEnv = { ...process.env, ...(pub.env ?? {}), ...(verifyStep.env ?? {}) };
    await Promise.all(cases.map(async ([cwd, ref, shouldPass, label]) => {
      const env = { ...baseEnv };
      if (ref === undefined) delete env.GITHUB_REF; else env.GITHUB_REF = ref;
      const res = await runActionsBash(verifyStep.run, cwd, env);
      assert.equal(res.status === 0, shouldPass, `identity check unexpected result for ${label}: ${res.stderr}`);
    }));
  });

  test("creates the GitHub Release idempotently in a separate least-privilege job after publish", async (t) => {
    const rel = parseWorkflowYaml(fs.readFileSync(workflowPath, "utf8")).jobs.release;
    assert.deepEqual(Array.isArray(rel.needs) ? rel.needs : [rel.needs], ["publish"]);
    assert.ok(rel.if === undefined || /^(?:\$\{\{\s*)?success\(\)(?:\s*\}\})?$/.test(String(rel.if).trim()));
    assert.deepEqual(rel.permissions, { contents: "write" });
    assert.equal(rel.environment, undefined);
    assert.ok(rel.steps.every((s) => typeof s.run !== "string" || !/\bnpm\s+publish\b/.test(s.run)));

    const step = rel.steps.find((s) => typeof s.run === "string" && /\bgh\s+release\b/.test(s.run));
    assert.ok(step && step["continue-on-error"] !== true && step.if === undefined);
    const stepEnv = { ...(rel.env ?? {}), ...(step.env ?? {}) };
    const tokenVar = ["GH_TOKEN", "GITHUB_TOKEN"].find((k) => stepEnv[k] === "${{ github.token }}");
    assert.ok(tokenVar);

    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-eng-wf-release-"));
    t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
    const fakeGh = path.join(sandbox, "gh");
    fs.writeFileSync(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
[[ -n "\${GH_TOKEN:-}" || -n "\${GITHUB_TOKEN:-}" ]] || exit 1
(IFS=$'\\t'; printf '%s\\n' "$*") >> "$TEST_GH_LOG"
case "$1 $2" in
  "release view") [[ "\${TEST_RELEASE_EXISTS:-0}" == 1 ]] ;;
  "release create") [[ "\${TEST_CREATE_FAIL:-0}" != 1 ]] ;;
  *) exit 1 ;;
esac
`);
    fs.chmodSync(fakeGh, 0o755);

    const runCase = async (name, extra) => {
      const log = path.join(sandbox, `${name}.tsv`);
      const env = { ...process.env, PATH: `${sandbox}:${process.env.PATH}`, GITHUB_REF_NAME: "v1.2.3", GITHUB_REPOSITORY: REPO_SLUG, TEST_GH_LOG: log, ...extra };
      delete env.GH_TOKEN; delete env.GITHUB_TOKEN; env[tokenVar] = "test-token";
      const res = await runActionsBash(step.run, sandbox, env);
      return { ...res, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => l.split("\t")) : [] };
    };

    const [created, existing, failed] = await Promise.all([
      runCase("missing", { TEST_RELEASE_EXISTS: "0" }),
      runCase("exists", { TEST_RELEASE_EXISTS: "1" }),
      runCase("fail", { TEST_RELEASE_EXISTS: "0", TEST_CREATE_FAIL: "1" }),
    ]);

    assert.equal(created.status, 0, created.stderr);
    assert.equal(created.calls.length, 2);
    assert.deepEqual(created.calls[0].slice(0, 3), ["release", "view", "v1.2.3"]);
    assert.equal(flagVal(created.calls[0], "--repo"), REPO_SLUG);
    assert.deepEqual(created.calls[1].slice(0, 3), ["release", "create", "v1.2.3"]);
    assert.equal(flagVal(created.calls[1], "--repo"), REPO_SLUG);
    assert.ok(created.calls[1].includes("--verify-tag") && created.calls[1].includes("--generate-notes"));
    assert.equal(created.calls[1].includes("--draft") || created.calls[1].includes("--prerelease"), false);

    assert.equal(existing.status, 0, existing.stderr);
    assert.equal(existing.calls.length, 1);
    assert.deepEqual(existing.calls[0].slice(0, 3), ["release", "view", "v1.2.3"]);

    assert.notEqual(failed.status, 0);
    assert.equal(failed.calls.length, 2);
  });
});
