import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  RESERVED_SLASH_COMMANDS as CLI_RESERVED_SLASH_COMMANDS,
  getEngineersDir,
  getProjectTeamFilePath,
  parseEngineerMarkdown,
  runCli,
  serializeEngineerMarkdown,
} from "../scripts/paseo-engineers.mjs";
import { parseProjectTeam, serializeProjectTeam } from "../server/engineer-format.mjs";
import { getGlobalKnowledgeRoot } from "../server/knowledge.ts";
import { invalidateEngineersCache } from "../server/storage.ts";
import { VALID_SLASH_COMMAND_NAME } from "../shared/slash-commands.mjs";
import {
  ENGINEER_SLUG_REGEX,
  EngineerConfigSchema,
  ProjectEngineerAssignmentSchema,
  ProjectTeamConfigSchema,
  RESERVED_SLASH_COMMANDS as RUNTIME_RESERVED_SLASH_COMMANDS,
} from "../shared/types.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "scripts", "paseo-engineers.mjs");
const SKILL_DIR = path.join(REPO_ROOT, "skills", "paseo-engineers");
const SKILL_MD_PATH = path.join(SKILL_DIR, "SKILL.md");
const CLI_REF_PATH = path.join(SKILL_DIR, "references", "cli-reference.md");
const MANIFEST_PATH = path.join(REPO_ROOT, "paseo-plugin.json");

const StrictEngineerSchema = EngineerConfigSchema.strict();
const StrictProjectTeamSchema = ProjectTeamConfigSchema.extend({
  engineers: ProjectTeamConfigSchema.shape.engineers.unwrap
    ? ProjectTeamConfigSchema.shape.engineers
    : ProjectTeamConfigSchema.shape.engineers,
}).strict();

