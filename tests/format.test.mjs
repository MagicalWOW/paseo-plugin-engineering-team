import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  normalizeProjectTeamConfig,
  parseEngineerMarkdown as parseCanonicalMarkdown,
  parseProjectTeam,
  parseProviderOptionScalar,
  serializeEngineerMarkdown as serializeCanonicalMarkdown,
  serializeProjectTeam,
} from "../server/engineer-format.mjs";
import {
  parseEngineerMarkdown as parseServerMarkdown,
  serializeEngineerMarkdown as serializeServerMarkdown,
} from "../server/markdown.ts";
import {
  parseEngineerMarkdown as parseCliMarkdown,
  serializeEngineerMarkdown as serializeCliMarkdown,
} from "../scripts/paseo-engineers.mjs";
import { makeEngineer } from "./helpers/mock-paseo.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(
  import.meta.dirname,
  "../scripts/paseo-engineers.mjs",
);

function assertTripleRoundTrip(engineer) {
  const canonicalMd = serializeCanonicalMarkdown(engineer);
  const serverMd = serializeServerMarkdown(engineer);
  const cliMd = serializeCliMarkdown(engineer);

  assert.equal(serverMd, canonicalMd);
  assert.equal(cliMd, canonicalMd);

  assert.deepEqual(parseCanonicalMarkdown(canonicalMd, engineer.slug), engineer);
  assert.deepEqual(parseServerMarkdown(canonicalMd, engineer.slug), engineer);
  assert.deepEqual(parseCliMarkdown(canonicalMd, engineer.slug), engineer);
  return canonicalMd;
}

function assertTripleParse(markdown, fallbackSlug, expected) {
  const fromCanonical = parseCanonicalMarkdown(markdown, fallbackSlug);
  const fromServer = parseServerMarkdown(markdown, fallbackSlug);
  const fromCli = parseCliMarkdown(markdown, fallbackSlug);

  assert.deepEqual(fromCanonical, expected);
  assert.deepEqual(fromServer, expected);
  assert.deepEqual(fromCli, expected);
}

test("fenced code blocks with ``` and ~~~ preserve embedded headings and CommonMark rules", () => {
  const raw = [
    "---",
    "slug: docs-bot",
    "name: Docs Bot",
    "guilds:",
    "  - Docs",
    "modelConfigMode: custom",
    "agentProfileId: \"\"",
    "provider: codex",
    "model: gpt-5.4",
    "modeId: \"\"",
    "thinkingOptionId: \"\"",
    "providerOptions: {}",
    "---",
    "",
    "## Goal",
    "",
    "Before fence.",
    "````md",
    "## Job Description",
    "```bash",
    "echo inside",
    "```",
    "````",
    "After backtick fence.",
    "",
    "## Job Description",
    "",
    "~~~markdown",
    "## What Not to Do",
    "Not a real heading.",
    "~~~",
    "Still job description.",
    "",
    "## When to Call",
    "",
    "```info`with`backtick",
    "## What Not to Do",
    "Real heading because backtick info string cannot open a backtick fence.",
    "",
    "## What Not to Do",
    "",
    "Avoid breaking examples.",
    "",
  ].join("\n");

  const expected = makeEngineer({
    slug: "docs-bot",
    name: "Docs Bot",
    guilds: ["Docs"],
    goal: "Before fence.\n````md\n## Job Description\n```bash\necho inside\n```\n````\nAfter backtick fence.",
    jobDescription: "~~~markdown\n## What Not to Do\nNot a real heading.\n~~~\nStill job description.",
    whenToCall: "```info`with`backtick",
    whatNotToDo: "Real heading because backtick info string cannot open a backtick fence.\n\n\nAvoid breaking examples.",
  });

  assertTripleParse(raw, "docs-bot", expected);
  assertTripleRoundTrip(expected);
});

