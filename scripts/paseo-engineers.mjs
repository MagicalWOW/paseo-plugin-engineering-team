#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ENGINEER_SLUG_REGEX,
  normalizeGuilds,
  parseEngineerMarkdown,
  parseProjectTeam,
  serializeEngineerMarkdown,
  serializeProjectTeam,
  slugify,
  validateProviderOptions as validateCanonicalProviderOptions,
} from "../server/engineer-format.mjs";

export {
  ENGINEER_SLUG_REGEX,
  normalizeGuilds,
  parseEngineerMarkdown,
  serializeEngineerMarkdown,
  slugify,
};

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** Resolve the global engineers directory from environment variables or default ~/.paseo. */
export function getEngineersDir(env = process.env) {
  const override = env.PASEO_ENGINEERS_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const paseoHome = env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(path.resolve(paseoHome), "paseo-engineers", "engineers");
}

/** Validate an engineer slug and return it, or throw CliError. */
export function validateSlug(slug, label = "slug") {
  const value = String(slug ?? "").trim();
  if (!value || !ENGINEER_SLUG_REGEX.test(value)) {
    throw new CliError(
      `Invalid ${label} "${value}". Must match ${ENGINEER_SLUG_REGEX} (lowercase letters, digits, hyphens, underscores; starting with a letter or digit).`,
    );
  }
  return value;
}

/** Validate providerOptions map values (string | number | boolean | null). */
export function validateProviderOptions(input) {
  try {
    return validateCanonicalProviderOptions(input);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
}

function parseCliOptionValue(rawVal) {
  const trimmed = String(rawVal ?? "").trim();
  if (trimmed === "") return "";

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // Keep literal value when not a single valid JSON string.
    }
  }

  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      throw new CliError(`Non-finite numeric option value "${trimmed}".`);
    }
    return num;
  }

  return trimmed;
}

/** Parse a `--set-option key=value` string into `[key, typedValue]`. */
export function parseOptionAssignment(raw) {
  const eqIndex = String(raw).indexOf("=");
  if (eqIndex <= 0) {
    throw new CliError(`Invalid --set-option value "${raw}". Expected key=value.`);
  }
  const key = raw.slice(0, eqIndex).trim();
  const rawVal = raw.slice(eqIndex + 1);
  if (!key) {
    throw new CliError(`Invalid --set-option value "${raw}". Key cannot be empty.`);
  }
  return [key, parseCliOptionValue(rawVal)];
}