async function withIsolatedTempDir(prefix, fn) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  const engineersDir = path.join(root, "paseo-home", "paseo-engineers", "engineers");
  const projectDir = path.join(root, "project");
  await mkdir(engineersDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  try {
    return await fn({ root, paseoHome: path.join(root, "paseo-home"), engineersDir, projectDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function invokeCli(argv, { engineersDir, cwd, env } = {}) {
  let stdout = "";
  let stderr = "";
  const code = runCli(argv, {
    engineersDir,
    cwd,
    env: env ?? {},
    stdout: {
      write(chunk) {
        stdout += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk);
      },
    },
  });
  return { code, stdout, stderr };
}

function normalizeLf(text) {
  return text.replace(/\r\n?/g, "\n");
}

function extractFencedBlocks(markdown, langPattern) {
  const normalized = normalizeLf(markdown);
  const blocks = [];
  const regex = new RegExp(`^\`\`\`(?:${langPattern})[ \\t]*\\n([\\s\\S]*?)^\\\`\\\`\\\`[ \\t]*$`, "gm");
  let match;
  while ((match = regex.exec(normalized)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

function extractMarkdownSection(markdown, headingPattern) {
  const lines = normalizeLf(markdown).split("\n");
  const matcher =
    headingPattern instanceof RegExp
      ? (text) => headingPattern.test(text)
      : (text) => text.toLowerCase() === headingPattern.toLowerCase();
  let inFence = false;
  let startLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      if (startLine === -1) {
        if (matcher(h2[1])) {
          startLine = i + 1;
        }
      } else {
        return lines.slice(startLine, i).join("\n");
      }
    }
  }
  return startLine === -1 ? null : lines.slice(startLine).join("\n");
}

function slugifyGithubHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function extractFlagsFromHelp(helpText) {
  assert.ok(helpText.includes("\nOptions:\n"), "Command --help output is missing an Options: section");
  const flags = new Set();
  const aliases = new Map();
  const optionsBlock = helpText.split(/\nOptions:\n/)[1] ?? "";
  for (const line of optionsBlock.split("\n")) {
    const primary = line.match(/^\s+(?:-h,\s+)?(--[a-z][a-z0-9-]*)/);
    if (!primary) continue;
    flags.add(primary[1]);
    const aliasMatch = line.match(/alias:\s*(--[a-z][a-z0-9-]*)/);
    if (aliasMatch) {
      flags.add(aliasMatch[1]);
      aliases.set(aliasMatch[1], primary[1]);
    }
  }
  return { flags, aliases };
}

function extractTopCommandsFromHelp(helpText, sectionLabel) {
  const commands = new Set();
  const block = helpText.split(new RegExp(`\\n${sectionLabel}:\\n`))[1] ?? "";
  for (const line of block.split("\n")) {
    if (!line.trim()) break;
    const match = line.match(/^\s+([a-z][a-z0-9-]*)\b/);
    if (match) commands.add(match[1]);
  }
  return commands;
}

function extractAllInlineCodeFlags(text) {
  const flags = new Set();
  const normalized = normalizeLf(text);
  // Skip fenced code blocks so external `paseo` shell snippets are checked separately from inline spans.
  const withoutFences = normalized.replace(/^```[\s\S]*?^```[ \t]*$/gm, "");
  for (const spanMatch of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    const span = spanMatch[1].trim();
    // Skip external `paseo` CLI commands (distinct from `paseo-engineers`).
    if (/^paseo\s+(?!engineers\b)/.test(span)) continue;
    for (const flagMatch of span.matchAll(/(?:^|[\s([,/])(--[a-z][a-z0-9-]*)(?=$|[\s=)\],/])/g)) {
      flags.add(flagMatch[1]);
    }
  }
  return flags;
}

function getAllCliCommandsAndHelp() {
  const rootHelp = invokeCli(["--help"]).stdout;
  const projectHelp = invokeCli(["project", "--help"]).stdout;
  const topCommands = extractTopCommandsFromHelp(rootHelp, "Commands");
  const projectSubs = extractTopCommandsFromHelp(projectHelp, "Subcommands");
  const globalCmds = new Set([...topCommands].filter((c) => c !== "project"));

  const allCommands = [
    ...[...globalCmds].map((c) => [c]),
    ...[...projectSubs].map((s) => ["project", s]),
  ];

  const helpFlagsByCmd = new Map();
  const helpAliasesByCmd = new Map();
  const allHelpFlags = new Set();
  const allHelpAliases = new Map();

  for (const cmd of allCommands) {
    const res = invokeCli([...cmd, "--help"]);
    assert.equal(res.code, 0, `Help failed for ${cmd.join(" ")}`);
    const { flags, aliases } = extractFlagsFromHelp(res.stdout);
    assert.ok(flags.has("--help"), `Missing --help in ${cmd.join(" ")} --help`);
    assert.ok(flags.has("--json"), `Missing --json in ${cmd.join(" ")} --help`);
    const key = cmd.join(" ");
    helpFlagsByCmd.set(key, flags);
    helpAliasesByCmd.set(key, aliases);
    for (const f of flags) allHelpFlags.add(f);
    for (const [alias, target] of aliases) allHelpAliases.set(alias, target);
  }

  return {
    rootHelp,
    projectHelp,
    globalCmds,
    projectSubs,
    allCommands,
    helpFlagsByCmd,
    helpAliasesByCmd,
    allHelpFlags,
    allHelpAliases,
  };
}

function hasNonCommentCliCall(shellBlock) {
  return normalizeLf(shellBlock)
    .split("\n")
    .some((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("#") && /(?:^|\s)paseo-engineers\b/.test(trimmed);
    });
}

test("every paseo-engineers example block in SKILL.md executes cleanly against the real CLI", async () => {
  const skillMd = readFileSync(SKILL_MD_PATH, "utf8");
  const shellBlocks = extractFencedBlocks(skillMd, "bash|sh|shell").filter(hasNonCommentCliCall);
  assert.ok(shellBlocks.length > 0, "Expected at least one executable paseo-engineers shell block in SKILL.md");

  await withIsolatedTempDir("paseo-engineers-skill-e2e-", async ({ root, paseoHome }) => {
    const repoDir = path.join(root, "skill-repo");
    const binDir = path.join(root, "bin");
    const logFile = path.join(root, "invocations.jsonl");

    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    await mkdir(binDir, { recursive: true });

    const wrapperPath = path.join(binDir, "paseo-engineers");
    const wrapperScript = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const res = spawnSync(process.execPath, [${JSON.stringify(CLI_PATH)}, ...args], {
  cwd: process.cwd(),
  env: process.env,
  stdio: [0, "pipe", "pipe"],
  encoding: "utf8",
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
appendFileSync(
  ${JSON.stringify(logFile)},
  JSON.stringify({
    args,
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  }) + "\\n",
);
process.exit(res.status ?? 1);
`;
    await writeFile(wrapperPath, wrapperScript, "utf8");
    await chmod(wrapperPath, 0o755);

    const subEnv = {
      ...process.env,
      HOME: root,
      PASEO_HOME: paseoHome,
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    delete subEnv.PASEO_ENGINEERS_DIR;
    delete subEnv.PASEO_ENGINEERS_DATA_DIR;
    delete subEnv.BASH_ENV;
    delete subEnv.ENV;

    let totalCalls = 0;
    for (let i = 0; i < shellBlocks.length; i += 1) {
      const block = shellBlocks[i];
      const { stderr } = await execFileAsync(
        "bash",
        ["--noprofile", "--norc", "-euo", "pipefail", "-c", block],
        { cwd: repoDir, env: subEnv },
      );
      assert.equal(stderr, "", `SKILL.md shell block #${i + 1} wrote unexpected stderr: ${stderr}`);

      const allCallsSoFar = existsSync(logFile)
        ? (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];
      const blockCalls = allCallsSoFar.slice(totalCalls);
      assert.ok(
        blockCalls.length >= 1,
        `SKILL.md shell block #${i + 1} matched paseo-engineers but executed 0 CLI commands`,
      );
      totalCalls = allCallsSoFar.length;

      for (const call of blockCalls) {
        assert.equal(call.status, 0, `SKILL.md command failed: paseo-engineers ${call.args.join(" ")}`);
        assert.equal(
          call.stderr,
          "",
          `SKILL.md command emitted warning/stderr: paseo-engineers ${call.args.join(" ")} -> ${call.stderr}`,
        );
        if (call.args.includes("--json")) {
          assert.doesNotThrow(
            () => JSON.parse(call.stdout),
            `SKILL.md --json command did not emit valid JSON: paseo-engineers ${call.args.join(" ")}`,
          );
        }
      }
    }

    // Verify all persisted files created by the SKILL.md walkthrough parse strictly through canonical schemas
    const engineersDir = path.join(paseoHome, "paseo-engineers", "engineers");
    const mdFiles = (await readdir(engineersDir)).filter((f) => f.endsWith(".md"));
    assert.ok(mdFiles.length > 0, "Expected SKILL.md walkthrough to persist at least one Engineer .md file");
    for (const file of mdFiles) {
      const slug = file.slice(0, -3);
      const parsed = parseEngineerMarkdown(await readFile(path.join(engineersDir, file), "utf8"), slug);
      StrictEngineerSchema.parse(parsed);
    }

    const teamFile = getProjectTeamFilePath(repoDir);
    assert.equal(existsSync(teamFile), true, "Expected SKILL.md walkthrough to persist .paseo/engineers.json");
    const parsedTeam = parseProjectTeam(await readFile(teamFile, "utf8"));
    StrictProjectTeamSchema.parse(parsedTeam);
    for (const assignment of Object.values(parsedTeam.engineers)) {
      ProjectEngineerAssignmentSchema.strict().parse(assignment);
    }
  });
});

test("CLI commands, per-command flags, aliases, SKILL.md inline references, and TOC anchors stay in exact parity", () => {
  const skillMd = readFileSync(SKILL_MD_PATH, "utf8");
  const refMd = readFileSync(CLI_REF_PATH, "utf8");
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

  const cmdSection = extractMarkdownSection(refMd, /^Command and option reference$/i);
  const aliasSection = extractMarkdownSection(refMd, /^Flag aliases and option parsing$/i);
  assert.ok(cmdSection, "Missing 'Command and option reference' section in cli-reference.md");
  assert.ok(aliasSection, "Missing 'Flag aliases and option parsing' section in cli-reference.md");

  const {
    globalCmds,
    projectSubs,
    allCommands,
    helpFlagsByCmd,
    helpAliasesByCmd,
    allHelpFlags,
    allHelpAliases,
  } = getAllCliCommandsAndHelp();

  // 1. Command and subcommand tables match CLI --help exactly
  const refGlobalCmds = new Set();
  const refProjectSubs = new Set();
  const refRowCellByCmd = new Map();
  for (const line of cmdSection.split("\n")) {
    const rowMatch = line.match(/^\|\s*`([^`]+)`\s*\|\s*([^|]+)\|$/);
    if (!rowMatch) continue;
    const tokens = rowMatch[1].trim().split(/\s+/);
    const optsCell = rowMatch[2].trim();
    if (tokens[0] === "project" && tokens[1]) {
      refProjectSubs.add(tokens[1]);
      refRowCellByCmd.set(`project ${tokens[1]}`, optsCell);
    } else if (tokens[0]) {
      refGlobalCmds.add(tokens[0]);
      refRowCellByCmd.set(tokens[0], optsCell);
    }
  }

  assert.deepEqual([...refGlobalCmds].sort(), [...globalCmds].sort());
  assert.deepEqual([...refProjectSubs].sort(), [...projectSubs].sort());

  // 2. Parse role-section and model/profile grouped option lists + aliases from cli-reference.md
  const roleBlockMatch = cmdSection.match(/Role section flags[\s\S]*?(?=\nModel and profile flags)/);
  const modelBlockMatch = cmdSection.match(/Model and profile flags[\s\S]*?(?=\n### Project team commands)/);
  assert.ok(roleBlockMatch && modelBlockMatch, "Could not locate grouped role/model flag lists in cli-reference.md");

  const roleFlags = extractAllInlineCodeFlags(roleBlockMatch[0]);
  const allModelFlags = new Set();
  const editDupOnlyModelFlags = new Set();
  for (const line of modelBlockMatch[0].split("\n")) {
    if (!/^\s*-\s+/.test(line)) continue;
    const lineFlags = extractAllInlineCodeFlags(line);
    for (const f of lineFlags) {
      allModelFlags.add(f);
      if (/edit.*duplicate\s+only/i.test(line)) {
        editDupOnlyModelFlags.add(f);
      }
    }
  }

  const refAliases = new Map();
  for (const line of aliasSection.split("\n")) {
    const m = line.match(/^\s*-\s*`(--[a-z][a-z0-9-]*)`\s*->\s*`(--[a-z][a-z0-9-]*)`/);
    if (m) refAliases.set(m[1], m[2]);
  }
  assert.deepEqual([...refAliases.entries()].sort(), [...allHelpAliases.entries()].sort());

  // 3. Per-command flag and alias parity across EVERY command (including create, edit, duplicate, and future commands)
  const mutationCommands = new Set(["create", "edit", "duplicate"]);
  for (const cmd of allCommands) {
    const key = cmd.join(" ");
    const cell = refRowCellByCmd.get(key);
    assert.ok(cell, `Missing table row for "${key}" in cli-reference.md`);

    let docFlags;
    if (key === "duplicate" && /Same mutation flags as `edit`/i.test(cell)) {
      docFlags = new Set([
        ...extractAllInlineCodeFlags(refRowCellByCmd.get("edit")),
        ...roleFlags,
        ...allModelFlags,
        "--slug",
      ]);
      docFlags.delete("--new-slug");
    } else {
      docFlags = extractAllInlineCodeFlags(cell);
      if (/role section flags/i.test(cell)) {
        for (const f of roleFlags) docFlags.add(f);
      }
      if (/model\/profile flags/i.test(cell)) {
        const excludeMatch = cell.match(/excluding\s+([^)]+)\)/i);
        const excluded = excludeMatch ? extractAllInlineCodeFlags(excludeMatch[1]) : new Set();
        for (const f of allModelFlags) {
          if (!excluded.has(f)) docFlags.add(f);
        }
        for (const f of excluded) {
          docFlags.delete(f);
        }
        if (key === "create") {
          for (const f of editDupOnlyModelFlags) {
            assert.ok(excluded.has(f), `create row in cli-reference.md should document exclusion of ${f}`);
          }
        }
      }
    }

    // Every command supports --json and --help per cli-reference.md
    docFlags.add("--json");
    docFlags.add("--help");
    if (mutationCommands.has(key)) {
      for (const alias of refAliases.keys()) docFlags.add(alias);
    }

    assert.deepEqual(
      [...docFlags].sort(),
      [...(helpFlagsByCmd.get(key) ?? [])].sort(),
      `Per-command flags for "${key}" in cli-reference.md drifted from CLI --help`,
    );

    const expectedCmdAliases = mutationCommands.has(key) ? [...refAliases.entries()].sort() : [];
    assert.deepEqual(
      [...(helpAliasesByCmd.get(key) ?? new Map()).entries()].sort(),
      expectedCmdAliases,
      `Per-command aliases for "${key}" drifted`,
    );
  }

  // 4. Every inline flag mentioned anywhere in SKILL.md or cli-reference.md must be a real CLI flag
  for (const [label, content] of [
    ["SKILL.md", skillMd],
    ["references/cli-reference.md", refMd],
  ]) {
    const mentionedFlags = extractAllInlineCodeFlags(content);
    assert.ok(mentionedFlags.size > 0, `Expected inline flags in ${label}`);
    for (const flag of mentionedFlags) {
      assert.ok(allHelpFlags.has(flag), `${label} references unknown CLI flag "${flag}"`);
    }
  }

  // 5. SKILL.md frontmatter, local file references, and cli-reference.md TOC anchors stay valid
  const fmMatch = normalizeLf(skillMd).match(/^---\n([\s\S]*?)\n---/);
  assert.ok(fmMatch, "SKILL.md missing YAML frontmatter");
  const fmName = fmMatch[1].match(/^name:\s*(.+)$/m)?.[1]?.trim();
  const fmDesc = fmMatch[1].match(/^description:\s*(.+)$/m)?.[1]?.trim();
  const fmCompat = fmMatch[1].match(/^compatibility:\s*(.+)$/m)?.[1]?.trim();
  assert.equal(fmName, manifest.id);
  assert.equal(fmName, path.basename(SKILL_DIR));
  assert.ok(fmDesc && fmDesc.length > 0, "SKILL.md frontmatter description must be non-empty");
  assert.ok(fmCompat && fmCompat.length > 0, "SKILL.md frontmatter compatibility must be non-empty");

  assert.equal(existsSync(path.join(SKILL_DIR, "references/cli-reference.md")), true);
  assert.ok(skillMd.includes("references/cli-reference.md"));
  assert.ok(skillMd.includes("scripts/paseo-engineers.mjs"));
  assert.equal(existsSync(CLI_PATH), true);

  const tocSection = extractMarkdownSection(refMd, /^Contents$/i);
  assert.ok(tocSection, "Missing Contents section in cli-reference.md");
  const headings = new Set();
  let inFence = false;
  for (const line of normalizeLf(refMd).split("\n")) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^#{2,6}\s+(.+?)\s*$/);
    if (m) headings.add(slugifyGithubHeading(m[1]));
  }
  const tocAnchors = [...tocSection.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(tocAnchors.length > 0, "Expected TOC anchor links in cli-reference.md");
  for (const anchor of tocAnchors) {
    assert.ok(headings.has(anchor), `Broken TOC anchor "#${anchor}" in cli-reference.md`);
  }
});

test("RESERVED_SLASH_COMMANDS and slug/slash regex constants match runtime, CLI, cli-reference.md, and live warnings", async () => {
  const refMd = readFileSync(CLI_REF_PATH, "utf8");
  const slashSection = extractMarkdownSection(refMd, /^Slash command eligibility/i);
  assert.ok(slashSection, "Missing Slash command eligibility section in cli-reference.md");

  // 1. Regex constants parity between runtime code and cli-reference.md
  assert.ok(
    refMd.includes(`\`${ENGINEER_SLUG_REGEX.toString()}\``),
    `cli-reference.md missing exact ENGINEER_SLUG_REGEX (${ENGINEER_SLUG_REGEX})`,
  );
  assert.ok(
    slashSection.includes(`\`${VALID_SLASH_COMMAND_NAME.toString()}\``),
    `cli-reference.md missing exact VALID_SLASH_COMMAND_NAME (${VALID_SLASH_COMMAND_NAME})`,
  );

  // 2. Multi-line safe reserved slash command list extraction with duplicate detection
  const reservedMatch = normalizeLf(slashSection).match(
    /Reserved slash command names(?:\s*\((\d+)\))?:\s*\n+([\s\S]*?)(?:\n\n|$)/,
  );
  assert.ok(reservedMatch, "Could not locate reserved slash command list in cli-reference.md");
  const rawNames = [...reservedMatch[2].matchAll(/`([a-z][a-z0-9-]*)`/g)].map((m) => m[1]);
  const refReserved = new Set(rawNames);
  assert.equal(rawNames.length, refReserved.size, "Duplicate entries in cli-reference.md reserved slash list");

  assert.equal(CLI_RESERVED_SLASH_COMMANDS, RUNTIME_RESERVED_SLASH_COMMANDS);
  assert.deepEqual(
    [...refReserved].sort(),
    [...RUNTIME_RESERVED_SLASH_COMMANDS].sort(),
    "Reserved slash commands in references/cli-reference.md drifted from runtime RESERVED_SLASH_COMMANDS",
  );
  if (reservedMatch[1]) {
    assert.equal(
      Number(reservedMatch[1]),
      RUNTIME_RESERVED_SLASH_COMMANDS.size,
      "Documented reserved slash command count in cli-reference.md is stale",
    );
  }

  // 3. Every reserved command triggers a live CLI warning on create
  await withIsolatedTempDir("paseo-engineers-reserved-drift-", async ({ engineersDir }) => {
    for (const slug of RUNTIME_RESERVED_SLASH_COMMANDS) {
      const res = invokeCli(
        ["create", "--name", `Role ${slug}`, "--slug", slug, "--provider", "codex", "--json"],
        { engineersDir },
      );
      assert.equal(res.code, 0, `create failed for reserved slug "${slug}": ${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).slug, slug);
      assert.match(res.stderr, /Warning:.*reserved/i, `Expected reserved warning for "${slug}"`);
    }
  });
});

test("JSON shapes, optional toggle keys, on-disk examples, and storage layout in cli-reference.md match real CLI and runtime", async () => {
  const skillMd = readFileSync(SKILL_MD_PATH, "utf8");
  const refMd = readFileSync(CLI_REF_PATH, "utf8");
  const storageSection = extractMarkdownSection(refMd, /^Environment variables and storage layout$/i);
  const jsonSection = extractMarkdownSection(refMd, /^JSON output shapes$/i);
  const diskSection = extractMarkdownSection(refMd, /^On-disk file formats\b/i);
  assert.ok(storageSection, "Missing storage layout section in cli-reference.md");
  assert.ok(jsonSection, "Missing JSON output shapes section in cli-reference.md");
  assert.ok(diskSection, "Missing On-disk file formats section in cli-reference.md");

  const { rootHelp, allCommands } = getAllCliCommandsAndHelp();
  const jsonBlocks = extractFencedBlocks(jsonSection, "json").map((raw) => JSON.parse(raw));
  assert.equal(jsonBlocks.length, 3, "Expected 3 fenced JSON example blocks in JSON output shapes");
  const [refEngineerObj, refGuildItem, refProjectListObj] = jsonBlocks;

  await withIsolatedTempDir("paseo-engineers-json-drift-", async ({ root, paseoHome, engineersDir, projectDir }) => {
    // 1. Global Engineer JSON keys match strict Zod schema & create/show/edit/duplicate/list outputs
    StrictEngineerSchema.parse(refEngineerObj);
    assert.deepEqual(
      Object.keys(refEngineerObj).sort(),
      Object.keys(EngineerConfigSchema.shape).sort(),
    );

    const createdRes = invokeCli(
      [
        "create",
        "--name",
        "Frontend Dev",
        "--slug",
        "frontend-dev",
        "--guilds",
        "UX,Frontend",
        "--profile",
        "fast-default",
        "--global-memory",
        "--global-skills",
        "--json",
      ],
      { engineersDir },
    );
    assert.equal(createdRes.code, 0, createdRes.stderr);
    const actualCreated = JSON.parse(createdRes.stdout);
    const actualShown = JSON.parse(invokeCli(["show", "frontend-dev", "--json"], { engineersDir }).stdout);
    const actualEdited = JSON.parse(
      invokeCli(["edit", "frontend-dev", "--goal", "Build fast UI.", "--json"], { engineersDir }).stdout,
    );
    const actualDup = JSON.parse(
      invokeCli(["duplicate", "frontend-dev", "--slug", "frontend-copy", "--json"], { engineersDir }).stdout,
    );
    const actualList = JSON.parse(invokeCli(["list", "--json"], { engineersDir }).stdout);

    for (const obj of [actualCreated, actualShown, actualEdited, actualDup, ...actualList]) {
      StrictEngineerSchema.parse(obj);
      assert.deepEqual(Object.keys(refEngineerObj).sort(), Object.keys(obj).sort());
    }

    // 2. guilds --json item keys match real CLI output
    const actualGuilds = JSON.parse(invokeCli(["guilds", "--json"], { engineersDir }).stdout);
    assert.equal(actualGuilds.length, 2);
    assert.deepEqual(Object.keys(refGuildItem).sort(), Object.keys(actualGuilds[0]).sort());

    // 3. project assign/list JSON keys match both bare and full optional toggles + missing-engineer shape
    const assignBare = JSON.parse(
      invokeCli(
        ["project", "assign", "frontend-dev", "--project", projectDir, "--instructions", "Run checks.", "--default", "--json"],
        { engineersDir },
      ).stdout,
    );
    const assignWithToggles = JSON.parse(
      invokeCli(
        [
          "project",
          "assign",
          "frontend-dev",
          "--project",
          projectDir,
          "--project-memory",
          "--mute-global-memory",
          "--project-skills",
          "--json",
        ],
        { engineersDir },
      ).stdout,
    );
    assert.equal(assignWithToggles.assigned, true);

    const assignMissing = JSON.parse(
      invokeCli(
        ["project", "assign", "ghost-eng", "--project", projectDir, "--allow-missing", "--json"],
        { engineersDir },
      ).stdout,
    );
    assert.equal(assignMissing.exists, false);

    const actualProjectList = JSON.parse(
      invokeCli(["project", "list", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.deepEqual(Object.keys(refProjectListObj).sort(), Object.keys(actualProjectList).sort());

    const feEntry = actualProjectList.engineers.find((e) => e.slug === "frontend-dev");
    const ghostEntry = actualProjectList.engineers.find((e) => e.slug === "ghost-eng");
    assert.ok(feEntry && ghostEntry);
    assert.equal(ghostEntry.exists, false);
    assert.equal(ghostEntry.name, null);
    assert.deepEqual(ghostEntry.guilds, []);

    const optionalProjectToggles = Object.keys(ProjectEngineerAssignmentSchema.shape).filter(
      (k) => k !== "instructions" && k !== "default",
    );
    assert.deepEqual(
      [...Object.keys(refProjectListObj.engineers[0]), ...optionalProjectToggles].sort(),
      Object.keys(feEntry).sort(),
    );
    for (const toggleKey of [
      ...optionalProjectToggles,
      "globalMemoryEnabled",
      "globalSkillsEnabled",
    ]) {
      assert.ok(jsonSection.includes(`\`${toggleKey}\``), `cli-reference.md JSON section missing toggle "${toggleKey}"`);
      assert.ok(skillMd.includes(`\`${toggleKey}\``), `SKILL.md missing toggle "${toggleKey}"`);
    }

    // 4. Other JSON responses bullets cover all remaining CLI commands with exact key sets and sentinels
    const actualSetInst = JSON.parse(
      invokeCli(
        ["project", "set-instructions", "frontend-dev", "--project", projectDir, "--instructions", "Updated.", "--json"],
        { engineersDir },
      ).stdout,
    );
    const actualSetDefSlug = JSON.parse(
      invokeCli(["project", "set-default", "frontend-dev", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal(actualSetDefSlug.defaultSlug, "frontend-dev");

    const actualSetDefNone = JSON.parse(
      invokeCli(["project", "set-default", "--none", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal(actualSetDefNone.defaultSlug, null);

    const actualUnassign = JSON.parse(
      invokeCli(["project", "unassign", "frontend-dev", "--project", projectDir, "--json"], { engineersDir }).stdout,
    );
    assert.equal(actualUnassign.unassigned, true);

    const actualDelete = JSON.parse(
      invokeCli(["delete", "frontend-copy", "--json"], { engineersDir }).stdout,
    );
    assert.equal(actualDelete.deleted, true);

    const otherResponses = {
      delete: actualDelete,
      "project assign": assignBare,
      "project unassign": actualUnassign,
      "project set-instructions": actualSetInst,
      "project set-default": actualSetDefNone,
    };
    const coveredByFencedBlocks = new Set(["list", "show", "create", "edit", "duplicate", "guilds", "project list"]);
    const allCoveredCmds = new Set([...coveredByFencedBlocks, ...Object.keys(otherResponses)]);
    assert.deepEqual(
      [...allCoveredCmds].sort(),
      allCommands.map((c) => c.join(" ")).sort(),
      "Every CLI command must have a documented JSON shape checked by drift tests",
    );

    for (const [cmdLabel, actualObj] of Object.entries(otherResponses)) {
      const escaped = cmdLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const lineMatch = normalizeLf(jsonSection).match(new RegExp(`^- \`${escaped}\`:\\s*\`\\{([^\\n]+)\\}\``, "m"));
      assert.ok(lineMatch, `Missing JSON response summary for "${cmdLabel}" in cli-reference.md`);
      // Match only JSON object property keys (preceded by start/comma/space, not by colon)
      const docKeys = [
        ...lineMatch[1].matchAll(/(?:^|[,{])\s*"([a-zA-Z0-9_]+)"(?=\s*(?:[:,}]|$))/g),
      ].map((m) => m[1]);
      assert.deepEqual(
        [...new Set(docKeys)].sort(),
        Object.keys(actualObj).sort(),
        `JSON response keys for "${cmdLabel}" in cli-reference.md drifted from real CLI output`,
      );
    }

    // 5. On-disk Markdown and JSON reference examples parse strictly and round-trip canonically
    const mdBlocks = extractFencedBlocks(diskSection, "markdown");
    const diskJsonBlocks = extractFencedBlocks(diskSection, "json");
    assert.equal(mdBlocks.length, 1, "Expected 1 fenced markdown example in On-disk file formats");
    assert.equal(diskJsonBlocks.length, 1, "Expected 1 fenced json example in On-disk file formats");

    const parsedRefMd = parseEngineerMarkdown(mdBlocks[0], "frontend-dev");
    StrictEngineerSchema.parse(parsedRefMd);
    assert.equal(serializeEngineerMarkdown(parsedRefMd), mdBlocks[0]);

    const parsedRefTeam = parseProjectTeam(diskJsonBlocks[0]);
    StrictProjectTeamSchema.parse(parsedRefTeam);
    for (const assignment of Object.values(parsedRefTeam.engineers)) {
      ProjectEngineerAssignmentSchema.strict().parse(assignment);
    }
    assert.equal(serializeProjectTeam(parsedRefTeam), diskJsonBlocks[0]);

    // 6. Documented env vars and storage paths in cli-reference.md and SKILL.md match CLI & server helpers
    for (const envVar of ["PASEO_ENGINEERS_DIR", "PASEO_HOME"]) {
      assert.ok(storageSection.includes(`\`${envVar}\``), `cli-reference.md storage table missing ${envVar}`);
      assert.ok(rootHelp.includes(envVar), `CLI root --help missing ${envVar}`);
      assert.ok(skillMd.includes(`\`${envVar}\``), `SKILL.md missing ${envVar}`);
    }

    const expectedEngineersDir = getEngineersDir({ PASEO_HOME: paseoHome });
    const expectedTeamFile = getProjectTeamFilePath(projectDir);
    const engineersRel = path.relative(paseoHome, expectedEngineersDir).split(path.sep).join("/");
    const teamFileRel = path.relative(projectDir, expectedTeamFile).split(path.sep).join("/");

    assert.ok(storageSection.includes(`${engineersRel}/<slug>.md`), `cli-reference.md missing ${engineersRel}/<slug>.md`);
    assert.ok(skillMd.includes(`${engineersRel}/<slug>.md`), `SKILL.md missing ${engineersRel}/<slug>.md`);
    assert.ok(storageSection.includes(teamFileRel), `cli-reference.md missing ${teamFileRel}`);
    assert.ok(skillMd.includes(teamFileRel), `SKILL.md missing ${teamFileRel}`);

    const prevHome = process.env.PASEO_HOME;
    const prevDir = process.env.PASEO_ENGINEERS_DIR;
    try {
      process.env.PASEO_HOME = paseoHome;
      delete process.env.PASEO_ENGINEERS_DIR;
      invalidateEngineersCache();
      const knowledgeRootRel = path
        .relative(paseoHome, getGlobalKnowledgeRoot())
        .split(path.sep)
        .join("/");
      for (const expectedRel of [
        `${knowledgeRootRel}/memory/<slug>/`,
        `${knowledgeRootRel}/skills/<slug>/`,
        `${knowledgeRootRel}/skills/_shared/`,
        ".paseo/engineers/<slug>/",
      ]) {
        assert.ok(
          storageSection.includes(expectedRel),
          `cli-reference.md storage table missing "${expectedRel}"`,
        );
      }
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      if (prevDir === undefined) delete process.env.PASEO_ENGINEERS_DIR;
      else process.env.PASEO_ENGINEERS_DIR = prevDir;
      invalidateEngineersCache();
    }
  });
});