test("UTF-8 BOM, CRLF, and lone CR line endings parse identically across CLI, server, and canonical", () => {
  const raw = [
    "\uFEFF---",
    "slug: win-agent",
    "name: Windows Agent",
    "guilds: [QA, Ops]",
    "modelConfigMode: custom",
    'agentProfileId: ""',
    "provider: codex",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    "providerOptions: {}",
    "---",
    "",
    "## Goal",
    "Handle CRLF cleanly.\rSecond line with CR.",
    "",
    "## Job Description",
    "Normalize line endings.",
    "",
    "## When to Call",
    "Always.",
    "",
    "## What Not to Do",
    "",
  ].join("\r\n");

  const expected = makeEngineer({
    slug: "win-agent",
    name: "Windows Agent",
    guilds: ["QA", "Ops"],
    goal: "Handle CRLF cleanly.\nSecond line with CR.",
    jobDescription: "Normalize line endings.",
    whenToCall: "Always.",
    whatNotToDo: "",
  });

  assertTripleParse(raw, "win-agent", expected);

  const bomTeamJson = '\uFEFF{\r\n  "version": 1,\r\n  "engineers": { "beta": { "instructions": "B" }, "alpha": { "instructions": "A", "default": true } }\r\n}\r\n';
  assert.deepEqual(parseProjectTeam(bomTeamJson), {
    version: 1,
    engineers: {
      alpha: { instructions: "A", default: true },
      beta: { instructions: "B" },
    },
  });
});

test("inline # comments are stripped outside quotes while preserving # in values and quotes", () => {
  const raw = [
    "---",
    "# leading comment",
    "slug: qa-bot # inline comment",
    'name: "QA #1 Team" # quoted hash kept',
    "guilds:",
    "  # guild comment",
    "  - C# # unspaced hash preserved",
    '  - "Design #2" # quoted guild hash',
    "modelConfigMode: custom # mode comment",
    'agentProfileId: ""',
    "provider: codex # provider note",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    "providerOptions:",
    "  # option comment",
    "  tag: QA#1 # keep unspaced hash",
    '  quoted: "a # b" # keep spaced hash inside quotes',
    "  retries: 3 # count",
    "---",
    "",
    "## Goal",
    "Keep hashes accurate.",
    "",
  ].join("\n");

  const expected = makeEngineer({
    slug: "qa-bot",
    name: "QA #1 Team",
    guilds: ["C#", "Design #2"],
    goal: "Keep hashes accurate.",
    jobDescription: "",
    whenToCall: "",
    whatNotToDo: "",
    providerOptions: {
      quoted: "a # b",
      retries: 3,
      tag: "QA#1",
    },
  });

  assertTripleParse(raw, "qa-bot", expected);
  assertTripleRoundTrip(expected);
});

test("trailing ATX # hashes and mixed heading spacing/case parse cleanly", () => {
  const raw = [
    "---",
    "slug: atx-agent",
    "name: ATX Agent",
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
    "## Goal ##",
    "Goal text.",
    "",
    "##   job   DESCRIPTION ####   ",
    "Job text.",
    "",
    "## WHEN TO CALL #",
    "Call text.",
    "",
    "## What Not to Do ##",
    "Avoid text.",
    "",
  ].join("\n");

  const expected = makeEngineer({
    slug: "atx-agent",
    name: "ATX Agent",
    guilds: [],
    goal: "Goal text.",
    jobDescription: "Job text.",
    whenToCall: "Call text.",
    whatNotToDo: "Avoid text.",
  });

  assertTripleParse(raw, "atx-agent", expected);
});

test("empty providerOptions values parse as null and round-trip distinctly from string 'null' and ''", () => {
  const blockRaw = [
    "---",
    "slug: opt-agent",
    "name: Opt Agent",
    "guilds: []",
    "modelConfigMode: custom",
    'agentProfileId: ""',
    "provider: codex",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    "providerOptions:",
    "  empty:",
    "  empty_str: \"\"",
    "  literal_null: \"null\"",
    "  null_val: null",
    "  tilde_val: ~",
    "---",
    "",
    "## Goal",
    "Test null options.",
    "",
  ].join("\n");

  const expected = makeEngineer({
    slug: "opt-agent",
    name: "Opt Agent",
    guilds: [],
    goal: "Test null options.",
    jobDescription: "",
    whenToCall: "",
    whatNotToDo: "",
    providerOptions: {
      empty: null,
      empty_str: "",
      literal_null: "null",
      null_val: null,
      tilde_val: null,
    },
  });

  assertTripleParse(blockRaw, "opt-agent", expected);
  assertTripleRoundTrip(expected);

  const inlineRaw = blockRaw.replace(
    /providerOptions:[\s\S]*?---/,
    "providerOptions: { a: , b: null, c: ~, d: \"\" }\n---",
  );
  const parsedInline = parseCanonicalMarkdown(inlineRaw, "opt-agent");
  assert.deepEqual(parsedInline.providerOptions, {
    a: null,
    b: null,
    c: null,
    d: "",
  });
});

