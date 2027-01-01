import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  WORKER_SLUG_REGEX,
  normalizeProjectWorkforceConfig,
  normalizeTeams,
  parseProjectWorkforce,
  parseProviderOptionScalar,
  parseWorkerMarkdown as parseCanonicalMarkdown,
  serializeProjectWorkforce,
  serializeWorkerMarkdown as serializeCanonicalMarkdown,
  slugify,
  validateProviderOptions,
} from "../server/worker-format.mjs";
import {
  parseWorkerMarkdown as parseServerMarkdown,
  serializeWorkerMarkdown as serializeServerMarkdown,
} from "../server/markdown.ts";
import {
  parseWorkerMarkdown as parseCliMarkdown,
  serializeWorkerMarkdown as serializeCliMarkdown,
} from "../scripts/factory.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../scripts/factory.mjs");

const PARSERS = [
  ["canonical", parseCanonicalMarkdown],
  ["server", parseServerMarkdown],
  ["cli", parseCliMarkdown],
];
const SERIALIZERS = [
  serializeCanonicalMarkdown,
  serializeServerMarkdown,
  serializeCliMarkdown,
];

function makeWorker(overrides = {}) {
  return {
    slug: "frontenddev",
    name: "FrontendDev",
    teams: ["UX"],
    goal: "Build UI.",
    jobDescription: "Own frontend.",
    successCriteria: "",
    whenToCall: "UI work.",
    whatNotToDo: "",
    modelConfigMode: "custom",
    agentProfileId: "",
    provider: "codex",
    model: "gpt-5.4",
    modeId: "",
    thinkingOptionId: "",
    providerOptions: {},
    ...overrides,
    ...(overrides.teams ? { teams: [...overrides.teams] } : {}),
    ...(overrides.providerOptions
      ? { providerOptions: { ...overrides.providerOptions } }
      : {}),
  };
}

function buildMd({
  slug,
  name,
  teams = "[]",
  providerOptions = ["providerOptions: {}"],
  body = [],
  eol = "\n",
  prefix = "",
}) {
  const teamLines = Array.isArray(teams)
    ? ["teams:", ...teams.map((t) => `  - ${t}`)]
    : [`teams: ${teams}`];
  const lines = [
    `${prefix}---`,
    `slug: ${slug}`,
    `name: ${name}`,
    ...teamLines,
    "modelConfigMode: custom",
    'agentProfileId: ""',
    "provider: codex",
    "model: gpt-5.4",
    'modeId: ""',
    'thinkingOptionId: ""',
    ...providerOptions,
    "---",
    "",
    ...body,
  ];
  return `${lines.join(eol)}${eol}`;
}

function minimalFrontmatter(slug, name, extra = []) {
  return ["---", `slug: ${slug}`, `name: ${name}`, ...extra, "---", ""].join("\n");
}

function assertTripleRoundTrip(worker) {
  const canonicalMd = serializeCanonicalMarkdown(worker);
  for (const serialize of SERIALIZERS.slice(1)) {
    assert.equal(serialize(worker), canonicalMd);
  }
  for (const [, parse] of PARSERS) {
    assert.deepEqual(parse(canonicalMd, worker.slug), worker);
  }
  return canonicalMd;
}

function assertTripleParse(markdown, fallbackSlug, expected) {
  for (const [, parse] of PARSERS) {
    assert.deepEqual(parse(markdown, fallbackSlug), expected);
  }
}

test("canonical worker-format helpers validate slugs, teams, and providerOptions", () => {
  assert.equal(WORKER_SLUG_REGEX.test("frontend-dev_1"), true);
  assert.equal(WORKER_SLUG_REGEX.test("_shared"), false);
  assert.equal(WORKER_SLUG_REGEX.test("Bad Slug"), false);

  assert.equal(slugify("  Frontend Dev! #1 "), "frontend-dev-1");
  assert.equal(slugify("___"), "");

  assert.deepEqual(normalizeTeams([" UX ", "FrontendDev", "ux", "", "frontenddev", "QA"]), [
    "UX",
    "FrontendDev",
    "QA",
  ]);

  assert.deepEqual(validateProviderOptions({ z: 1, a: true, m: null, b: "ok" }), {
    a: true,
    b: "ok",
    m: null,
    z: 1,
  });
  assert.throws(() => validateProviderOptions([]), /must be a plain object/);
  assert.throws(() => validateProviderOptions({ "": "x" }), /keys cannot be empty/);
  assert.throws(() => validateProviderOptions({ constructor: 1 }), /Forbidden providerOptions key/);
});