function assertSafeRegularFileSync(filePath, label = "file") {
  if (!fs.existsSync(filePath)) {
    // Also check lstat in case of dangling symlink.
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        throw new CliError(`Refusing to access symlinked ${label}: ${filePath}`);
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
    }
    return false;
  }
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new CliError(`Refusing to access symlinked ${label}: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new CliError(`Refusing to access non-regular ${label}: ${filePath}`);
  }
  return true;
}

function assertSafeProjectTeamLocationSync(projectPath) {
  const dotPaseoDir = path.join(projectPath, ".paseo");
  const teamFile = path.join(dotPaseoDir, "engineers.json");
  try {
    const dirStat = fs.lstatSync(dotPaseoDir);
    if (dirStat.isSymbolicLink()) {
      throw new CliError(`Refusing to access symlinked ".paseo" directory in ${projectPath}`);
    }
    if (!dirStat.isDirectory()) {
      throw new CliError(`Refusing to access ".paseo" in ${projectPath}: path is not a directory.`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    if (err && err.code !== "ENOENT") throw err;
    return teamFile;
  }
  assertSafeRegularFileSync(teamFile, ".paseo/engineers.json");
  return teamFile;
}

/** Write a file atomically via temp file + rename in the same directory. */
export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  assertSafeRegularFileSync(filePath);
  const tmpName = `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    assertSafeRegularFileSync(filePath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}

export function getEngineerFilePath(slug, engineersDir = getEngineersDir()) {
  const validSlug = validateSlug(slug);
  return path.join(engineersDir, `${validSlug}.md`);
}

function listExistingEngineerSlugs(engineersDir) {
  const slugs = new Set();
  if (!fs.existsSync(engineersDir)) return slugs;
  const entries = fs.readdirSync(engineersDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    const stem = entry.name.slice(0, -3);
    if (ENGINEER_SLUG_REGEX.test(stem)) {
      slugs.add(stem.toLowerCase());
    }
  }
  return slugs;
}

export function loadAllEngineers(engineersDir = getEngineersDir()) {
  if (!fs.existsSync(engineersDir)) return [];
  const entries = fs.readdirSync(engineersDir, { withFileTypes: true });
  const engineers = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const fallbackSlug = entry.name.slice(0, -3);
    if (!ENGINEER_SLUG_REGEX.test(fallbackSlug)) continue;
    const filePath = path.join(engineersDir, entry.name);
    try {
      assertSafeRegularFileSync(filePath, "engineer file");
      const content = fs.readFileSync(filePath, "utf8");
      engineers.push(parseEngineerMarkdown(content, fallbackSlug));
    } catch (err) {
      console.error(
        `[paseo-engineers] Skipping unreadable or malformed engineer file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  engineers.sort((a, b) => a.slug.localeCompare(b.slug));
  return engineers;
}

export function loadEngineer(slug, engineersDir = getEngineersDir()) {
  const validSlug = validateSlug(slug);
  const filePath = getEngineerFilePath(validSlug, engineersDir);
  if (!assertSafeRegularFileSync(filePath, "engineer file")) return null;
  const content = fs.readFileSync(filePath, "utf8");
  return parseEngineerMarkdown(content, validSlug);
}

export function saveEngineer(engineer, engineersDir = getEngineersDir()) {
  const filePath = getEngineerFilePath(engineer.slug, engineersDir);
  assertSafeRegularFileSync(filePath, "engineer file");
  let markdown;
  try {
    markdown = serializeEngineerMarkdown(engineer);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
  atomicWriteFile(filePath, markdown);
  return filePath;
}

/** Resolve project root: explicit --project, or walk up to git root (repo or worktree), or cwd. */
export function resolveProjectRoot(explicitProject, cwd = process.cwd()) {
  const baseCwd = path.resolve(cwd);
  const explicit = typeof explicitProject === "string" ? explicitProject.trim() : "";
  if (explicit) {
    return path.resolve(baseCwd, explicit);
  }
  let dir = baseCwd;
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return baseCwd;
    }
    dir = parent;
  }
}

export function getProjectTeamFilePath(projectPath) {
  return path.join(projectPath, ".paseo", "engineers.json");
}

export function loadProjectTeam(projectPath) {
  const teamFile = assertSafeProjectTeamLocationSync(projectPath);
  if (!fs.existsSync(teamFile)) {
    return { version: 1, engineers: {} };
  }
  const raw = fs.readFileSync(teamFile, "utf8");
  try {
    return parseProjectTeam(raw);
  } catch (err) {
    throw new CliError(
      `Failed to parse ${teamFile}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function saveProjectTeam(projectPath, teamConfig) {
  const teamFile = assertSafeProjectTeamLocationSync(projectPath);
  let serialized;
  try {
    serialized = serializeProjectTeam(teamConfig);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
  atomicWriteFile(teamFile, serialized);
  return teamFile;
}

export function aggregateGuilds(engineers) {
  const map = new Map();
  for (const eng of engineers) {
    for (const guildName of eng.guilds) {
      const guildSlug = slugify(guildName);
      if (!guildSlug) continue;
      let entry = map.get(guildSlug);
      if (!entry) {
        entry = { name: guildName, slug: guildSlug, engineerSlugs: [] };
        map.set(guildSlug, entry);
      }
      if (!entry.engineerSlugs.includes(eng.slug)) {
        entry.engineerSlugs.push(eng.slug);
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((g) => ({
      name: g.name,
      slug: g.slug,
      engineerSlugs: g.engineerSlugs.sort(),
      count: g.engineerSlugs.length,
    }));
}

function parseArgv(argv, spec) {
  const values = {};
  const positionals = [];
  const multiFlags = new Set(spec.multi ?? []);
  const booleanFlags = new Set(["help", "json", ...(spec.booleans ?? [])]);
  const valueFlags = new Set(spec.values ?? []);
  const aliases = {
    "-h": "--help",
    ...(spec.aliases ?? {}),
  };

  for (let i = 0; i < argv.length; i += 1) {
    let token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (aliases[token]) {
      token = aliases[token];
    }

    if (token.startsWith("--")) {
      let name = token.slice(2);
      let inlineValue;
      const eqIdx = name.indexOf("=");
      if (eqIdx !== -1) {
        inlineValue = name.slice(eqIdx + 1);
        name = name.slice(0, eqIdx);
      }

      if (aliases[`--${name}`]) {
        name = aliases[`--${name}`].slice(2);
      }

      if (booleanFlags.has(name)) {
        if (inlineValue !== undefined) {
          throw new CliError(`Option --${name} does not accept a value.`);
        }
        values[name] = true;
        continue;
      }

      if (valueFlags.has(name) || multiFlags.has(name)) {
        let val = inlineValue;
        if (val === undefined) {
          if (i + 1 >= argv.length) {
            throw new CliError(`Option --${name} requires a value.`);
          }
          val = argv[i + 1];
          i += 1;
        }
        if (multiFlags.has(name)) {
          if (!values[name]) values[name] = [];
          values[name].push(val);
        } else {
          values[name] = val;
        }
        continue;
      }

      throw new CliError(`Unknown option: --${name}.`);
    }

    if (token.startsWith("-") && token !== "-") {
      throw new CliError(`Unknown option: ${token}.`);
    }

    positionals.push(token);
  }

  return { values, positionals };
}

function readTextSource(inlineValue, filePath, flagLabel, stdinState, cwd = process.cwd()) {
  if (inlineValue !== undefined && filePath !== undefined) {
    throw new CliError(`Cannot pass both --${flagLabel} and --${flagLabel}-file.`);
  }
  if (inlineValue !== undefined) return inlineValue;
  if (filePath === undefined) return undefined;
  if (filePath === "-") {
    if (stdinState.used) {
      throw new CliError("Standard input (-) can only be used for one file flag per command.");
    }
    stdinState.used = true;
    return fs.readFileSync(0, "utf8").replace(/\r\n/g, "\n").trimEnd();
  }
  const resolved = path.resolve(cwd, filePath);
  if (!fs.existsSync(resolved)) {
    throw new CliError(`File not found for --${flagLabel}-file: ${resolved}`);
  }
  return fs.readFileSync(resolved, "utf8").replace(/\r\n/g, "\n").trimEnd();
}

function splitCsvGuilds(rawList) {
  const out = [];
  for (const raw of rawList ?? []) {
    for (const part of String(raw).split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

const SHARED_MUTATION_VALUE_FLAGS = [
  "name",
  "goal",
  "goal-file",
  "job-description",
  "job-description-file",
  "success-criteria",
  "success-criteria-file",
  "when-to-call",
  "when-to-call-file",
  "what-not-to-do",
  "what-not-to-do-file",
  "provider",
  "model",
  "mode",
  "thinking",
  "profile",
  "provider-options",
];

const SHARED_MUTATION_MULTI_FLAGS = [
  "guilds",
  "add-guild",
  "remove-guild",
  "set-option",
  "unset-option",
];

const SHARED_MUTATION_BOOLEAN_FLAGS = [
  "global-memory",
  "no-global-memory",
  "global-skills",
  "no-global-skills",
];

const SHARED_MUTATION_ALIASES = {
  "--guild": "--guilds",
  "--mode-id": "--mode",
  "--thinking-option-id": "--thinking",
  "--agent-profile-id": "--profile",
};

function resolveBooleanFlag(values, positiveFlag, negativeFlag, fallback) {
  if (values[positiveFlag] && values[negativeFlag]) {
    throw new CliError(`Cannot pass both --${positiveFlag} and --${negativeFlag}.`);
  }
  if (values[positiveFlag]) return true;
  if (values[negativeFlag]) return false;
  return fallback;
}

/** Apply edit/duplicate mutation options onto a base engineer config. */
function applyEngineerMutationOptions(base, values, resolvedSlug, resolvedName, cwd = process.cwd()) {
  const stdinState = { used: false };
  const goal = readTextSource(values.goal, values["goal-file"], "goal", stdinState, cwd);
  const jobDescription = readTextSource(
    values["job-description"],
    values["job-description-file"],
    "job-description",
    stdinState,
    cwd,
  );
  const successCriteria = readTextSource(
    values["success-criteria"],
    values["success-criteria-file"],
    "success-criteria",
    stdinState,
    cwd,
  );
  const whenToCall = readTextSource(
    values["when-to-call"],
    values["when-to-call-file"],
    "when-to-call",
    stdinState,
    cwd,
  );
  const whatNotToDo = readTextSource(
    values["what-not-to-do"],
    values["what-not-to-do-file"],
    "what-not-to-do",
    stdinState,
    cwd,
  );

  let guilds = [...base.guilds];
  if (values.guilds !== undefined) {
    guilds = normalizeGuilds(splitCsvGuilds(values.guilds));
  }
  if (values["add-guild"]) {
    guilds = normalizeGuilds([...guilds, ...splitCsvGuilds(values["add-guild"])]);
  }
  if (values["remove-guild"]) {
    const toRemove = new Set(splitCsvGuilds(values["remove-guild"]).map((g) => slugify(g)));
    guilds = guilds.filter((g) => !toRemove.has(slugify(g)));
  }

  let providerOptions = { ...base.providerOptions };
  if (values["provider-options"] !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(values["provider-options"]);
    } catch (err) {
      throw new CliError(`Invalid JSON for --provider-options: ${err.message}`);
    }
    providerOptions = validateProviderOptions(parsed);
  }
  for (const rawOpt of values["set-option"] ?? []) {
    const [k, v] = parseOptionAssignment(rawOpt);
    providerOptions[k] = v;
  }
  for (const key of values["unset-option"] ?? []) {
    delete providerOptions[key];
  }

  let modelConfigMode = base.modelConfigMode;
  let agentProfileId = base.agentProfileId;
  let provider = base.provider;

  if (values.provider !== undefined) {
    provider = values.provider.trim();
  }
  if (values.profile !== undefined) {
    agentProfileId = values.profile.trim();
  }

  if (values["clear-profile"]) {
    agentProfileId = "";
    modelConfigMode = "custom";
  } else if (values.provider !== undefined) {
    modelConfigMode = "custom";
  } else if (values.profile !== undefined) {
    modelConfigMode = agentProfileId ? "profile" : "custom";
  }

  if (!resolvedName) {
    throw new CliError("Engineer name cannot be empty.");
  }

  const globalMemoryEnabled = resolveBooleanFlag(
    values,
    "global-memory",
    "no-global-memory",
    base.globalMemoryEnabled,
  );
  const globalSkillsEnabled = resolveBooleanFlag(
    values,
    "global-skills",
    "no-global-skills",
    base.globalSkillsEnabled,
  );

  return {
    slug: resolvedSlug,
    name: resolvedName,
    guilds,
    goal: goal !== undefined ? goal.trim() : base.goal,
    jobDescription: jobDescription !== undefined ? jobDescription.trim() : base.jobDescription,
    successCriteria:
      successCriteria !== undefined ? successCriteria.trim() : (base.successCriteria ?? ""),
    whenToCall: whenToCall !== undefined ? whenToCall.trim() : base.whenToCall,
    whatNotToDo: whatNotToDo !== undefined ? whatNotToDo.trim() : base.whatNotToDo,
    modelConfigMode,
    agentProfileId,
    provider,
    model: values.model !== undefined ? values.model.trim() : base.model,
    modeId: values.mode !== undefined ? values.mode.trim() : base.modeId,
    thinkingOptionId:
      values.thinking !== undefined ? values.thinking.trim() : base.thinkingOptionId,
    providerOptions: validateProviderOptions(providerOptions),
    ...(globalMemoryEnabled !== undefined ? { globalMemoryEnabled } : {}),
    ...(globalSkillsEnabled !== undefined ? { globalSkillsEnabled } : {}),
  };
}

function formatModelSummary(eng) {
  if (eng.modelConfigMode === "profile") {
    return eng.agentProfileId ? `profile:${eng.agentProfileId}` : "profile:(unset)";
  }
  const spec = eng.provider
    ? eng.model
      ? `${eng.provider}/${eng.model}`
      : eng.provider
    : "(default)";
  const extras = [];
  if (eng.modeId) extras.push(`mode=${eng.modeId}`);
  if (eng.thinkingOptionId) extras.push(`thinking=${eng.thinkingOptionId}`);
  return extras.length > 0 ? `${spec} (${extras.join(", ")})` : spec;
}

function formatTable(headers, rows) {
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...rows.map((r) => String(r[idx] ?? "").length)),
  );
  const fmtRow = (cols) =>
    cols.map((c, idx) => String(c ?? "").padEnd(widths[idx])).join("  ").trimEnd();
  return [fmtRow(headers), fmtRow(widths.map((w) => "-".repeat(w))), ...rows.map(fmtRow)].join(
    "\n",
  );
}

const HELP_TEXT = {
  root: `paseo-engineers - manage global Engineers, guilds, and project team assignments

Usage:
  paseo-engineers <command> [options]

Commands:
  list                      List global engineers
  show <slug>               Show full details for an engineer
  create                    Create a global engineer
  edit <slug>               Edit an existing global engineer
  duplicate <slug>          Duplicate a global engineer
  delete <slug>             Delete a global engineer
  guilds                    List all guilds across global engineers
  project <subcommand>      Manage engineers assigned to a project

Global options:
  --json                    Output machine-readable JSON
  -h, --help                Show help for a command

Environment:
  PASEO_ENGINEERS_DIR       Override global engineers directory
  PASEO_HOME                Override Paseo home directory (default: ~/.paseo)

Run "paseo-engineers <command> --help" for command options.`,

  list: `Usage: paseo-engineers list [--guild <guild>] [--json]

List all global engineers stored in the engineers directory.

Options:
  --guild <guild>           Filter engineers belonging to this guild
  --json                    Output JSON array
  -h, --help                Show this help`,

  show: `Usage: paseo-engineers show <slug> [--json]

Show full configuration and prompt sections for a global engineer.

Options:
  --json                    Output JSON object
  -h, --help                Show this help`,

  create: `Usage: paseo-engineers create --name <name> [options]

Create a new global engineer definition file (<slug>.md).

Options:
  --name <name>                     Engineer display name (required)
  --slug <slug>                     Engineer slug (auto-derived from name if omitted)
  --guilds <csv>                    Comma-separated guild names (repeatable)
  --goal <text>                     Goal section text
  --goal-file <path>                Read Goal section from file (or "-" for stdin)
  --job-description <text>          Job Description section text
  --job-description-file <path>     Read Job Description from file (or "-" for stdin)
  --success-criteria <text>         Success Criteria section text
  --success-criteria-file <path>    Read Success Criteria from file (or "-" for stdin)
  --when-to-call <text>             When to Call section text
  --when-to-call-file <path>        Read When to Call from file (or "-" for stdin)
  --what-not-to-do <text>           What Not to Do section text
  --what-not-to-do-file <path>      Read What Not to Do from file (or "-" for stdin)
  --profile <id>                    Use a Paseo profile ID (sets modelConfigMode to profile)
  --provider <provider>             Provider ID (sets modelConfigMode to custom)
  --model <model>                   Model ID
  --mode <id>                       Mode ID
  --thinking <id>                   Thinking option ID
  --provider-options <json>         Provider options as a JSON object
  --set-option <key=value>          Set a single provider option (repeatable)
  --global-memory                   Enable global engineer memory (default: on)
  --no-global-memory                Disable global engineer memory
  --global-skills                   Enable global engineer skills (default: on)
  --no-global-skills                Disable global engineer skills
  --json                            Output created engineer as JSON
  -h, --help                        Show this help`,

  edit: `Usage: paseo-engineers edit <slug> [options]

Update fields on an existing global engineer.

Options:
  --new-slug <slug>                 Rename engineer slug and markdown filename
  --name <name>                     Update display name
  --guilds <csv>                    Replace all guilds (empty string clears guilds)
  --add-guild <guild>               Add a guild (repeatable)
  --remove-guild <guild>            Remove a guild (repeatable)
  --goal <text>                     Update Goal section
  --goal-file <path>                Read Goal section from file (or "-" for stdin)
  --job-description <text>          Update Job Description section
  --job-description-file <path>     Read Job Description from file (or "-" for stdin)
  --success-criteria <text>         Update Success Criteria section
  --success-criteria-file <path>    Read Success Criteria from file (or "-" for stdin)
  --when-to-call <text>             Update When to Call section
  --when-to-call-file <path>        Read When to Call from file (or "-" for stdin)
  --what-not-to-do <text>           Update What Not to Do section
  --what-not-to-do-file <path>      Read What Not to Do from file (or "-" for stdin)
  --profile <id>                    Set Paseo profile ID (switches to profile mode unless --provider is given)
  --clear-profile                   Clear Paseo profile ID and switch to custom mode
  --provider <provider>             Update provider ID (switches to custom mode)
  --model <model>                   Update model ID
  --mode <id>                       Update mode ID
  --thinking <id>                   Update thinking option ID
  --provider-options <json>         Replace provider options with JSON object
  --set-option <key=value>          Set a single provider option (repeatable)
  --unset-option <key>              Remove a provider option key (repeatable)
  --global-memory                   Enable global engineer memory (default: on)
  --no-global-memory                Disable global engineer memory
  --global-skills                   Enable global engineer skills (default: on)
  --no-global-skills                Disable global engineer skills
  --json                            Output updated engineer as JSON
  -h, --help                        Show this help`,

  delete: `Usage: paseo-engineers delete <slug> [--json]

Delete a global engineer markdown file.

Options:
  --json                    Output JSON result
  -h, --help                Show this help`,

  duplicate: `Usage: paseo-engineers duplicate <source-slug> [options]

Duplicate an existing global engineer into a new markdown file (<new-slug>.md).
If --name and --slug are omitted, generates "<Name> Copy" and a unique "<slug>-copy" slug.

Options:
  --name <name>                     New display name (default: "<Source Name> Copy")
  --slug <slug>                     New engineer slug (auto-derived if omitted)
  --guilds <csv>                    Replace all guilds (empty string clears guilds)
  --add-guild <guild>               Add a guild (repeatable)
  --remove-guild <guild>            Remove a guild (repeatable)
  --goal <text>                     Override Goal section
  --goal-file <path>                Read Goal section from file (or "-" for stdin)
  --job-description <text>          Override Job Description section
  --job-description-file <path>     Read Job Description from file (or "-" for stdin)
  --success-criteria <text>         Override Success Criteria section
  --success-criteria-file <path>    Read Success Criteria from file (or "-" for stdin)
  --when-to-call <text>             Override When to Call section
  --when-to-call-file <path>        Read When to Call from file (or "-" for stdin)
  --what-not-to-do <text>           Override What Not to Do section
  --what-not-to-do-file <path>      Read What Not to Do from file (or "-" for stdin)
  --profile <id>                    Set Paseo profile ID (switches to profile mode unless --provider is given)
  --clear-profile                   Clear Paseo profile ID and switch to custom mode
  --provider <provider>             Override provider ID (switches to custom mode)
  --model <model>                   Override model ID
  --mode <id>                       Override mode ID
  --thinking <id>                   Override thinking option ID
  --provider-options <json>         Replace provider options with JSON object
  --set-option <key=value>          Set a single provider option (repeatable)
  --unset-option <key>              Remove a provider option key (repeatable)
  --global-memory                   Enable global engineer memory on copy
  --no-global-memory                Disable global engineer memory on copy
  --global-skills                   Enable global engineer skills on copy
  --no-global-skills                Disable global engineer skills on copy
  --json                            Output duplicated engineer as JSON
  -h, --help                        Show this help`,

  guilds: `Usage: paseo-engineers guilds [--json]

List all guilds referenced by global engineers.

Options:
  --json                    Output JSON array
  -h, --help                Show this help`,

  project: `Usage: paseo-engineers project <subcommand> [options]

Manage project team assignments stored in <project>/.paseo/engineers.json.
Defaults --project to the current git repository root (or current directory if not in a git repo).

Subcommands:
  list                              List engineers assigned to a project
  assign <slug>                     Assign a global engineer to a project
  unassign <slug>                   Remove an engineer from a project
  set-instructions <slug>           Set project-specific instructions for an assigned engineer
  set-default <slug | --none>       Set or clear the default engineer for new workspaces

Run "paseo-engineers project <subcommand> --help" for options.`,

  "project list": `Usage: paseo-engineers project list [--project <path>] [--json]

List engineers assigned to a project, whether each exists globally, and their project instructions.

Options:
  --project <path>          Target project directory (default: git root or cwd)
  --json                    Output JSON object
  -h, --help                Show this help`,

  "project assign": `Usage: paseo-engineers project assign <slug> [options]

Assign an engineer to a project in <project>/.paseo/engineers.json.

Options:
  --project <path>                  Target project directory (default: git root or cwd)
  --instructions <text>             Project-specific instructions
  --instructions-file <path>        Read instructions from file (or "-" for stdin)
  --default                         Mark this engineer as the default for new workspaces
  --no-default                      Clear the default flag on this engineer
  --project-memory                  Enable project-scoped engineer memory (default: on)
  --no-project-memory               Disable project-scoped engineer memory
  --mute-global-memory              Mute global memory in this project (default: unmuted)
  --no-mute-global-memory           Unmute global memory in this project
  --project-skills                  Enable project-scoped engineer skills (default: on)
  --no-project-skills               Disable project-scoped engineer skills
  --allow-missing                   Allow assigning a slug that does not exist globally
  --json                            Output JSON result
  -h, --help                        Show this help`,

  "project unassign": `Usage: paseo-engineers project unassign <slug> [--project <path>] [--json]

Unassign an engineer from a project in <project>/.paseo/engineers.json.

Options:
  --project <path>          Target project directory (default: git root or cwd)
  --json                    Output JSON result
  -h, --help                Show this help`,

  "project set-instructions": `Usage: paseo-engineers project set-instructions <slug> [options]

Update project-specific instructions for an engineer already assigned to the project.

Options:
  --project <path>                  Target project directory (default: git root or cwd)
  --instructions <text>             Project-specific instructions
  --instructions-file <path>        Read instructions from file (or "-" for stdin)
  --json                            Output JSON result
  -h, --help                        Show this help`,

  "project set-default": `Usage: paseo-engineers project set-default (<slug> | --none) [options]

Set or clear the default engineer pre-selected in the New workspace dialog for a project.
Only one engineer per project can be the default.

Options:
  --project <path>                  Target project directory (default: git root or cwd)
  --none                            Clear the default engineer for this project
  --json                            Output JSON result
  -h, --help                        Show this help`,
};

function printJson(value, stdout) {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function cmdList(argv, ctx) {
  const { values, positionals } = parseArgv(argv, { values: ["guild"] });
  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.list}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    throw new CliError(`Unexpected argument: ${positionals[0]}`);
  }
  let engineers = loadAllEngineers(ctx.engineersDir);
  if (values.guild) {
    const targetGuild = slugify(values.guild);
    engineers = engineers.filter((e) => e.guilds.some((g) => slugify(g) === targetGuild));
  }

  if (values.json) {
    printJson(engineers, ctx.stdout);
    return 0;
  }

  if (engineers.length === 0) {
    ctx.stdout.write(
      values.guild
        ? `No engineers found in guild "${values.guild}".\n`
        : "No engineers found.\n",
    );
    return 0;
  }

  const rows = engineers.map((e) => [
    e.slug,
    e.name,
    e.guilds.length > 0 ? e.guilds.join(", ") : "-",
    formatModelSummary(e),
  ]);
  ctx.stdout.write(`${formatTable(["SLUG", "NAME", "GUILDS", "MODEL"], rows)}\n`);
  return 0;
}

function cmdShow(argv, ctx) {
  const { values, positionals } = parseArgv(argv, {});
  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.show}\n`);
    return 0;
  }
  if (positionals.length !== 1) {
    throw new CliError("Usage: paseo-engineers show <slug> [--json]");
  }
  const slug = validateSlug(positionals[0]);
  const engineer = loadEngineer(slug, ctx.engineersDir);
  if (!engineer) {
    throw new CliError(`Engineer "${slug}" not found in ${ctx.engineersDir}.`);
  }

  if (values.json) {
    printJson(engineer, ctx.stdout);
    return 0;
  }

  const lines = [
    `Slug:    ${engineer.slug}`,
    `Name:    ${engineer.name}`,
    `Guilds:  ${engineer.guilds.length > 0 ? engineer.guilds.join(", ") : "-"}`,
    `Config:  ${formatModelSummary(engineer)}`,
  ];
  if (Object.keys(engineer.providerOptions).length > 0) {
    lines.push(`Options: ${JSON.stringify(engineer.providerOptions)}`);
  }
  if (engineer.globalMemoryEnabled !== undefined || engineer.globalSkillsEnabled !== undefined) {
    lines.push(
      `Global:  memory=${engineer.globalMemoryEnabled !== false ? "on" : "off"}, skills=${engineer.globalSkillsEnabled !== false ? "on" : "off"}`,
    );
  }
  const sections = [
    ["Goal", engineer.goal],
    ["Job Description", engineer.jobDescription],
    ["Success Criteria", engineer.successCriteria],
    ["When to Call", engineer.whenToCall],
    ["What Not to Do", engineer.whatNotToDo],
  ];
  for (const [title, text] of sections) {
    lines.push("", `${title}:`, text || "(empty)");
  }
  ctx.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

function cmdCreate(argv, ctx) {
  const { values, positionals } = parseArgv(argv, {
    booleans: SHARED_MUTATION_BOOLEAN_FLAGS,
    values: [
      "name",
      "slug",
      "goal",
      "goal-file",
      "job-description",
      "job-description-file",
      "success-criteria",
      "success-criteria-file",
      "when-to-call",
      "when-to-call-file",
      "what-not-to-do",
      "what-not-to-do-file",
      "provider",
      "model",
      "mode",
      "thinking",
      "profile",
      "provider-options",
    ],
    multi: ["guilds", "set-option"],
    aliases: {
      "--guild": "--guilds",
      ...SHARED_MUTATION_ALIASES,
    },
  });

  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.create}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    throw new CliError(`Unexpected argument: ${positionals[0]}`);
  }
  if (!values.name || !values.name.trim()) {
    throw new CliError("Missing required option: --name <name>.");
  }

  const name = values.name.trim();
  const slug = validateSlug(values.slug ?? slugify(name));
  const existingPath = getEngineerFilePath(slug, ctx.engineersDir);
  if (fs.existsSync(existingPath)) {
    throw new CliError(
      `Engineer "${slug}" already exists at ${existingPath}. Use "paseo-engineers edit ${slug}" to update it.`,
    );
  }

  const stdinState = { used: false };
  const goal = readTextSource(values.goal, values["goal-file"], "goal", stdinState, ctx.cwd) ?? "";
  const jobDescription =
    readTextSource(
      values["job-description"],
      values["job-description-file"],
      "job-description",
      stdinState,
      ctx.cwd,
    ) ?? "";
  const successCriteria =
    readTextSource(
      values["success-criteria"],
      values["success-criteria-file"],
      "success-criteria",
      stdinState,
      ctx.cwd,
    ) ?? "";
  const whenToCall =
    readTextSource(
      values["when-to-call"],
      values["when-to-call-file"],
      "when-to-call",
      stdinState,
      ctx.cwd,
    ) ?? "";
  const whatNotToDo =
    readTextSource(
      values["what-not-to-do"],
      values["what-not-to-do-file"],
      "what-not-to-do",
      stdinState,
      ctx.cwd,
    ) ?? "";

  let providerOptions = {};
  if (values["provider-options"] !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(values["provider-options"]);
    } catch (err) {
      throw new CliError(`Invalid JSON for --provider-options: ${err.message}`);
    }
    providerOptions = validateProviderOptions(parsed);
  }
  for (const rawOpt of values["set-option"] ?? []) {
    const [k, v] = parseOptionAssignment(rawOpt);
    providerOptions[k] = v;
  }

  const hasProfile = values.profile !== undefined && values.profile.trim() !== "";
  const hasProvider = values.provider !== undefined && values.provider.trim() !== "";
  const modelConfigMode = hasProfile && !hasProvider ? "profile" : "custom";

  const globalMemoryEnabled = resolveBooleanFlag(
    values,
    "global-memory",
    "no-global-memory",
    undefined,
  );
  const globalSkillsEnabled = resolveBooleanFlag(
    values,
    "global-skills",
    "no-global-skills",
    undefined,
  );

  const engineer = {
    slug,
    name,
    guilds: normalizeGuilds(splitCsvGuilds(values.guilds)),
    goal: goal.trim(),
    jobDescription: jobDescription.trim(),
    successCriteria: successCriteria.trim(),
    whenToCall: whenToCall.trim(),
    whatNotToDo: whatNotToDo.trim(),
    modelConfigMode,
    agentProfileId: values.profile?.trim() ?? "",
    provider: values.provider?.trim() ?? "",
    model: values.model?.trim() ?? "",
    modeId: values.mode?.trim() ?? "",
    thinkingOptionId: values.thinking?.trim() ?? "",
    providerOptions: validateProviderOptions(providerOptions),
    ...(globalMemoryEnabled !== undefined ? { globalMemoryEnabled } : {}),
    ...(globalSkillsEnabled !== undefined ? { globalSkillsEnabled } : {}),
  };

  saveEngineer(engineer, ctx.engineersDir);

  if (values.json) {
    printJson(engineer, ctx.stdout);
  } else {
    ctx.stdout.write(`Created engineer "${engineer.slug}" (${engineer.name}).\n`);
  }
  return 0;
}

function cmdEdit(argv, ctx) {
  const { values, positionals } = parseArgv(argv, {
    booleans: ["clear-profile", ...SHARED_MUTATION_BOOLEAN_FLAGS],
    values: ["new-slug", ...SHARED_MUTATION_VALUE_FLAGS],
    multi: SHARED_MUTATION_MULTI_FLAGS,
    aliases: SHARED_MUTATION_ALIASES,
  });

  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.edit}\n`);
    return 0;
  }
  if (positionals.length !== 1) {
    throw new CliError("Usage: paseo-engineers edit <slug> [options]");
  }

  const slug = validateSlug(positionals[0]);
  const current = loadEngineer(slug, ctx.engineersDir);
  if (!current) {
    throw new CliError(`Engineer "${slug}" not found in ${ctx.engineersDir}.`);
  }

  const nextSlug = values["new-slug"] ? validateSlug(values["new-slug"], "new-slug") : slug;
  const oldPath = getEngineerFilePath(slug, ctx.engineersDir);
  const newPath = getEngineerFilePath(nextSlug, ctx.engineersDir);
  if (nextSlug !== slug && fs.existsSync(newPath)) {
    throw new CliError(
      `Cannot rename "${slug}" to "${nextSlug}": target engineer already exists at ${newPath}.`,
    );
  }

  const nextName = values.name !== undefined ? values.name.trim() : current.name;
  const updated = applyEngineerMutationOptions(current, values, nextSlug, nextName, ctx.cwd);

  saveEngineer(updated, ctx.engineersDir);
  if (nextSlug !== slug && fs.existsSync(oldPath)) {
    fs.unlinkSync(oldPath);
  }

  if (values.json) {
    printJson(updated, ctx.stdout);
  } else if (nextSlug !== slug) {
    ctx.stdout.write(`Renamed and updated engineer "${slug}" -> "${nextSlug}" (${updated.name}).\n`);
  } else {
    ctx.stdout.write(`Updated engineer "${updated.slug}" (${updated.name}).\n`);
  }
  return 0;
}

function cmdDuplicate(argv, ctx) {
  const { values, positionals } = parseArgv(argv, {
    booleans: ["clear-profile", ...SHARED_MUTATION_BOOLEAN_FLAGS],
    values: ["slug", ...SHARED_MUTATION_VALUE_FLAGS],
    multi: SHARED_MUTATION_MULTI_FLAGS,
    aliases: SHARED_MUTATION_ALIASES,
  });

  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.duplicate}\n`);
    return 0;
  }

  if (positionals.length !== 1) {
    throw new CliError("Usage: paseo-engineers duplicate <source-slug> [options]");
  }

  const sourceSlug = validateSlug(positionals[0], "source slug");
  const source = loadEngineer(sourceSlug, ctx.engineersDir);
  if (!source) {
    throw new CliError(`Engineer "${sourceSlug}" not found in ${ctx.engineersDir}.`);
  }

  const existingSlugs = listExistingEngineerSlugs(ctx.engineersDir);
  const baseSlug = source.slug.replace(/-copy(?:-\d+)?$/, "") || source.slug;
  const baseName = source.name.replace(/\s+Copy(?:\s+\d+)?$/, "").trim() || source.name;

  let nextName = values.name !== undefined ? values.name.trim() : "";
  let nextSlug = values.slug !== undefined ? validateSlug(values.slug) : "";

  if (!nextName && !nextSlug) {
    let idx = 1;
    nextSlug = `${baseSlug}-copy`;
    nextName = `${baseName} Copy`;
    while (existingSlugs.has(nextSlug.toLowerCase())) {
      idx += 1;
      nextSlug = `${baseSlug}-copy-${idx}`;
      nextName = `${baseName} Copy ${idx}`;
    }
  } else if (!nextSlug) {
    const derived = slugify(nextName);
    if (!derived) {
      throw new CliError(
        `Could not derive a valid slug from name "${nextName}". Pass --slug explicitly.`,
      );
    }
    nextSlug = validateSlug(derived);
  } else if (!nextName) {
    nextName = `${baseName} Copy`;
  }

  if (!nextName) {
    throw new CliError("Engineer name cannot be empty.");
  }

  if (
    existingSlugs.has(nextSlug.toLowerCase()) ||
    fs.existsSync(getEngineerFilePath(nextSlug, ctx.engineersDir))
  ) {
    throw new CliError(`Engineer "${nextSlug}" already exists. Pass --slug with a unique slug.`);
  }

  const duplicated = applyEngineerMutationOptions(source, values, nextSlug, nextName, ctx.cwd);
  saveEngineer(duplicated, ctx.engineersDir);

  if (values.json) {
    printJson(duplicated, ctx.stdout);
  } else {
    ctx.stdout.write(
      `Duplicated engineer "${sourceSlug}" -> "${duplicated.slug}" (${duplicated.name}).\n`,
    );
  }
  return 0;
}

function cmdDelete(argv, ctx) {
  const { values, positionals } = parseArgv(argv, {});
  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.delete}\n`);
    return 0;
  }
  if (positionals.length !== 1) {
    throw new CliError("Usage: paseo-engineers delete <slug> [--json]");
  }
  const slug = validateSlug(positionals[0]);
  const filePath = getEngineerFilePath(slug, ctx.engineersDir);
  if (!assertSafeRegularFileSync(filePath, "engineer file")) {
    throw new CliError(`Engineer "${slug}" not found in ${ctx.engineersDir}.`);
  }
  fs.unlinkSync(filePath);

  if (values.json) {
    printJson({ deleted: true, slug }, ctx.stdout);
  } else {
    ctx.stdout.write(`Deleted engineer "${slug}".\n`);
  }
  return 0;
}

function cmdGuilds(argv, ctx) {
  const { values, positionals } = parseArgv(argv, {});
  if (values.help) {
    ctx.stdout.write(`${HELP_TEXT.guilds}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    throw new CliError(`Unexpected argument: ${positionals[0]}`);
  }
  const engineers = loadAllEngineers(ctx.engineersDir);
  const guilds = aggregateGuilds(engineers);

  if (values.json) {
    printJson(guilds, ctx.stdout);
    return 0;
  }

  if (guilds.length === 0) {
    ctx.stdout.write("No guilds found.\n");
    return 0;
  }

  const rows = guilds.map((g) => [g.slug, g.name, String(g.count), g.engineerSlugs.join(", ")]);
  ctx.stdout.write(`${formatTable(["SLUG", "NAME", "COUNT", "ENGINEERS"], rows)}\n`);
  return 0;
}

function cmdProject(argv, ctx) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    const target = argv[0] === "help" && argv[1] ? `project ${argv[1]}` : "project";
    ctx.stdout.write(`${HELP_TEXT[target] ?? HELP_TEXT.project}\n`);
    return 0;
  }

  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === "list") {
    const { values, positionals } = parseArgv(rest, { values: ["project"] });
    if (values.help) {
      ctx.stdout.write(`${HELP_TEXT["project list"]}\n`);
      return 0;
    }
    if (positionals.length > 0) {
      throw new CliError(`Unexpected argument: ${positionals[0]}`);
    }

    const projectPath = resolveProjectRoot(values.project, ctx.cwd);
    const teamFile = getProjectTeamFilePath(projectPath);
    const team = loadProjectTeam(projectPath);
    const globalMap = new Map(loadAllEngineers(ctx.engineersDir).map((e) => [e.slug, e]));

    const entries = Object.keys(team.engineers)
      .sort()
      .map((slug) => {
        const globalEng = globalMap.get(slug);
        const assignment = team.engineers[slug];
        return {
          slug,
          exists: Boolean(globalEng),
          name: globalEng?.name ?? null,
          guilds: globalEng?.guilds ?? [],
          default: Boolean(assignment.default),
          instructions: assignment.instructions,
          ...(assignment.projectMemoryEnabled !== undefined
            ? { projectMemoryEnabled: assignment.projectMemoryEnabled }
            : {}),
          ...(assignment.muteGlobalMemory !== undefined
            ? { muteGlobalMemory: assignment.muteGlobalMemory }
            : {}),
          ...(assignment.projectSkillsEnabled !== undefined
            ? { projectSkillsEnabled: assignment.projectSkillsEnabled }
            : {}),
        };
      });

    if (values.json) {
      printJson({ projectPath, teamFile, engineers: entries }, ctx.stdout);
      return 0;
    }

    ctx.stdout.write(`Project: ${projectPath}\n`);
    if (entries.length === 0) {
      ctx.stdout.write("No engineers assigned.\n");
      return 0;
    }

    const rows = entries.map((entry) => {
      const firstLine = entry.instructions.split("\n")[0] ?? "";
      const preview = firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
      return [
        entry.slug,
        entry.default ? "yes" : "-",
        entry.exists ? "ok" : "missing",
        entry.name ?? "-",
        preview || "-",
      ];
    });
    ctx.stdout.write(
      `${formatTable(["SLUG", "DEFAULT", "GLOBAL", "NAME", "INSTRUCTIONS"], rows)}\n`,
    );
    return 0;
  }

  if (sub === "assign") {
    const { values, positionals } = parseArgv(rest, {
      booleans: [
        "allow-missing",
        "default",
        "no-default",
        "project-memory",
        "no-project-memory",
        "mute-global-memory",
        "no-mute-global-memory",
        "project-skills",
        "no-project-skills",
      ],
      values: ["project", "instructions", "instructions-file"],
    });
    if (values.help) {
      ctx.stdout.write(`${HELP_TEXT["project assign"]}\n`);
      return 0;
    }
    if (positionals.length !== 1) {
      throw new CliError(
        'Usage: paseo-engineers project assign <slug> [--project <path>] [--instructions "..."] [--instructions-file <path>] [--default | --no-default] [--project-memory | --no-project-memory] [--mute-global-memory | --no-mute-global-memory] [--project-skills | --no-project-skills] [--allow-missing] [--json]',
      );
    }
    if (values.default && values["no-default"]) {
      throw new CliError("Cannot pass both --default and --no-default.");
    }

    const slug = validateSlug(positionals[0]);
    const globalEng = loadEngineer(slug, ctx.engineersDir);
    if (!globalEng && !values["allow-missing"]) {
      throw new CliError(
        `Global engineer "${slug}" does not exist in ${ctx.engineersDir}. Create it first or pass --allow-missing.`,
      );
    }

    const stdinState = { used: false };
    const providedInstructions = readTextSource(
      values.instructions,
      values["instructions-file"],
      "instructions",
      stdinState,
      ctx.cwd,
    );

    const projectPath = resolveProjectRoot(values.project, ctx.cwd);
    const team = loadProjectTeam(projectPath);
    const previous = team.engineers[slug];
    const previousInstructions = previous?.instructions ?? "";
    const instructions =
      providedInstructions !== undefined ? providedInstructions : previousInstructions;

    const projectMemoryEnabled = resolveBooleanFlag(
      values,
      "project-memory",
      "no-project-memory",
      previous?.projectMemoryEnabled,
    );
    const muteGlobalMemory = resolveBooleanFlag(
      values,
      "mute-global-memory",
      "no-mute-global-memory",
      previous?.muteGlobalMemory,
    );
    const projectSkillsEnabled = resolveBooleanFlag(
      values,
      "project-skills",
      "no-project-skills",
      previous?.projectSkillsEnabled,
    );

    let isDefault = Boolean(previous?.default);
    if (values.default) {
      for (const otherSlug of Object.keys(team.engineers)) {
        if (team.engineers[otherSlug]?.default) {
          delete team.engineers[otherSlug].default;
        }
      }
      isDefault = true;
    } else if (values["no-default"]) {
      isDefault = false;
    }

    const nextAssignment = isDefault ? { instructions, default: true } : { instructions };
    if (projectMemoryEnabled !== undefined) {
      nextAssignment.projectMemoryEnabled = projectMemoryEnabled;
    }
    if (muteGlobalMemory !== undefined) {
      nextAssignment.muteGlobalMemory = muteGlobalMemory;
    }
    if (projectSkillsEnabled !== undefined) {
      nextAssignment.projectSkillsEnabled = projectSkillsEnabled;
    }
    team.engineers[slug] = nextAssignment;
    const teamFile = saveProjectTeam(projectPath, team);

    if (values.json) {
      printJson(
        {
          projectPath,
          teamFile,
          slug,
          assigned: true,
          default: isDefault,
          exists: Boolean(globalEng),
          instructions,
          ...(projectMemoryEnabled !== undefined ? { projectMemoryEnabled } : {}),
          ...(muteGlobalMemory !== undefined ? { muteGlobalMemory } : {}),
          ...(projectSkillsEnabled !== undefined ? { projectSkillsEnabled } : {}),
        },
        ctx.stdout,
      );
    } else {
      const suffix = isDefault ? " (default)" : "";
      ctx.stdout.write(`Assigned engineer "${slug}"${suffix} to ${projectPath}.\n`);
    }
    return 0;
  }

  if (sub === "unassign") {
    const { values, positionals } = parseArgv(rest, { values: ["project"] });
    if (values.help) {
      ctx.stdout.write(`${HELP_TEXT["project unassign"]}\n`);
      return 0;
    }
    if (positionals.length !== 1) {
      throw new CliError(
        "Usage: paseo-engineers project unassign <slug> [--project <path>] [--json]",
      );
    }

    const slug = validateSlug(positionals[0]);
    const projectPath = resolveProjectRoot(values.project, ctx.cwd);
    const team = loadProjectTeam(projectPath);
    if (!Object.prototype.hasOwnProperty.call(team.engineers, slug)) {
      throw new CliError(`Engineer "${slug}" is not assigned to project ${projectPath}.`);
    }

    delete team.engineers[slug];
    const teamFile = saveProjectTeam(projectPath, team);

    if (values.json) {
      printJson({ projectPath, teamFile, slug, unassigned: true }, ctx.stdout);
    } else {
      ctx.stdout.write(`Unassigned engineer "${slug}" from ${projectPath}.\n`);
    }
    return 0;
  }

  if (sub === "set-instructions") {
    const { values, positionals } = parseArgv(rest, {
      values: ["project", "instructions", "instructions-file"],
    });
    if (values.help) {
      ctx.stdout.write(`${HELP_TEXT["project set-instructions"]}\n`);
      return 0;
    }
    if (positionals.length !== 1) {
      throw new CliError(
        'Usage: paseo-engineers project set-instructions <slug> [--project <path>] (--instructions "..." | --instructions-file <path>) [--json]',
      );
    }

    const slug = validateSlug(positionals[0]);
    const stdinState = { used: false };
    const instructions = readTextSource(
      values.instructions,
      values["instructions-file"],
      "instructions",
      stdinState,
      ctx.cwd,
    );
    if (instructions === undefined) {
      throw new CliError(
        'Provide instructions via --instructions "..." or --instructions-file <path> (use "-" for stdin).',
      );
    }

    const projectPath = resolveProjectRoot(values.project, ctx.cwd);
    const team = loadProjectTeam(projectPath);
    if (!Object.prototype.hasOwnProperty.call(team.engineers, slug)) {
      throw new CliError(
        `Engineer "${slug}" is not assigned to project ${projectPath}. Assign it first with "paseo-engineers project assign ${slug}".`,
      );
    }

    const previous = team.engineers[slug];
    const wasDefault = Boolean(previous?.default);
    team.engineers[slug] = {
      ...previous,
      instructions,
    };
    const teamFile = saveProjectTeam(projectPath, team);

    if (values.json) {
      printJson({ projectPath, teamFile, slug, default: wasDefault, instructions }, ctx.stdout);
    } else {
      ctx.stdout.write(`Updated instructions for engineer "${slug}" in ${projectPath}.\n`);
    }
    return 0;
  }

  if (sub === "set-default") {
    const { values, positionals } = parseArgv(rest, {
      booleans: ["none"],
      values: ["project"],
    });
    if (values.help) {
      ctx.stdout.write(`${HELP_TEXT["project set-default"]}\n`);
      return 0;
    }

    const projectPath = resolveProjectRoot(values.project, ctx.cwd);
    const team = loadProjectTeam(projectPath);

    if (values.none) {
      if (positionals.length > 0) {
        throw new CliError(
          "Usage: paseo-engineers project set-default --none [--project <path>] [--json]",
        );
      }
      for (const existingSlug of Object.keys(team.engineers)) {
        if (team.engineers[existingSlug]?.default) {
          delete team.engineers[existingSlug].default;
        }
      }
      const teamFile = saveProjectTeam(projectPath, team);
      if (values.json) {
        printJson({ projectPath, teamFile, defaultSlug: null }, ctx.stdout);
      } else {
        ctx.stdout.write(`Cleared default engineer for ${projectPath}.\n`);
      }
      return 0;
    }

    if (positionals.length !== 1) {
      throw new CliError(
        "Usage: paseo-engineers project set-default (<slug> | --none) [--project <path>] [--json]",
      );
    }

    const slug = validateSlug(positionals[0]);
    if (!Object.prototype.hasOwnProperty.call(team.engineers, slug)) {
      throw new CliError(
        `Engineer "${slug}" is not assigned to project ${projectPath}. Assign it first with "paseo-engineers project assign ${slug}".`,
      );
    }

    for (const existingSlug of Object.keys(team.engineers)) {
      if (existingSlug === slug) {
        team.engineers[existingSlug] = {
          ...team.engineers[existingSlug],
          default: true,
        };
      } else if (team.engineers[existingSlug]?.default) {
        delete team.engineers[existingSlug].default;
      }
    }

    const teamFile = saveProjectTeam(projectPath, team);
    if (values.json) {
      printJson({ projectPath, teamFile, defaultSlug: slug }, ctx.stdout);
    } else {
      ctx.stdout.write(`Set default engineer for ${projectPath} to "${slug}".\n`);
    }
    return 0;
  }

  throw new CliError(
    `Unknown project subcommand "${sub}". Run "paseo-engineers project --help" for usage.`,
  );
}

/** Run the CLI with injectable streams, cwd, and environment for easy testing. */
export function runCli(argv, options = {}) {
  const ctx = {
    env: options.env ?? process.env,
    cwd: options.cwd ?? process.cwd(),
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    engineersDir: options.engineersDir ?? getEngineersDir(options.env ?? process.env),
  };

  try {
    if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
      ctx.stdout.write(`${HELP_TEXT.root}\n`);
      return 0;
    }

    if (argv[0] === "help") {
      const key = argv.slice(1).join(" ").trim() || "root";
      if (!HELP_TEXT[key]) {
        throw new CliError(`Unknown command "${key}". Run "paseo-engineers --help" for usage.`);
      }
      ctx.stdout.write(`${HELP_TEXT[key]}\n`);
      return 0;
    }

    const [command, ...rest] = argv;
    switch (command) {
      case "list":
        return cmdList(rest, ctx);
      case "show":
        return cmdShow(rest, ctx);
      case "create":
        return cmdCreate(rest, ctx);
      case "edit":
        return cmdEdit(rest, ctx);
      case "duplicate":
        return cmdDuplicate(rest, ctx);
      case "delete":
        return cmdDelete(rest, ctx);
      case "guilds":
        return cmdGuilds(rest, ctx);
      case "project":
        return cmdProject(rest, ctx);
      default:
        throw new CliError(
          `Unknown command "${command}". Run "paseo-engineers --help" for usage.`,
        );
    }
  } catch (err) {
    if (err instanceof CliError) {
      ctx.stderr.write(`Error: ${err.message}\n`);
      return err.exitCode;
    }
    ctx.stderr.write(`Error: ${err?.message ?? String(err)}\n`);
    return 1;
  }
}

function normalizePathForCompare(rawPath) {
  let resolved;
  try {
    resolved =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(rawPath)
        : fs.realpathSync(rawPath);
  } catch {
    resolved = path.resolve(rawPath);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      normalizePathForCompare(process.argv[1]) ===
      normalizePathForCompare(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const code = runCli(process.argv.slice(2));
  process.exitCode = code;
}