test("foo:bar values are quoted on serialize and accepted unquoted on parse", () => {
  const eng = makeEngineer({
    slug: "colon-agent",
    name: "Colon: Agent",
    guilds: ["foo:bar", "a: b"],
    model: "http://example.com/model",
    providerOptions: {
      endpoint: "http://example.com:8080",
      pair: "foo:bar",
      spaced: "a: b",
    },
  });

  const md = assertTripleRoundTrip(eng);
  assert.match(md, /pair: "foo:bar"/);
  assert.match(md, /spaced: "a: b"/);
  assert.match(md, /endpoint: "http:\/\/example\.com:8080"/);
  assert.match(md, /model: "http:\/\/example\.com\/model"/);

  const unquoted = [
    "---",
    "slug: colon-agent",
    "name: ColonAgent",
    "guilds:",
    "  - foo:bar",
    "modelConfigMode: custom",
    'agentProfileId: ""',
    "provider: codex",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    "providerOptions:",
    "  pair: foo:bar",
    "---",
    "",
  ].join("\n");
  const parsed = parseCanonicalMarkdown(unquoted, "colon-agent");
  assert.deepEqual(parsed.guilds, ["foo:bar"]);
  assert.equal(parsed.providerOptions.pair, "foo:bar");
});

test("@- and +-prefixed scalars, reserved YAML words, radix numbers, and whitespace are quoted for YAML 1.2 validity", () => {
  const eng = makeEngineer({
    slug: "yaml-scalars",
    name: "@lead +ops",
    guilds: ["@design", "+fast", "-flag", "true", "null", "0x10"],
    goal: "Stay YAML-valid.",
    providerOptions: {
      atVal: "@lead",
      boolWord: "true",
      dashes: "---",
      dots: "...",
      hex: "0x10",
      oct: "0o755",
      bin: "0b1010",
      infWord: ".inf",
      nanWord: ".nan",
      noWord: "no",
      offWord: "off",
      onWord: "on",
      padded: " lead ",
      plusNum: "+1",
      plusWord: "+fast",
      minusWord: "-flag",
      tilde: "~",
      yesWord: "yes",
    },
  });

  const md = assertTripleRoundTrip(eng);
  assert.match(md, /name: "@lead \+ops"/);
  assert.match(md, /atVal: "@lead"/);
  assert.match(md, /plusNum: "\+1"/);
  assert.match(md, /plusWord: "\+fast"/);
  assert.match(md, /minusWord: "-flag"/);
  assert.match(md, /hex: "0x10"/);
  assert.match(md, /oct: "0o755"/);
  assert.match(md, /bin: "0b1010"/);
  assert.match(md, /boolWord: "true"/);
  assert.match(md, /yesWord: "yes"/);
  assert.match(md, /noWord: "no"/);
  assert.match(md, /onWord: "on"/);
  assert.match(md, /offWord: "off"/);
  assert.match(md, /infWord: "\.inf"/);
  assert.match(md, /nanWord: "\.nan"/);
  assert.match(md, /tilde: "~"/);
  assert.match(md, /dashes: "---"/);
  assert.match(md, /dots: "\.\.\."/);
  assert.match(md, /padded: " lead "/);
});

test("scientific notation parses to finite numbers, keeps quoted strings, and rejects overflow", () => {
  assert.equal(parseProviderOptionScalar("1e5"), 100000);
  assert.equal(parseProviderOptionScalar("2.5e-3"), 0.0025);
  assert.equal(parseProviderOptionScalar("-1.2E+4"), -12000);
  assert.equal(parseProviderOptionScalar(".5e2"), 50);
  assert.equal(parseProviderOptionScalar('"1e5"'), "1e5");
  assert.throws(() => parseProviderOptionScalar("1e999"), /Non-finite/);

  const eng = makeEngineer({
    slug: "sci-agent",
    name: "Sci Agent",
    providerOptions: {
      big: 100000,
      small: 0.0025,
      strSci: "1e5",
    },
  });
  const md = assertTripleRoundTrip(eng);
  assert.match(md, /strSci: "1e5"/);
});

