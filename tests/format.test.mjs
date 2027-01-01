import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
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
const CLI_PATH = path.resolve(import.meta.dirname, "../scripts/paseo-engineers.mjs");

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

function buildMd({
  slug,
  name,
  guilds = "[]",
  providerOptions = ["providerOptions: {}"],
  body = [],
  eol = "\n",
  prefix = "",
}) {
  const guildLines = Array.isArray(guilds)
    ? ["guilds:", ...guilds.map((g) => `  - ${g}`)]
    : [`guilds: ${guilds}`];
  const lines = [
    `${prefix}---`,
    `slug: ${slug}`,
    `name: ${name}`,
    ...guildLines,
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

function assertTripleRoundTrip(engineer) {
  const canonicalMd = serializeCanonicalMarkdown(engineer);
  for (const serialize of SERIALIZERS.slice(1)) {
    assert.equal(serialize(engineer), canonicalMd);
  }
  for (const [, parse] of PARSERS) {
    assert.deepEqual(parse(canonicalMd, engineer.slug), engineer);
  }
  return canonicalMd;
}

function assertTripleParse(markdown, fallbackSlug, expected) {
  for (const [, parse] of PARSERS) {
    assert.deepEqual(parse(markdown, fallbackSlug), expected);
  }
}

test("fenced code blocks with ``` and ~~~ preserve embedded headings and CommonMark rules", () => {
  const raw = buildMd({
    slug: "docs-bot",
    name: "Docs Bot",
    guilds: ["Docs"],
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
  const raw = buildMd({
    prefix: "\uFEFF",
    eol: "\r\n",
    slug: "win-agent",
    name: "Windows Agent",
    guilds: "[QA, Ops]",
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
    makeEngineer({
      slug: "win-agent",
      name: "Windows Agent",
      guilds: ["QA", "Ops"],
      goal: "Handle CRLF cleanly.\nSecond line with CR.",
      jobDescription: "Normalize line endings.",
      whenToCall: "Always.",
      whatNotToDo: "",
    }),
  );

  const bomTeamJson =
    '\uFEFF{\r\n  "version": 1,\r\n  "engineers": { "beta": { "instructions": "Legacy B" }, "alpha": { "instructions": "Legacy A", "default": true } }\r\n}\r\n';
  assert.deepEqual(parseProjectTeam(bomTeamJson), {
    version: 1,
    engineers: {
      alpha: { default: true },
      beta: {},
    },
  });
  // Legacy instructions (including empty, multiline, null, or non-string) are silently ignored on read and omitted on serialize.
  assert.equal(serializeProjectTeam(parseProjectTeam(bomTeamJson)).includes("instructions"), false);
  const mixedLegacy = JSON.stringify({
    version: 1,
    engineers: {
      a: { instructions: "Line 1\nLine 2", default: true },
      b: { instructions: "" },
      c: { instructions: null },
      d: { instructions: 123 },
    },
  });
  const parsedMixed = parseProjectTeam(mixedLegacy);
  assert.deepEqual(parsedMixed, {
    version: 1,
    engineers: { a: { default: true }, b: {}, c: {}, d: {} },
  });
  assert.equal(serializeProjectTeam(parsedMixed).includes("instructions"), false);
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
    makeEngineer({
      slug: "atx-agent",
      name: "ATX Agent",
      guilds: [],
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
    guilds: ["foo:bar"],
    providerOptions: ["providerOptions:", "  pair: foo:bar"],
  });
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
  for (const [key, value] of [["name", eng.name], ...Object.entries(eng.providerOptions)]) {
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
    makeEngineer({
      slug: "sci-agent",
      name: "Sci Agent",
      providerOptions: { big: 100000, small: 0.0025, strSci: "1e5" },
    }),
  );
  assert.match(md, /strSci: "1e5"/);
});

test("providerOptions and .paseo/engineers.json serialize deterministically with sorted keys and single default", () => {
  const mdA = serializeCanonicalMarkdown(makeEngineer({ providerOptions: { z: 1, a: 2, M: 3, b: 4 } }));
  const mdB = serializeCanonicalMarkdown(makeEngineer({ providerOptions: { b: 4, M: 3, z: 1, a: 2 } }));
  assert.equal(mdA, mdB);
  const keyOrder = ["  M: 3", "  a: 2", "  b: 4", "  z: 1"].map((line) => mdA.indexOf(line));
  assert.deepEqual(keyOrder, [...keyOrder].sort((x, y) => x - y));

  const teamA = {
    version: 1,
    engineers: {
      zeta: { default: true },
      alpha: { default: true },
      mid: {},
    },
  };
  const teamB = {
    version: 1,
    engineers: {
      mid: {},
      alpha: { default: true },
      zeta: { default: true },
    },
  };

  assert.deepEqual(normalizeProjectTeamConfig(teamA), {
    version: 1,
    engineers: {
      alpha: { default: true },
      mid: {},
      zeta: {},
    },
  });

  const jsonA = serializeProjectTeam(teamA);
  assert.equal(jsonA, serializeProjectTeam(teamB));
  assert.equal(jsonA.endsWith("\n"), true);
  assert.ok(jsonA.indexOf('"alpha"') < jsonA.indexOf('"mid"'));
  assert.ok(jsonA.indexOf('"mid"') < jsonA.indexOf('"zeta"'));
});

test("parseEngineerMarkdown, serializeEngineerMarkdown, and project team helpers reject malformed inputs", () => {
  const fm = (...extra) => minimalFrontmatter("test-eng", "Test Eng", extra);

  const badMarkdownCases = [
    [null, "test-eng", /must be a string/],
    ["# no frontmatter", "test-eng", /opening YAML/],
    ["---\nslug: test-eng\n", "test-eng", /unterminated YAML/],
    [fm("  indented: yes"), "test-eng", /Unexpected indentation/],
    [fm("broken line"), "test-eng", /Malformed YAML/],
    [fm("modelConfigMode: invalid"), "test-eng", /Invalid modelConfigMode/],
    [fm("slug: BAD SLUG"), "test-eng", /Invalid engineer slug/],
    ["---\nname: Test\n---\n", "BAD SLUG", /Invalid fallback engineer slug/],
    [fm("goal: |"), "test-eng", /Unsupported YAML block scalar/],
    [fm("goal: >"), "test-eng", /Unsupported YAML block scalar/],
    [fm("provider: &anchor"), "test-eng", /Unsupported YAML indicator/],
    [fm("provider: *alias"), "test-eng", /Unsupported YAML indicator/],
    [fm("provider: !tag"), "test-eng", /Unsupported YAML indicator/],
    [fm('name: "unterminated'), "test-eng", /Unterminated double-quoted/],
    [fm("name: 'unterminated"), "test-eng", /Unterminated single-quoted/],
    [fm('name: "ok" trailing'), "test-eng", /Unexpected trailing/],
    [fm("name: 'ok' trailing"), "test-eng", /Unexpected trailing/],
    [fm("guilds: [[nested]]"), "test-eng", /Nested collection/],
    [fm("providerOptions: { nested: [1, 2] }"), "test-eng", /Unsupported nested collection/],
    [fm("providerOptions: { nested: { a: 1 } }"), "test-eng", /Unsupported nested collection value in providerOptions/],
    [fm('providerOptions: {"nested":{"a":1}}'), "test-eng", /Invalid providerOptions value/],
    [fm("providerOptions:", "  a: 1", "    b: 2"), "test-eng", /misaligned indentation/],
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
    assert.throws(() => serializeCanonicalMarkdown(makeEngineer(overrides)), pattern);
  }

  for (const [json, pattern] of [
    ["{bad json", /Invalid JSON/],
    ["[]", /must be a JSON object/],
    ['{"version":2,"engineers":{}}', /Unsupported project team config version/],
    ['{"version":1,"engineers":[]}', /"engineers" field must be an object/],
    ['{"version":1,"engineers":{"BAD SLUG":{}}}', /Invalid engineer slug/],
    ['{"version":1,"engineers":{"ok":"nope"}}', /Invalid assignment entry/],
    ['{"version":1,"engineers":{"ok":{"default":"yes"}}}', /Invalid "default"/],
  ]) {
    assert.throws(() => parseProjectTeam(json), pattern);
  }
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
    makeEngineer({
      slug: "criteria-nonfence",
      name: "Criteria Nonfence",
      guilds: [],
      goal: "",
      jobDescription: "```info`bad",
      successCriteria: "Real criteria after non-fence line.",
      whenToCall: "",
      whatNotToDo: "",
    }),
  );
});

test("successCriteria matches mixed-case ATX headings and omits empty section with zero legacy churn", () => {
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
    makeEngineer({
      slug: "mixed-sc",
      name: "Mixed SC",
      guilds: [],
      goal: "Verify parsing.",
      jobDescription: "",
      successCriteria: "Pass every regression check.",
      whenToCall: "Always.",
      whatNotToDo: "",
    }),
  );

  // Legacy .md document without ## Success Criteria round-trips byte-for-byte with no churn.
  const legacyMd = buildMd({
    slug: "legacy-eng",
    name: "Legacy Eng",
    guilds: ["Core"],
    body: [
      "## Goal", "", "Keep old files stable.", "",
      "## Job Description", "", "Maintain backend.", "",
      "## When to Call", "", "Backend changes.", "",
      "## What Not to Do", "", "Avoid unnecessary churn.",
    ],
  });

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
  for (const serialize of SERIALIZERS) {
    assert.equal(serialize(expectedLegacy), legacyMd);
  }
  assert.equal(legacyMd.includes("## Success Criteria"), false);

  // Whitespace-only and undefined successCriteria omit ## Success Criteria on serialize.
  for (const blank of ["  \n\t  ", undefined]) {
    const eng = makeEngineer({ slug: "blank-sc", name: "Blank SC", successCriteria: blank });
    const canonical = serializeCanonicalMarkdown(eng);
    for (const serialize of SERIALIZERS.slice(1)) {
      assert.equal(serialize(eng), canonical);
    }
    assert.equal(canonical.includes("## Success Criteria"), false);
    for (const [, parse] of PARSERS) {
      assert.equal(parse(canonical, "blank-sc").successCriteria, "");
    }
  }
});

test("legacy Engineer Markdown and .paseo/engineers.json omit absent memory/skills boolean flags without churn", () => {
  const legacyMd = buildMd({
    slug: "old-eng",
    name: "Old Eng",
    guilds: ["Core"],
    body: [
      "## Goal", "", "Keep legacy format.", "",
      "## Job Description", "", "Maintain systems.", "",
      "## When to Call", "", "Always.", "",
      "## What Not to Do",
    ],
  });

  for (const [label, parseFn] of PARSERS) {
    const parsed = parseFn(legacyMd, "old-eng");
    assert.equal("globalMemoryEnabled" in parsed, false, `${label} should omit globalMemoryEnabled`);
    assert.equal("globalSkillsEnabled" in parsed, false, `${label} should omit globalSkillsEnabled`);
    for (const serialize of SERIALIZERS) {
      assert.equal(serialize(parsed), legacyMd);
    }
  }

  const legacyTeamJson =
    '{\n  "version": 1,\n  "engineers": {\n    "alpha": {\n      "default": true\n    },\n    "beta": {}\n  }\n}\n';
  const parsedTeam = parseProjectTeam(legacyTeamJson);
  for (const slug of ["alpha", "beta"]) {
    for (const flag of ["projectMemoryEnabled", "muteGlobalMemory", "projectSkillsEnabled"]) {
      assert.equal(flag in parsedTeam.engineers[slug], false);
    }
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
    const md = assertTripleRoundTrip(makeEngineer({ slug: "flag-eng", name: "Flag Eng", ...flags }));
    for (const field of ["globalMemoryEnabled", "globalSkillsEnabled"]) {
      if (flags[field] === undefined) {
        assert.doesNotMatch(md, new RegExp(`^${field}:`, "m"));
      } else {
        assert.match(md, new RegExp(`^${field}: ${flags[field]}$`, "m"));
      }
    }
  }

  const teamConfig = {
    version: 1,
    engineers: {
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

  const parsed = parseProjectTeam(serializeProjectTeam(teamConfig));
  assert.deepEqual(parsed, teamConfig);
  assert.equal(parsed.engineers.beta.projectMemoryEnabled, false);
  assert.equal(parsed.engineers.beta.muteGlobalMemory, false);
  assert.equal(parsed.engineers.beta.projectSkillsEnabled, false);
  assert.equal("muteGlobalMemory" in parsed.engineers.gamma, false);
});

test("malformed memory/skills booleans and _shared engineer slug are rejected", () => {
  for (const badLine of [
    'globalMemoryEnabled: "true"',
    'globalMemoryEnabled: "false"',
    "globalMemoryEnabled: yes",
    "globalMemoryEnabled: 1",
    'globalMemoryEnabled: ""',
    "globalSkillsEnabled: no",
    'globalSkillsEnabled: "false"',
  ]) {
    const raw = minimalFrontmatter("bool-eng", "Bool Eng", [badLine]);
    for (const [, parse] of PARSERS) {
      assert.throws(() => parse(raw, "bool-eng"), /Invalid boolean value/, `Expected rejection for ${badLine}`);
    }
  }

  for (const field of ["globalMemoryEnabled", "globalSkillsEnabled"]) {
    for (const badVal of ["true", 1, null]) {
      assert.throws(
        () => serializeCanonicalMarkdown(makeEngineer({ [field]: badVal })),
        new RegExp(`Invalid "${field}" flag`),
      );
    }
  }

  for (const field of ["projectMemoryEnabled", "muteGlobalMemory", "projectSkillsEnabled"]) {
    for (const badVal of ["true", "false", 1, null]) {
      const obj = { version: 1, engineers: { alpha: { [field]: badVal } } };
      const pattern = new RegExp(`Invalid "${field}" flag`);
      assert.throws(() => parseProjectTeam(JSON.stringify(obj)), pattern);
      assert.throws(() => normalizeProjectTeamConfig(obj), pattern);
    }
  }

  assert.throws(() => parseCanonicalMarkdown("---\nslug: _shared\nname: Shared\n---\n", "_shared"), /Invalid engineer slug/);
  assert.throws(() => parseProjectTeam('{"version":1,"engineers":{"_shared":{}}}'), /Invalid engineer slug/);
});

test("arbitrary ## subheadings inside all five field bodies are preserved verbatim across parse and serialize", () => {
  const eng = makeEngineer({
    slug: "h2-body",
    name: "H2 Body",
    guilds: ["Core"],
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

  const md = assertTripleRoundTrip(eng);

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
    makeEngineer({
      slug: "h2-preamble",
      name: "H2 Preamble",
      guilds: [],
      goal: "Real goal.\n\n## Inside Goal Subheading\n\nKept inside goal.",
      jobDescription: "",
      whenToCall: "",
      whatNotToDo: "",
    }),
  );
});

test("reserved ## section headings and literal backslash escapes inside field bodies round-trip losslessly", () => {
  const eng = makeEngineer({
    slug: "h2-reserved",
    name: "H2 Reserved",
    guilds: ["QA"],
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

  const md = assertTripleRoundTrip(eng);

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
  const crlfEng = makeEngineer({
    slug: "h2-crlf",
    name: "H2 CRLF",
    jobDescription: "Top line.\r\n## Goal\r\nAfter CRLF.\r## What Not to Do\rAfter CR.",
    whatNotToDo: "Keep separate.",
  });
  const crlfMd = serializeCanonicalMarkdown(crlfEng);
  for (const [, parse] of PARSERS) {
    assert.deepEqual(
      parse(crlfMd, "h2-crlf"),
      makeEngineer({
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

  const eng = makeEngineer({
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

  const md = assertTripleRoundTrip(eng);
  assert.ok(md.includes("\n## constructor\n"), "Should not escape non-section heading ## constructor");
  assert.ok(md.includes("\n## toString\n"), "Should not escape non-section heading ## toString");
});