test("fenced code blocks with ``` and ~~~ preserve embedded headings and CommonMark rules", () => {
  const raw = buildMd({
    slug: "docs-bot",
    name: "Docs Bot",
    teams: ["Docs"],
    body: [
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
    ],
  });

  const expected = makeWorker({
    slug: "docs-bot",
    name: "Docs Bot",
    teams: ["Docs"],
    goal: "Before fence.\n````md\n## Job Description\n```bash\necho inside\n```\n````\nAfter backtick fence.",
    jobDescription: "~~~markdown\n## What Not to Do\nNot a real heading.\n~~~\nStill job description.",
    whenToCall: "```info`with`backtick",
    whatNotToDo: "Real heading because backtick info string cannot open a backtick fence.\n\n\nAvoid breaking examples.",
  });

  assertTripleParse(raw, "docs-bot", expected);
  assertTripleRoundTrip(expected);
});

test("UTF-8 BOM, CRLF, and lone CR line endings parse identically across CLI, server, and canonical", () => {
  const raw = buildMd({
    prefix: "\uFEFF",
    eol: "\r\n",
    slug: "win-agent",
    name: "Windows Agent",
    teams: "[QA, Ops]",
    body: [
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
    ],
  });

  assertTripleParse(
    raw,
    "win-agent",
    makeWorker({
      slug: "win-agent",
      name: "Windows Agent",
      teams: ["QA", "Ops"],
      goal: "Handle CRLF cleanly.\nSecond line with CR.",
      jobDescription: "Normalize line endings.",
      whenToCall: "Always.",
      whatNotToDo: "",
    }),
  );

  const bomWorkforceJson =
    '\uFEFF{\r\n  "version": 1,\r\n  "workers": { "beta": { "extra": "B" }, "alpha": { "extra": "A", "default": true } }\r\n}\r\n';
  assert.deepEqual(parseProjectWorkforce(bomWorkforceJson), {
    version: 1,
    workers: {
      alpha: { default: true },
      beta: {},
    },
  });
  // Unknown keys on worker entries are ignored on read and omitted on serialize.
  assert.equal(serializeProjectWorkforce(parseProjectWorkforce(bomWorkforceJson)).includes("extra"), false);
  const mixedExtra = JSON.stringify({
    version: 1,
    workers: {
      a: { extra: "Line 1\nLine 2", default: true },
      b: { extra: "" },
      c: { extra: null },
      d: { extra: 123 },
    },
  });
  const parsedMixed = parseProjectWorkforce(mixedExtra);
  assert.deepEqual(parsedMixed, {
    version: 1,
    workers: { a: { default: true }, b: {}, c: {}, d: {} },
  });
  assert.equal(serializeProjectWorkforce(parsedMixed).includes("extra"), false);
});