test("providerOptions and .paseo/engineers.json serialize deterministically with sorted keys and single default", () => {
  const engA = makeEngineer({
    providerOptions: { z: 1, a: 2, M: 3, b: 4 },
  });
  const engB = makeEngineer({
    providerOptions: { b: 4, M: 3, z: 1, a: 2 },
  });

  const mdA = serializeCanonicalMarkdown(engA);
  const mdB = serializeCanonicalMarkdown(engB);
  assert.equal(mdA, mdB);
  const keyOrder = [
    mdA.indexOf("  M: 3"),
    mdA.indexOf("  a: 2"),
    mdA.indexOf("  b: 4"),
    mdA.indexOf("  z: 1"),
  ];
  assert.deepEqual(
    keyOrder,
    [...keyOrder].sort((x, y) => x - y),
  );

  const teamA = {
    version: 1,
    engineers: {
      zeta: { instructions: "Z", default: true },
      alpha: { instructions: "A", default: true },
      mid: { instructions: "M" },
    },
  };
  const teamB = {
    version: 1,
    engineers: {
      mid: { instructions: "M" },
      alpha: { instructions: "A", default: true },
      zeta: { instructions: "Z", default: true },
    },
  };

  assert.deepEqual(normalizeProjectTeamConfig(teamA), {
    version: 1,
    engineers: {
      alpha: { instructions: "A", default: true },
      mid: { instructions: "M" },
      zeta: { instructions: "Z" },
    },
  });

  const jsonA = serializeProjectTeam(teamA);
  const jsonB = serializeProjectTeam(teamB);
  assert.equal(jsonA, jsonB);
  assert.equal(jsonA.endsWith("\n"), true);
  assert.ok(jsonA.indexOf('"alpha"') < jsonA.indexOf('"mid"'));
  assert.ok(jsonA.indexOf('"mid"') < jsonA.indexOf('"zeta"'));
});

test("parseEngineerMarkdown, serializeEngineerMarkdown, and project team helpers reject malformed inputs", () => {
  const validFrontmatter = (extra) =>
    ["---", "slug: test-eng", "name: Test Eng", ...extra, "---", ""].join("\n");

  assert.throws(() => parseCanonicalMarkdown(null, "test-eng"), /must be a string/);
  assert.throws(() => parseCanonicalMarkdown("# no frontmatter", "test-eng"), /opening YAML/);
  assert.throws(() => parseCanonicalMarkdown("---\nslug: test-eng\n", "test-eng"), /unterminated YAML/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["  indented: yes"]), "test-eng"), /Unexpected indentation/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["broken line"]), "test-eng"), /Malformed YAML/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["modelConfigMode: invalid"]), "test-eng"), /Invalid modelConfigMode/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["slug: BAD SLUG"]), "test-eng"), /Invalid engineer slug/);
  assert.throws(() => parseCanonicalMarkdown("---\nname: Test\n---\n", "BAD SLUG"), /Invalid fallback engineer slug/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["goal: |"]), "test-eng"), /Unsupported YAML block scalar/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["goal: >"]), "test-eng"), /Unsupported YAML block scalar/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["provider: &anchor"]), "test-eng"), /Unsupported YAML indicator/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["provider: *alias"]), "test-eng"), /Unsupported YAML indicator/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["provider: !tag"]), "test-eng"), /Unsupported YAML indicator/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(['name: "unterminated']), "test-eng"), /Unterminated double-quoted/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["name: 'unterminated"]), "test-eng"), /Unterminated single-quoted/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(['name: "ok" trailing']), "test-eng"), /Unexpected trailing/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["name: 'ok' trailing"]), "test-eng"), /Unexpected trailing/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["guilds: [[nested]]"]), "test-eng"), /Nested collection/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["providerOptions: { nested: [1, 2] }"]), "test-eng"), /Unsupported nested collection/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["providerOptions: { nested: { a: 1 } }"]), "test-eng"), /Unsupported nested collection value in providerOptions/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(['providerOptions: {"nested":{"a":1}}']), "test-eng"), /Invalid providerOptions value/);
  assert.throws(() => parseCanonicalMarkdown(validFrontmatter(["providerOptions:", "  a: 1", "    b: 2"]), "test-eng"), /misaligned indentation/);

  assert.throws(() => serializeCanonicalMarkdown(makeEngineer({ name: "   " })), /cannot be empty/);
  assert.throws(() => serializeCanonicalMarkdown(makeEngineer({ modelConfigMode: "bogus" })), /Invalid modelConfigMode/);
  assert.throws(() => serializeCanonicalMarkdown(makeEngineer({ providerOptions: { bad: NaN } })), /Invalid providerOptions value/);
  assert.throws(() => serializeCanonicalMarkdown(makeEngineer({ providerOptions: { bad: Infinity } })), /Invalid providerOptions value/);
  assert.throws(() => serializeCanonicalMarkdown(makeEngineer({ providerOptions: { nested: { a: 1 } } })), /Invalid providerOptions value/);

  assert.throws(() => parseProjectTeam("{bad json"), /Invalid JSON/);
  assert.throws(() => parseProjectTeam("[]"), /must be a JSON object/);
  assert.throws(() => parseProjectTeam('{"version":2,"engineers":{}}'), /Unsupported project team config version/);
  assert.throws(() => parseProjectTeam('{"version":1,"engineers":[]}'), /"engineers" field must be an object/);
  assert.throws(() => parseProjectTeam('{"version":1,"engineers":{"BAD SLUG":{"instructions":""}}}'), /Invalid engineer slug/);
  assert.throws(() => parseProjectTeam('{"version":1,"engineers":{"ok":"nope"}}'), /Invalid assignment entry/);
  assert.throws(() => parseProjectTeam('{"version":1,"engineers":{"ok":{"instructions":123}}}'), /Invalid "instructions"/);
  assert.throws(() => parseProjectTeam('{"version":1,"engineers":{"ok":{"default":"yes"}}}'), /Invalid "default"/);
});

test("symlink launch smoke test resolves canonical engineer-format.mjs cleanly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-engineers-symlink-test-"));
  const linkDir = path.join(root, "bin");
  const symlinkPath = path.join(linkDir, "paseo-engineers");
  const engineersDir = path.join(root, "engineers");
  const env = {
    ...process.env,
    PASEO_ENGINEERS_DIR: engineersDir,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
  };

  try {
    await execFileAsync("mkdir", ["-p", linkDir]);
    await symlink(CLI_PATH, symlinkPath);

    // Launch via node <symlink>
    const createdNode = await execFileAsync(
      process.execPath,
      [symlinkPath, "create", "--name", "SymLink Dev", "--provider", "codex", "--set-option", "tag=@ops", "--json"],
      { cwd: root, env },
    );
    assert.equal(JSON.parse(createdNode.stdout).slug, "symlink-dev");

    // Launch directly via shebang on symlink
    const listedDirect = await execFileAsync(symlinkPath, ["list", "--json"], {
      cwd: root,
      env,
    });
    const listed = JSON.parse(listedDirect.stdout);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].providerOptions.tag, "@ops");

    const diskContent = await readFile(path.join(engineersDir, "symlink-dev.md"), "utf8");
    assert.match(diskContent, /tag: "@ops"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("successCriteria round-trips multi-line content and fenced headings in canonical order", () => {
  const eng = makeEngineer({
    slug: "criteria-bot",
    name: "Criteria Bot",
    guilds: ["QA"],
    goal: "Ship verifiable changes.",
    jobDescription: [
      "Own checks.",
      "```md",
      "## Success Criteria",
      "Fake criteria inside backtick fence.",
      "```",
      "~~~markdown",
      "## When to Call",
      "Fake heading inside tilde fence.",
      "~~~",
    ].join("\n"),
    successCriteria: [
      "- All tests pass.",
      "",
      "````md",
      "## When to Call",
      "```bash",
      "echo nested",
      "```",
      "## Success Criteria",
      "````",
      "",
      "~~~markdown",
      "## What Not to Do",
      "Fake section inside tilde fence.",
      "~~~",
      "- Zero regressions.",
    ].join("\n"),
    whenToCall: "After code edits.",
    whatNotToDo: "Do not skip checks.",
  });

  const md = assertTripleRoundTrip(eng);
  const jobIdx = md.indexOf("## Job Description");
  const scIdx = md.indexOf("## Success Criteria");
  const callIdx = md.indexOf("## When to Call");
  assert.ok(jobIdx !== -1 && scIdx !== -1 && callIdx !== -1);
  assert.ok(jobIdx < scIdx && scIdx < callIdx);

  // CommonMark rule: backtick info string containing a backtick does not open a fence.
  const nonFenceRaw = [
    "---",
    "slug: criteria-nonfence",
    "name: Criteria Nonfence",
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
    "## Job Description",
    "",
    "```info`bad",
    "## Success Criteria",
    "",
    "Real criteria after non-fence line.",
    "",
  ].join("\n");

  const expectedNonFence = makeEngineer({
    slug: "criteria-nonfence",
    name: "Criteria Nonfence",
    guilds: [],
    goal: "",
    jobDescription: "```info`bad",
    successCriteria: "Real criteria after non-fence line.",
    whenToCall: "",
    whatNotToDo: "",
  });
  assertTripleParse(nonFenceRaw, "criteria-nonfence", expectedNonFence);
});

test("successCriteria matches mixed-case ATX headings and omits empty section with zero legacy churn", () => {
  const mixedCaseRaw = [
    "---",
    "slug: mixed-sc",
    "name: Mixed SC",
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
    "## Goal",
    "",
    "Verify parsing.",
    "",
    "##   sUcCeSs   CRITERIA ###   ",
    "",
    "Pass every regression check.",
    "",
    "## When to Call",
    "",
    "Always.",
    "",
  ].join("\n");

  const expectedMixed = makeEngineer({
    slug: "mixed-sc",
    name: "Mixed SC",
    guilds: [],
    goal: "Verify parsing.",
    jobDescription: "",
    successCriteria: "Pass every regression check.",
    whenToCall: "Always.",
    whatNotToDo: "",
  });
  assertTripleParse(mixedCaseRaw, "mixed-sc", expectedMixed);

  // Legacy .md document without ## Success Criteria round-trips byte-for-byte with no churn.
  const legacyMd = [
    "---",
    "slug: legacy-eng",
    "name: Legacy Eng",
    "guilds:",
    "  - Core",
    "modelConfigMode: custom",
    'agentProfileId: ""',
    "provider: codex",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    "providerOptions: {}",
    "---",
    "",
    "## Goal",
    "",
    "Keep old files stable.",
    "",
    "## Job Description",
    "",
    "Maintain backend.",
    "",
    "## When to Call",
    "",
    "Backend changes.",
    "",
    "## What Not to Do",
    "",
    "Avoid unnecessary churn.",
    "",
  ].join("\n");

  const expectedLegacy = makeEngineer({
    slug: "legacy-eng",
    name: "Legacy Eng",
    guilds: ["Core"],
    goal: "Keep old files stable.",
    jobDescription: "Maintain backend.",
    successCriteria: "",
    whenToCall: "Backend changes.",
    whatNotToDo: "Avoid unnecessary churn.",
  });
  assertTripleParse(legacyMd, "legacy-eng", expectedLegacy);

  assert.equal(serializeCanonicalMarkdown(expectedLegacy), legacyMd);
  assert.equal(serializeServerMarkdown(expectedLegacy), legacyMd);
  assert.equal(serializeCliMarkdown(expectedLegacy), legacyMd);
  assert.equal(legacyMd.includes("## Success Criteria"), false);

  // Whitespace-only and undefined successCriteria omit ## Success Criteria on serialize.
  for (const blank of ["  \n\t  ", undefined]) {
    const eng = makeEngineer({
      slug: "blank-sc",
      name: "Blank SC",
      successCriteria: blank,
    });
    const canonical = serializeCanonicalMarkdown(eng);
    assert.equal(serializeServerMarkdown(eng), canonical);
    assert.equal(serializeCliMarkdown(eng), canonical);
    assert.equal(canonical.includes("## Success Criteria"), false);
    assert.equal(parseCanonicalMarkdown(canonical, "blank-sc").successCriteria, "");
    assert.equal(parseServerMarkdown(canonical, "blank-sc").successCriteria, "");
    assert.equal(parseCliMarkdown(canonical, "blank-sc").successCriteria, "");
  }
});

test("legacy Engineer Markdown and .paseo/engineers.json omit absent memory/skills boolean flags without churn", () => {
  const legacyMd = [
    "---",
    "slug: old-eng",
    "name: Old Eng",
    "guilds:",
    "  - Core",
    "modelConfigMode: custom",
    'agentProfileId: ""',
    "provider: codex",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    "providerOptions: {}",
    "---",
    "",
    "## Goal",
    "",
    "Keep legacy format.",
    "",
    "## Job Description",
    "",
    "Maintain systems.",
    "",
    "## When to Call",
    "",
    "Always.",
    "",
    "## What Not to Do",
    "",
  ].join("\n");

  for (const [label, parseFn] of [
    ["canonical", parseCanonicalMarkdown],
    ["server", parseServerMarkdown],
    ["cli", parseCliMarkdown],
  ]) {
    const parsed = parseFn(legacyMd, "old-eng");
    assert.equal("globalMemoryEnabled" in parsed, false, `${label} should omit globalMemoryEnabled`);
    assert.equal("globalSkillsEnabled" in parsed, false, `${label} should omit globalSkillsEnabled`);
    assert.equal(serializeCanonicalMarkdown(parsed), legacyMd);
    assert.equal(serializeServerMarkdown(parsed), legacyMd);
    assert.equal(serializeCliMarkdown(parsed), legacyMd);
  }

  const legacyTeamJson = '{\n  "version": 1,\n  "engineers": {\n    "alpha": {\n      "instructions": "Keep old shape.",\n      "default": true\n    },\n    "beta": {\n      "instructions": "Second"\n    }\n  }\n}\n';
  const parsedTeam = parseProjectTeam(legacyTeamJson);
  for (const slug of ["alpha", "beta"]) {
    assert.equal("projectMemoryEnabled" in parsedTeam.engineers[slug], false);
    assert.equal("muteGlobalMemory" in parsedTeam.engineers[slug], false);
    assert.equal("projectSkillsEnabled" in parsedTeam.engineers[slug], false);
  }
  assert.equal(serializeProjectTeam(parsedTeam), legacyTeamJson);
});

test("all 5 memory/skills boolean flags round-trip across Markdown and .paseo/engineers.json preserving explicit false", () => {
  const cases = [
    { globalMemoryEnabled: true, globalSkillsEnabled: true },
    { globalMemoryEnabled: false, globalSkillsEnabled: false },
    { globalMemoryEnabled: true },
    { globalSkillsEnabled: false },
  ];

  for (const flags of cases) {
    const eng = makeEngineer({ slug: "flag-eng", name: "Flag Eng", ...flags });
    const md = assertTripleRoundTrip(eng);
    if (flags.globalMemoryEnabled === false) {
      assert.match(md, /^globalMemoryEnabled: false$/m);
    } else if (flags.globalMemoryEnabled === true) {
      assert.match(md, /^globalMemoryEnabled: true$/m);
    } else {
      assert.doesNotMatch(md, /^globalMemoryEnabled:/m);
    }
    if (flags.globalSkillsEnabled === false) {
      assert.match(md, /^globalSkillsEnabled: false$/m);
    } else if (flags.globalSkillsEnabled === true) {
      assert.match(md, /^globalSkillsEnabled: true$/m);
    } else {
      assert.doesNotMatch(md, /^globalSkillsEnabled:/m);
    }
  }

  const teamConfig = {
    version: 1,
    engineers: {
      alpha: {
        instructions: "All true",
        default: true,
        projectMemoryEnabled: true,
        muteGlobalMemory: true,
        projectSkillsEnabled: true,
      },
      beta: {
        instructions: "All explicit false",
        projectMemoryEnabled: false,
        muteGlobalMemory: false,
        projectSkillsEnabled: false,
      },
      gamma: {
        instructions: "Mixed",
        projectMemoryEnabled: true,
        projectSkillsEnabled: false,
      },
    },
  };

  const serialized = serializeProjectTeam(teamConfig);
  const parsed = parseProjectTeam(serialized);
  assert.deepEqual(parsed, teamConfig);
  assert.equal(parsed.engineers.beta.projectMemoryEnabled, false);
  assert.equal(parsed.engineers.beta.muteGlobalMemory, false);
  assert.equal(parsed.engineers.beta.projectSkillsEnabled, false);
  assert.equal("muteGlobalMemory" in parsed.engineers.gamma, false);
});

test("malformed memory/skills booleans and _shared engineer slug are rejected", () => {
  const validFrontmatter = (extra) =>
    ["---", "slug: bool-eng", "name: Bool Eng", ...extra, "---", ""].join("\n");

  for (const badLine of [
    'globalMemoryEnabled: "true"',
    'globalMemoryEnabled: "false"',
    "globalMemoryEnabled: yes",
    "globalMemoryEnabled: 1",
    'globalMemoryEnabled: ""',
    "globalSkillsEnabled: no",
    'globalSkillsEnabled: "false"',
  ]) {
    assert.throws(
      () => parseCanonicalMarkdown(validFrontmatter([badLine]), "bool-eng"),
      /Invalid boolean value/,
      `Expected rejection for ${badLine}`,
    );
    assert.throws(
      () => parseServerMarkdown(validFrontmatter([badLine]), "bool-eng"),
      /Invalid boolean value/,
    );
    assert.throws(
      () => parseCliMarkdown(validFrontmatter([badLine]), "bool-eng"),
      /Invalid boolean value/,
    );
  }

  for (const badVal of ["true", 1, null]) {
    assert.throws(
      () => serializeCanonicalMarkdown(makeEngineer({ globalMemoryEnabled: badVal })),
      /Invalid "globalMemoryEnabled" flag/,
    );
    assert.throws(
      () => serializeCanonicalMarkdown(makeEngineer({ globalSkillsEnabled: badVal })),
      /Invalid "globalSkillsEnabled" flag/,
    );
  }

  for (const field of ["projectMemoryEnabled", "muteGlobalMemory", "projectSkillsEnabled"]) {
    for (const badVal of ["true", "false", 1, null]) {
      const json = JSON.stringify({
        version: 1,
        engineers: { alpha: { instructions: "", [field]: badVal } },
      });
      assert.throws(() => parseProjectTeam(json), new RegExp(`Invalid "${field}" flag`));
      assert.throws(
        () => normalizeProjectTeamConfig(JSON.parse(json)),
        new RegExp(`Invalid "${field}" flag`),
      );
    }
  }

  assert.throws(
    () => parseCanonicalMarkdown("---\nslug: _shared\nname: Shared\n---\n", "_shared"),
    /Invalid engineer slug/,
  );
  assert.throws(
    () => parseProjectTeam('{"version":1,"engineers":{"_shared":{"instructions":""}}}'),
    /Invalid engineer slug/,
  );
});

test("examples/dev-team ships 9 portable role markdown files matching engineers.json", async () => {
  const exampleDir = path.resolve(import.meta.dirname, "../examples/dev-team");
  const engineersDir = path.join(exampleDir, "engineers");
  const files = (await readdir(engineersDir)).filter((name) => name.endsWith(".md")).sort();
  assert.equal(files.length, 9);

  const slugs = [];
  for (const file of files) {
    const stem = file.slice(0, -3);
    const raw = await readFile(path.join(engineersDir, file), "utf8");
    const parsed = parseCanonicalMarkdown(raw, stem);
    assert.equal(parsed.slug, stem);
    assert.ok(parsed.name.trim().length > 0, `${file} must define a name`);
    assert.ok(parsed.guilds.length > 0, `${file} must define at least one guild`);
    assert.ok(parsed.goal.trim().length > 0, `${file} must define a goal`);
    assert.ok(parsed.jobDescription.trim().length > 0, `${file} must define a job description`);
    assert.equal(parsed.modelConfigMode, "custom", `${file} must use custom mode`);
    assert.equal(parsed.agentProfileId, "", `${file} must not pin an agentProfileId`);
    assert.equal(parsed.provider, "", `${file} must not pin a provider`);
    assert.equal(parsed.model, "", `${file} must not pin a model`);
    assert.equal(parsed.modeId, "", `${file} must not pin a modeId`);
    assert.equal(parsed.thinkingOptionId, "", `${file} must not pin a thinkingOptionId`);
    assert.deepEqual(parsed.providerOptions, {}, `${file} must not pin providerOptions`);
    assert.equal(parsed.globalMemoryEnabled, undefined, `${file} must leave globalMemoryEnabled unset`);
    assert.equal(parsed.globalSkillsEnabled, undefined, `${file} must leave globalSkillsEnabled unset`);
    slugs.push(parsed.slug);
  }

  const team = parseProjectTeam(await readFile(path.join(exampleDir, "engineers.json"), "utf8"));
  assert.equal(team.version, 1);
  assert.deepEqual(Object.keys(team.engineers).sort(), slugs.sort());
  for (const [slug, cfg] of Object.entries(team.engineers)) {
    assert.ok(cfg.instructions.trim().length > 0, `engineers.json entry "${slug}" needs instructions`);
  }
  const defaults = Object.entries(team.engineers)
    .filter(([, cfg]) => cfg.default === true)
    .map(([slug]) => slug);
  assert.deepEqual(defaults, ["dev-orchestrator"]);
});