test("inline # comments are stripped outside quotes while preserving # in values and quotes", () => {
  const raw = [
    "---",
    "# leading comment",
    "slug: qa-bot # inline comment",
    'name: "QA #1 Team" # quoted hash kept',
    "teams:",
    "  # team comment",
    "  - C# # unspaced hash preserved",
    '  - "Design #2" # quoted team hash',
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

  const expected = makeWorker({
    slug: "qa-bot",
    name: "QA #1 Team",
    teams: ["C#", "Design #2"],
    goal: "Keep hashes accurate.",
    jobDescription: "",
    whenToCall: "",
    whatNotToDo: "",
    providerOptions: { quoted: "a # b", retries: 3, tag: "QA#1" },
  });

  assertTripleParse(raw, "qa-bot", expected);
  assertTripleRoundTrip(expected);
});

test("trailing ATX # hashes and mixed heading spacing/case parse cleanly", () => {
  const raw = buildMd({
    slug: "atx-agent",
    name: "ATX Agent",
    body: [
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
    ],
  });

  assertTripleParse(
    raw,
    "atx-agent",
    makeWorker({
      slug: "atx-agent",
      name: "ATX Agent",
      teams: [],
      goal: "Goal text.",
      jobDescription: "Job text.",
      whenToCall: "Call text.",
      whatNotToDo: "Avoid text.",
    }),
  );
});

test("empty providerOptions values parse as null and round-trip distinctly from string 'null' and ''", () => {
  const blockRaw = buildMd({
    slug: "opt-agent",
    name: "Opt Agent",
    providerOptions: [
      "providerOptions:",
      "  empty:",
      '  empty_str: ""',
      '  literal_null: "null"',
      "  null_val: null",
      "  tilde_val: ~",
    ],
    body: ["## Goal", "Test null options."],
  });

  const expected = makeWorker({
    slug: "opt-agent",
    name: "Opt Agent",
    teams: [],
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
    'providerOptions: { a: , b: null, c: ~, d: "" }\n---',
  );
  assert.deepEqual(parseCanonicalMarkdown(inlineRaw, "opt-agent").providerOptions, {
    a: null,
    b: null,
    c: null,
    d: "",
  });
});

test("foo:bar values are quoted on serialize and accepted unquoted on parse", () => {
  const worker = makeWorker({
    slug: "colon-agent",
    name: "Colon: Agent",
    teams: ["foo:bar", "a: b"],
    model: "http://example.com/model",
    providerOptions: {
      endpoint: "http://example.com:8080",
      pair: "foo:bar",
      spaced: "a: b",
    },
  });

  const md = assertTripleRoundTrip(worker);
  for (const [k, v] of [
    ["pair", "foo:bar"],
    ["spaced", "a: b"],
    ["endpoint", "http://example.com:8080"],
    ["model", "http://example.com/model"],
  ]) {
    assert.ok(md.includes(`${k}: ${JSON.stringify(v)}`), `Expected quoted ${k}`);
  }

  const unquoted = buildMd({
    slug: "colon-agent",
    name: "ColonAgent",
    teams: ["foo:bar"],
    providerOptions: ["providerOptions:", "  pair: foo:bar"],
  });
  const parsed = parseCanonicalMarkdown(unquoted, "colon-agent");
  assert.deepEqual(parsed.teams, ["foo:bar"]);
  assert.equal(parsed.providerOptions.pair, "foo:bar");
});

test("@- and +-prefixed scalars, reserved YAML words, radix numbers, and whitespace are quoted for YAML 1.2 validity", () => {
  const worker = makeWorker({
    slug: "yaml-scalars",
    name: "@lead +ops",
    teams: ["@design", "+fast", "-flag", "true", "null", "0x10"],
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

  const md = assertTripleRoundTrip(worker);
  for (const [key, value] of [["name", worker.name], ...Object.entries(worker.providerOptions)]) {
    assert.ok(md.includes(`${key}: ${JSON.stringify(value)}`), `Expected quoted ${key}`);
  }
});

test("scientific notation parses to finite numbers, keeps quoted strings, and rejects overflow", () => {
  for (const [input, expected] of [
    ["1e5", 100000],
    ["2.5e-3", 0.0025],
    ["-1.2E+4", -12000],
    [".5e2", 50],
    ['"1e5"', "1e5"],
  ]) {
    assert.equal(parseProviderOptionScalar(input), expected);
  }
  assert.throws(() => parseProviderOptionScalar("1e999"), /Non-finite/);

  const md = assertTripleRoundTrip(
    makeWorker({
      slug: "sci-agent",
      name: "Sci Agent",
      providerOptions: { big: 100000, small: 0.0025, strSci: "1e5" },
    }),
  );
  assert.match(md, /strSci: "1e5"/);
});

test("providerOptions and .paseo-factory/config.json serialize deterministically with sorted keys and single default", () => {
  const mdA = serializeCanonicalMarkdown(makeWorker({ providerOptions: { z: 1, a: 2, M: 3, b: 4 } }));
  const mdB = serializeCanonicalMarkdown(makeWorker({ providerOptions: { b: 4, M: 3, z: 1, a: 2 } }));
  assert.equal(mdA, mdB);
  const keyOrder = ["  M: 3", "  a: 2", "  b: 4", "  z: 1"].map((line) => mdA.indexOf(line));
  assert.deepEqual(keyOrder, [...keyOrder].sort((x, y) => x - y));

  const workforceA = {
    version: 1,
    workers: {
      zeta: { default: true },
      alpha: { default: true },
      mid: {},
    },
  };
  const workforceB = {
    version: 1,
    workers: {
      mid: {},
      alpha: { default: true },
      zeta: { default: true },
    },
  };

  assert.deepEqual(normalizeProjectWorkforceConfig(workforceA), {
    version: 1,
    workers: {
      alpha: { default: true },
      mid: {},
      zeta: {},
    },
  });

  const jsonA = serializeProjectWorkforce(workforceA);
  assert.equal(jsonA, serializeProjectWorkforce(workforceB));
  assert.equal(jsonA.endsWith("\n"), true);
  assert.ok(jsonA.indexOf('"alpha"') < jsonA.indexOf('"mid"'));
  assert.ok(jsonA.indexOf('"mid"') < jsonA.indexOf('"zeta"'));
});

test("parseWorkerMarkdown, serializeWorkerMarkdown, and project workforce helpers reject malformed inputs", () => {
  const fm = (...extra) => minimalFrontmatter("test-worker", "Test Worker", extra);

  const badMarkdownCases = [
    [null, "test-worker", /must be a string/],
    ["# no frontmatter", "test-worker", /opening YAML/],
    ["---\nslug: test-worker\n", "test-worker", /unterminated YAML/],
    [fm("  indented: yes"), "test-worker", /Unexpected indentation/],
    [fm("broken line"), "test-worker", /Malformed YAML/],
    [fm("modelConfigMode: invalid"), "test-worker", /Invalid modelConfigMode/],
    [fm("slug: BAD SLUG"), "test-worker", /Invalid worker slug/],
    ["---\nname: Test\n---\n", "BAD SLUG", /Invalid fallback worker slug/],
    [fm("goal: |"), "test-worker", /Unsupported YAML block scalar/],
    [fm("goal: >"), "test-worker", /Unsupported YAML block scalar/],
    [fm("provider: &anchor"), "test-worker", /Unsupported YAML indicator/],
    [fm("provider: *alias"), "test-worker", /Unsupported YAML indicator/],
    [fm("provider: !tag"), "test-worker", /Unsupported YAML indicator/],
    [fm('name: "unterminated'), "test-worker", /Unterminated double-quoted/],
    [fm("name: 'unterminated"), "test-worker", /Unterminated single-quoted/],
    [fm('name: "ok" trailing'), "test-worker", /Unexpected trailing/],
    [fm("name: 'ok' trailing"), "test-worker", /Unexpected trailing/],
    [fm("teams: [[nested]]"), "test-worker", /Nested collection/],
    [fm("providerOptions: { nested: [1, 2] }"), "test-worker", /Unsupported nested collection/],
    [fm("providerOptions: { nested: { a: 1 } }"), "test-worker", /Unsupported nested collection value in providerOptions/],
    [fm('providerOptions: {"nested":{"a":1}}'), "test-worker", /Invalid providerOptions value/],
    [fm("providerOptions:", "  a: 1", "    b: 2"), "test-worker", /misaligned indentation/],
  ];
  for (const [input, fallback, pattern] of badMarkdownCases) {
    assert.throws(() => parseCanonicalMarkdown(input, fallback), pattern);
  }

  for (const [overrides, pattern] of [
    [{ name: "   " }, /cannot be empty/],
    [{ modelConfigMode: "bogus" }, /Invalid modelConfigMode/],
    [{ providerOptions: { bad: NaN } }, /Invalid providerOptions value/],
    [{ providerOptions: { bad: Infinity } }, /Invalid providerOptions value/],
    [{ providerOptions: { nested: { a: 1 } } }, /Invalid providerOptions value/],
  ]) {
    assert.throws(() => serializeCanonicalMarkdown(makeWorker(overrides)), pattern);
  }

  for (const [json, pattern] of [
    ["{bad json", /Invalid JSON/],
    ["[]", /must be a JSON object/],
    ['{"version":2,"workers":{}}', /Unsupported project workforce config version/],
    ['{"version":1,"workers":[]}', /"workers" field must be an object/],
    ['{"version":1,"workers":{"BAD SLUG":{}}}', /Invalid worker slug/],
    ['{"version":1,"workers":{"ok":"nope"}}', /Invalid assignment entry/],
    ['{"version":1,"workers":{"ok":{"default":"yes"}}}', /Invalid "default"/],
  ]) {
    assert.throws(() => parseProjectWorkforce(json), pattern);
  }
});

test("symlink launch smoke test resolves canonical worker-format.mjs cleanly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-factory-symlink-test-"));
  const linkDir = path.join(root, "bin");
  const symlinkPath = path.join(linkDir, "factory");
  const workersDir = path.join(root, "workers");
  const env = {
    ...process.env,
    PASEO_FACTORY_DIR: workersDir,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
  };

  try {
    await mkdir(linkDir, { recursive: true });
    await symlink(CLI_PATH, symlinkPath);

    // Launch via node <symlink>
    const createdNode = await execFileAsync(
      process.execPath,
      [symlinkPath, "create", "--name", "SymLink Dev", "--provider", "codex", "--set-option", "tag=@ops", "--json"],
      { cwd: root, env },
    );
    assert.equal(JSON.parse(createdNode.stdout).slug, "symlink-dev");

    // Launch directly via shebang on symlink
    const listedDirect = await execFileAsync(symlinkPath, ["list", "--json"], { cwd: root, env });
    const listed = JSON.parse(listedDirect.stdout);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].providerOptions.tag, "@ops");

    const diskContent = await readFile(path.join(workersDir, "symlink-dev.md"), "utf8");
    assert.match(diskContent, /tag: "@ops"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("successCriteria round-trips multi-line content and fenced headings in canonical order", () => {
  const worker = makeWorker({
    slug: "criteria-bot",
    name: "Criteria Bot",
    teams: ["QA"],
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

  const md = assertTripleRoundTrip(worker);
  const [jobIdx, scIdx, callIdx] = ["## Job Description", "## Success Criteria", "## When to Call"].map(
    (heading) => md.indexOf(heading),
  );
  assert.ok(jobIdx !== -1 && jobIdx < scIdx && scIdx < callIdx);

  // CommonMark rule: backtick info string containing a backtick does not open a fence.
  const nonFenceRaw = buildMd({
    slug: "criteria-nonfence",
    name: "Criteria Nonfence",
    body: [
      "## Job Description",
      "",
      "```info`bad",
      "## Success Criteria",
      "",
      "Real criteria after non-fence line.",
    ],
  });

  assertTripleParse(
    nonFenceRaw,
    "criteria-nonfence",
    makeWorker({
      slug: "criteria-nonfence",
      name: "Criteria Nonfence",
      teams: [],
      goal: "",
      jobDescription: "```info`bad",
      successCriteria: "Real criteria after non-fence line.",
      whenToCall: "",
      whatNotToDo: "",
    }),
  );
});

test("successCriteria matches mixed-case ATX headings and omits empty section with zero churn", () => {
  const mixedCaseRaw = buildMd({
    slug: "mixed-sc",
    name: "Mixed SC",
    body: [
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
    ],
  });

  assertTripleParse(
    mixedCaseRaw,
    "mixed-sc",
    makeWorker({
      slug: "mixed-sc",
      name: "Mixed SC",
      teams: [],
      goal: "Verify parsing.",
      jobDescription: "",
      successCriteria: "Pass every regression check.",
      whenToCall: "Always.",
      whatNotToDo: "",
    }),
  );

  // Document without ## Success Criteria round-trips byte-for-byte with no churn.
  const baseMd = buildMd({
    slug: "base-worker",
    name: "Base Worker",
    teams: ["Core"],
    body: [
      "## Goal", "", "Keep files stable.", "",
      "## Job Description", "", "Maintain backend.", "",
      "## When to Call", "", "Backend changes.", "",
      "## What Not to Do", "", "Avoid unnecessary churn.",
    ],
  });

  const expectedBase = makeWorker({
    slug: "base-worker",
    name: "Base Worker",
    teams: ["Core"],
    goal: "Keep files stable.",
    jobDescription: "Maintain backend.",
    successCriteria: "",
    whenToCall: "Backend changes.",
    whatNotToDo: "Avoid unnecessary churn.",
  });
  assertTripleParse(baseMd, "base-worker", expectedBase);
  for (const serialize of SERIALIZERS) {
    assert.equal(serialize(expectedBase), baseMd);
  }
  assert.equal(baseMd.includes("## Success Criteria"), false);

  // Whitespace-only and undefined successCriteria omit ## Success Criteria on serialize.
  for (const blank of ["  \n\t  ", undefined]) {
    const worker = makeWorker({ slug: "blank-sc", name: "Blank SC", successCriteria: blank });
    const canonical = serializeCanonicalMarkdown(worker);
    for (const serialize of SERIALIZERS.slice(1)) {
      assert.equal(serialize(worker), canonical);
    }
    assert.equal(canonical.includes("## Success Criteria"), false);
    for (const [, parse] of PARSERS) {
      assert.equal(parse(canonical, "blank-sc").successCriteria, "");
    }
  }
});

test("minimal Worker Markdown and .paseo-factory/config.json omit absent memory/skills boolean flags without churn", () => {
  const minimalMd = buildMd({
    slug: "minimal-worker",
    name: "Minimal Worker",
    teams: ["Core"],
    body: [
      "## Goal", "", "Keep format stable.", "",
      "## Job Description", "", "Maintain systems.", "",
      "## When to Call", "", "Always.", "",
      "## What Not to Do",
    ],
  });

  for (const [label, parseFn] of PARSERS) {
    const parsed = parseFn(minimalMd, "minimal-worker");
    assert.equal("globalMemoryEnabled" in parsed, false, `${label} should omit globalMemoryEnabled`);
    assert.equal("globalSkillsEnabled" in parsed, false, `${label} should omit globalSkillsEnabled`);
    for (const serialize of SERIALIZERS) {
      assert.equal(serialize(parsed), minimalMd);
    }
  }

  const minimalWorkforceJson =
    '{\n  "version": 1,\n  "workers": {\n    "alpha": {\n      "default": true\n    },\n    "beta": {}\n  }\n}\n';
  const parsedWorkforce = parseProjectWorkforce(minimalWorkforceJson);
  for (const slug of ["alpha", "beta"]) {
    for (const flag of ["projectMemoryEnabled", "muteGlobalMemory", "projectSkillsEnabled"]) {
      assert.equal(flag in parsedWorkforce.workers[slug], false);
    }
  }
  assert.equal(serializeProjectWorkforce(parsedWorkforce), minimalWorkforceJson);
});

test("all 5 memory/skills boolean flags round-trip across Markdown and .paseo-factory/config.json preserving explicit false", () => {
  const cases = [
    { globalMemoryEnabled: true, globalSkillsEnabled: true },
    { globalMemoryEnabled: false, globalSkillsEnabled: false },
    { globalMemoryEnabled: true },
    { globalSkillsEnabled: false },
  ];

  for (const flags of cases) {
    const md = assertTripleRoundTrip(makeWorker({ slug: "flag-worker", name: "Flag Worker", ...flags }));
    for (const field of ["globalMemoryEnabled", "globalSkillsEnabled"]) {
      if (flags[field] === undefined) {
        assert.doesNotMatch(md, new RegExp(`^${field}:`, "m"));
      } else {
        assert.match(md, new RegExp(`^${field}: ${flags[field]}$`, "m"));
      }
    }
  }

  const workforceConfig = {
    version: 1,
    workers: {
      alpha: {
        default: true,
        projectMemoryEnabled: true,
        muteGlobalMemory: true,
        projectSkillsEnabled: true,
      },
      beta: {
        projectMemoryEnabled: false,
        muteGlobalMemory: false,
        projectSkillsEnabled: false,
      },
      gamma: {
        projectMemoryEnabled: true,
        projectSkillsEnabled: false,
      },
    },
  };

  const parsed = parseProjectWorkforce(serializeProjectWorkforce(workforceConfig));
  assert.deepEqual(parsed, workforceConfig);
  assert.equal(parsed.workers.beta.projectMemoryEnabled, false);
  assert.equal(parsed.workers.beta.muteGlobalMemory, false);
  assert.equal(parsed.workers.beta.projectSkillsEnabled, false);
  assert.equal("muteGlobalMemory" in parsed.workers.gamma, false);
});

test("malformed memory/skills booleans and _shared worker slug are rejected", () => {
  for (const badLine of [
    'globalMemoryEnabled: "true"',
    'globalMemoryEnabled: "false"',
    "globalMemoryEnabled: yes",
    "globalMemoryEnabled: 1",
    'globalMemoryEnabled: ""',
    "globalSkillsEnabled: no",
    'globalSkillsEnabled: "false"',
  ]) {
    const raw = minimalFrontmatter("bool-worker", "Bool Worker", [badLine]);
    for (const [, parse] of PARSERS) {
      assert.throws(() => parse(raw, "bool-worker"), /Invalid boolean value/, `Expected rejection for ${badLine}`);
    }
  }

  for (const field of ["globalMemoryEnabled", "globalSkillsEnabled"]) {
    for (const badVal of ["true", 1, null]) {
      assert.throws(
        () => serializeCanonicalMarkdown(makeWorker({ [field]: badVal })),
        new RegExp(`Invalid "${field}" flag`),
      );
    }
  }

  for (const field of ["projectMemoryEnabled", "muteGlobalMemory", "projectSkillsEnabled"]) {
    for (const badVal of ["true", "false", 1, null]) {
      const obj = { version: 1, workers: { alpha: { [field]: badVal } } };
      const pattern = new RegExp(`Invalid "${field}" flag`);
      assert.throws(() => parseProjectWorkforce(JSON.stringify(obj)), pattern);
      assert.throws(() => normalizeProjectWorkforceConfig(obj), pattern);
    }
  }

  assert.throws(() => parseCanonicalMarkdown("---\nslug: _shared\nname: Shared\n---\n", "_shared"), /Invalid worker slug/);
  assert.throws(() => parseProjectWorkforce('{"version":1,"workers":{"_shared":{}}}'), /Invalid worker slug/);
});

test("arbitrary ## subheadings inside all five field bodies are preserved verbatim across parse and serialize", () => {
  const worker = makeWorker({
    slug: "h2-body",
    name: "H2 Body",
    teams: ["Core"],
    goal: "Ship clean parsing.\n\n## Secondary Goal Note\n\nStill part of Goal.",
    jobDescription: [
      "## Architecture",
      "",
      "Own the core module.",
      "",
      "## Verification ##",
      "",
      "Run real tests.",
      "",
      "##   Edge   Cases",
      "",
      "Keep every line after an unrecognized H2.",
    ].join("\n"),
    successCriteria: [
      "## Measurable Outcomes",
      "",
      "- Zero dropped lines.",
      "- Exact round-trip.",
    ].join("\n"),
    whenToCall: "## Early Triggers\n\nBefore writing code.",
    whatNotToDo: "## Hard Bans\n\nNever drop user sections.\n\n\\## Literal Escaped Non-Reserved",
  });

  const md = assertTripleRoundTrip(worker);

  // Arbitrary ## subheadings are written cleanly with no backslash escaping.
  assert.ok(md.includes("\n## Secondary Goal Note\n"));
  assert.ok(md.includes("\n## Architecture\n"));
  assert.ok(md.includes("\n## Verification ##\n"));
  assert.ok(md.includes("\n## Measurable Outcomes\n"));
  assert.ok(md.includes("\n## Early Triggers\n"));
  assert.ok(md.includes("\n## Hard Bans\n"));
  assert.ok(md.includes("\n\\## Literal Escaped Non-Reserved\n"));
  assert.equal(md.includes("\\## Architecture"), false);
  assert.equal(md.includes("\\\\## Literal Escaped Non-Reserved"), false);

  // Unrecognized ## headings before the first recognized section remain ignored preamble.
  const withPreamble = buildMd({
    slug: "h2-preamble",
    name: "H2 Preamble",
    body: [
      "# Ignored Title",
      "",
      "## Ignored Preamble Heading",
      "",
      "Preamble line.",
      "",
      "## Goal",
      "",
      "Real goal.",
      "",
      "## Inside Goal Subheading",
      "",
      "Kept inside goal.",
    ],
  });
  assertTripleParse(
    withPreamble,
    "h2-preamble",
    makeWorker({
      slug: "h2-preamble",
      name: "H2 Preamble",
      teams: [],
      goal: "Real goal.\n\n## Inside Goal Subheading\n\nKept inside goal.",
      jobDescription: "",
      whenToCall: "",
      whatNotToDo: "",
    }),
  );
});

test("reserved ## section headings and literal backslash escapes inside field bodies round-trip losslessly", () => {
  const worker = makeWorker({
    slug: "h2-reserved",
    name: "H2 Reserved",
    teams: ["QA"],
    goal: "Review specs.\n\n## Goal\nNested goal example.",
    jobDescription: [
      "Check all sections in a spec:",
      "",
      "## Goal",
      "Spec goal line.",
      "",
      "##   JOB   DESCRIPTION   ###  ",
      "Nested job description example.",
      "",
      "## Success Criteria",
      "Nested criteria example.",
      "",
      "## When to Call ##",
      "Nested when-to-call example.",
      "",
      "## What Not to Do",
      "Nested ban example.",
      "",
      "\\## Goal",
      "\\\\## What Not to Do",
      "## Goal #not-a-closing-hash",
      " ## Goal",
      "```md",
      "## Goal",
      "\\## Goal",
      "```",
    ].join("\n"),
    successCriteria: "## What Not to Do\nVerify nested headings survive.",
    whenToCall: "## Job Description\nWhen editing markdown parsers.",
    whatNotToDo: "## Success Criteria\nNever corrupt fields on reload.",
  });

  const md = assertTripleRoundTrip(worker);

  // Reserved headings outside fences are backslash-escaped on disk; non-reserved and fenced lines stay untouched.
  assert.ok(md.includes("\n\\## Goal\nSpec goal line."));
  assert.ok(md.includes("\n\\##   JOB   DESCRIPTION   ###  \n"));
  assert.ok(md.includes("\n\\## Success Criteria\nNested criteria example."));
  assert.ok(md.includes("\n\\## When to Call ##\n"));
  assert.ok(md.includes("\n\\## What Not to Do\nNested ban example."));
  assert.ok(md.includes("\n\\\\## Goal\n"));
  assert.ok(md.includes("\n\\\\\\## What Not to Do\n"));
  assert.ok(md.includes("\n## Goal #not-a-closing-hash\n"));
  assert.ok(md.includes("\n ## Goal\n"));
  assert.ok(md.includes("```md\n## Goal\n\\## Goal\n```"));

  // CRLF and lone CR inputs containing reserved headings also escape and round-trip cleanly.
  const crlfWorker = makeWorker({
    slug: "h2-crlf",
    name: "H2 CRLF",
    jobDescription: "Top line.\r\n## Goal\r\nAfter CRLF.\r## What Not to Do\rAfter CR.",
    whatNotToDo: "Keep separate.",
  });
  const crlfMd = serializeCanonicalMarkdown(crlfWorker);
  for (const [, parse] of PARSERS) {
    assert.deepEqual(
      parse(crlfMd, "h2-crlf"),
      makeWorker({
        slug: "h2-crlf",
        name: "H2 CRLF",
        jobDescription: "Top line.\n## Goal\nAfter CRLF.\n## What Not to Do\nAfter CR.",
        whatNotToDo: "Keep separate.",
      }),
    );
  }
});

test("Object.prototype heading names (## constructor, ## toString) inside field bodies round-trip without crashing", () => {
  const handAuthored = [
    "---",
    "slug: proto-headings",
    "name: Proto Headings",
    "---",
    "",
    "## Goal",
    "",
    "Keep JS prototype names intact.",
    "",
    "## Job Description",
    "",
    "API notes:",
    "",
    "## constructor",
    "Explains class construction.",
    "",
    "## toString",
    "Explains string serialization.",
  ].join("\n");

  for (const [label, parse] of PARSERS) {
    const parsed = parse(handAuthored, "proto-headings");
    assert.match(parsed.jobDescription, /## constructor\nExplains class construction\./, `${label} must preserve ## constructor`);
    assert.match(parsed.jobDescription, /## toString\nExplains string serialization\./, `${label} must preserve ## toString`);
  }

  const worker = makeWorker({
    slug: "proto-headings",
    name: "Proto Headings",
    goal: "Keep JS prototype names intact.",
    jobDescription: [
      "API notes:",
      "",
      "## constructor",
      "Explains class construction.",
      "",
      "## toString",
      "Explains string serialization.",
    ].join("\n"),
  });

  const md = assertTripleRoundTrip(worker);
  assert.ok(md.includes("\n## constructor\n"), "Should not escape non-section heading ## constructor");
  assert.ok(md.includes("\n## toString\n"), "Should not escape non-section heading ## toString");
});
