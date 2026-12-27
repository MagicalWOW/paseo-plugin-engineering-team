#!/usr/bin/env node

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
import { RESERVED_SLASH_COMMANDS, toSlashCommandName } from "../shared/slash-commands.mjs";

export {
  ENGINEER_SLUG_REGEX,
  RESERVED_SLASH_COMMANDS,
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

const FORBIDDEN_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OPTION_KEYWORDS = Object.assign(Object.create(null), {
  true: true,
  false: false,
  null: null,
  "~": null,
});

const TEXT_SECTIONS = [
  ["goal", "goal", "Goal"],
  ["job-description", "jobDescription", "Job Description"],
  ["success-criteria", "successCriteria", "Success Criteria"],
  ["when-to-call", "whenToCall", "When to Call"],
  ["what-not-to-do", "whatNotToDo", "What Not to Do"],
];

const CUSTOM_MODEL_FLAGS = [
  "provider",
  "model",
  "mode",
  "thinking",
  "provider-options",
  "set-option",
  "unset-option",
];

const GLOBAL_KNOWLEDGE_FLAGS = [
  ["global-memory", "no-global-memory", "globalMemoryEnabled"],
  ["global-skills", "no-global-skills", "globalSkillsEnabled"],
];

const PROJECT_KNOWLEDGE_FLAGS = [
  ["project-memory", "no-project-memory", "projectMemoryEnabled"],
  ["mute-global-memory", "no-mute-global-memory", "muteGlobalMemory"],
  ["project-skills", "no-project-skills", "projectSkillsEnabled"],
];

const PROJECT_KNOWLEDGE_KEYS = PROJECT_KNOWLEDGE_FLAGS.map(([, , key]) => key);

const EMPTY_ENGINEER_BASE = Object.freeze({
  slug: "",
  name: "",
  guilds: [],
  goal: "",
  jobDescription: "",
  successCriteria: "",
  whenToCall: "",
  whatNotToDo: "",
  modelConfigMode: "custom",
  agentProfileId: "",
  provider: "",
  model: "",
  modeId: "",
  thinkingOptionId: "",
  providerOptions: {},
});

const errMsg = (err) => (err instanceof Error ? err.message : String(err));

function asCliError(fn) {
  try {
    return fn();
  } catch (err) {
    throw err instanceof CliError ? err : new CliError(errMsg(err));
  }
}

function writeWarning(stderr, message) {
  if (stderr && typeof stderr.write === "function") stderr.write(`Warning: ${message}\n`);
}

function pickDefined(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function getSlashCommandWarning(slug) {
  const slashName = toSlashCommandName(slug);
  const reason = !slashName
    ? "starts with a digit"
    : RESERVED_SLASH_COMMANDS.has(slashName)
      ? "is a reserved slash command name"
      : null;
  return reason
    ? `Slug "${slug}" ${reason}, so Paseo will not register a direct /${slug} slash command (it still works via @${slug} and /engineer ${slug}).`
    : null;
}

const isUnlaunchableEngineer = (eng) =>
  eng.modelConfigMode === "profile" ? !eng.agentProfileId : !eng.provider;

function pathExistsSync(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function warnOrphanedGlobalDirs(engineersDir, slug, warnings, suffix = "") {
  const root = path.dirname(engineersDir);
  const dirs = [path.join(root, "memory", slug), path.join(root, "skills", slug)].filter(
    pathExistsSync,
  );
  if (dirs.length === 0) return;
  const [noun, verb] = dirs.length === 1 ? ["directory", "was"] : ["directories", "were"];
  warnings.push(
    `Existing global knowledge ${noun} for "${slug}" ${verb} left behind${suffix}: ${dirs.join(", ")}.`,
  );
}

/** Detect whether `projectPath` is a linked git worktree (`.git` is a file, not a directory). */
export function detectGitWorktree(projectPath) {
  const dotGitPath = path.join(projectPath, ".git");
  let content;
  try {
    if (!fs.lstatSync(dotGitPath).isFile()) return null;
    content = fs.readFileSync(dotGitPath, "utf8");
  } catch {
    return null;
  }
  const match = content.match(/^gitdir:\s*(.+)$/m);
  if (!match) return null;
  const gitDir = path.resolve(projectPath, match[1].trim());
  const repoFromGitDir = (dir) => (path.basename(dir) === ".git" ? path.dirname(dir) : null);

  try {
    const commonDirRel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (commonDirRel) {
      return { isWorktree: true, mainRepoRoot: repoFromGitDir(path.resolve(gitDir, commonDirRel)) };
    }
  } catch {}

  if (path.basename(path.dirname(gitDir)) === "worktrees") {
    return { isWorktree: true, mainRepoRoot: repoFromGitDir(path.dirname(path.dirname(gitDir))) };
  }
  if (/(?:^|[/\\])\.git[/\\]modules(?:[/\\]|$)/.test(gitDir)) return null;
  return { isWorktree: true, mainRepoRoot: null };
}

/** Resolve the global engineers directory from environment variables or default ~/.paseo. */
export function getEngineersDir(env = process.env) {
  const override = env.PASEO_ENGINEERS_DIR?.trim();
  if (override) return path.resolve(override);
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
  return asCliError(() => validateCanonicalProviderOptions(input));
}

function parseCliOptionValue(rawVal) {
  const trimmed = String(rawVal ?? "").trim();
  if (!trimmed) return "";

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed in OPTION_KEYWORDS) return OPTION_KEYWORDS[trimmed];

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) throw new CliError(`Non-finite numeric option value "${trimmed}".`);
    return num;
  }
  return trimmed;
}

/** Parse a `--set-option key=value` string into `[key, typedValue]`. */
export function parseOptionAssignment(raw) {
  const str = String(raw);
  const eqIndex = str.indexOf("=");
  if (eqIndex <= 0) throw new CliError(`Invalid --set-option value "${raw}". Expected key=value.`);
  const key = str.slice(0, eqIndex).trim();
  if (!key) throw new CliError(`Invalid --set-option value "${raw}". Key cannot be empty.`);
  if (FORBIDDEN_OPTION_KEYS.has(key)) throw new CliError(`Forbidden providerOptions key "${key}".`);
  return [key, parseCliOptionValue(str.slice(eqIndex + 1))];
}

function assertSafeRegularFileSync(filePath, label = "file") {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (stat.isSymbolicLink()) throw new CliError(`Refusing to access symlinked ${label}: ${filePath}`);
  if (!stat.isFile()) throw new CliError(`Refusing to access non-regular ${label}: ${filePath}`);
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
    if (err?.code !== "ENOENT") throw err;
    return { teamFile, exists: false };
  }
  return { teamFile, exists: assertSafeRegularFileSync(teamFile, ".paseo/engineers.json") };
}

/** Write a file atomically via temp file + rename in the same directory. */
export function atomicWriteFile(filePath, content, label = "file") {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  assertSafeRegularFileSync(filePath, label);
  const rand = globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${rand}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    assertSafeRegularFileSync(filePath, label);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function getEngineerFilePath(slug, engineersDir = getEngineersDir()) {
  return path.join(engineersDir, `${validateSlug(slug)}.md`);
}

function listEngineerFiles(engineersDir) {
  let entries;
  try {
    entries = fs.readdirSync(engineersDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const slug = entry.name.slice(0, -3);
    if (ENGINEER_SLUG_REGEX.test(slug)) files.push({ slug, filePath: path.join(engineersDir, entry.name) });
  }
  return files;
}

export function loadAllEngineers(engineersDir = getEngineersDir(), options = {}) {
  const stderr = options.stderr ?? process.stderr;
  const engineers = [];
  for (const { slug, filePath } of listEngineerFiles(engineersDir)) {
    try {
      engineers.push(parseEngineerMarkdown(fs.readFileSync(filePath, "utf8"), slug));
    } catch (err) {
      writeWarning(stderr, `Skipping unreadable or malformed engineer file "${filePath}": ${errMsg(err)}`);
    }
  }
  return engineers.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function loadEngineer(slug, engineersDir = getEngineersDir()) {
  const validSlug = validateSlug(slug);
  const filePath = path.join(engineersDir, `${validSlug}.md`);
  if (!assertSafeRegularFileSync(filePath, "engineer file")) return null;
  return parseEngineerMarkdown(fs.readFileSync(filePath, "utf8"), validSlug);
}

export function saveEngineer(engineer, engineersDir = getEngineersDir()) {
  const filePath = getEngineerFilePath(engineer.slug, engineersDir);
  atomicWriteFile(filePath, asCliError(() => serializeEngineerMarkdown(engineer)), "engineer file");
  return filePath;
}

/** Resolve project root: explicit --project, or walk up to git root (repo or worktree), or cwd. */
export function resolveProjectRoot(explicitProject, cwd = process.cwd()) {
  const baseCwd = path.resolve(cwd);
  const explicit = typeof explicitProject === "string" ? explicitProject.trim() : "";
  if (explicit) return path.resolve(baseCwd, explicit);
  for (let dir = baseCwd; ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return baseCwd;
    dir = parent;
  }
}

export function getProjectTeamFilePath(projectPath) {
  return path.join(projectPath, ".paseo", "engineers.json");
}

function loadProjectTeamState(projectPath) {
  const { teamFile, exists } = assertSafeProjectTeamLocationSync(projectPath);
  if (!exists) return { team: { version: 1, engineers: {} }, teamFile, exists: false };
  try {
    return { team: parseProjectTeam(fs.readFileSync(teamFile, "utf8")), teamFile, exists: true };
  } catch (err) {
    throw new CliError(`Failed to parse ${teamFile}: ${errMsg(err)}`);
  }
}

export const loadProjectTeam = (projectPath) => loadProjectTeamState(projectPath).team;

export function saveProjectTeam(projectPath, teamConfig) {
  const { teamFile } = assertSafeProjectTeamLocationSync(projectPath);
  atomicWriteFile(teamFile, asCliError(() => serializeProjectTeam(teamConfig)), ".paseo/engineers.json");
  return teamFile;
}

export function aggregateGuilds(engineers) {
  const map = new Map();
  for (const eng of engineers) {
    for (const guildName of eng.guilds) {
      const guildSlug = slugify(guildName);
      if (!guildSlug) continue;
      let entry = map.get(guildSlug);
      if (!entry) map.set(guildSlug, (entry = { name: guildName, slug: guildSlug, slugs: new Set() }));
      entry.slugs.add(eng.slug);
    }
  }
  return [...map.values()]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((g) => {
      const engineerSlugs = [...g.slugs].sort();
      return { name: g.name, slug: g.slug, engineerSlugs, count: engineerSlugs.length };
    });
}

function compileOptions(rows) {
  const booleans = new Set(["help", "json"]);
  const values = new Set();
  const multi = new Set();
  const aliases = { "-h": "--help" };
  for (const [flagCol, desc, isMulti] of rows) {
    const match = flagCol.match(/^(--[a-z][a-z0-9-]*)(?:\s+<[^>]+>)?$/);
    if (!match) continue;
    const name = match[1].slice(2);
    if (isMulti) multi.add(name);
    else if (flagCol.includes("<")) values.add(name);
    else booleans.add(name);
    const aliasMatch = desc.match(/alias:\s*(--[a-z][a-z0-9-]*)/);
    if (aliasMatch) aliases[aliasMatch[1]] = match[1];
  }
  return { booleans, values, multi, aliases };
}

function parseArgv(argv, { booleans, values: valueFlags, multi, aliases }) {
  const values = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    let token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    token = aliases[token] ?? token;
    if (!token.startsWith("--")) {
      if (token.startsWith("-") && token !== "-") throw new CliError(`Unknown option: ${token}.`);
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    let name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);
    if (aliases[`--${name}`]) name = aliases[`--${name}`].slice(2);

    if (booleans.has(name)) {
      if (inlineValue !== undefined) throw new CliError(`Option --${name} does not accept a value.`);
      values[name] = true;
    } else if (valueFlags.has(name) || multi.has(name)) {
      if (inlineValue === undefined && i + 1 >= argv.length) {
        throw new CliError(`Option --${name} requires a value.`);
      }
      const val = inlineValue ?? argv[++i];
      if (multi.has(name)) (values[name] ??= []).push(val);
      else values[name] = val;
    } else {
      throw new CliError(`Unknown option: --${name}.`);
    }
  }

  return { values, positionals };
}

const normalizeTextInput = (raw) => String(raw).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();

function readTextSource(inlineValue, filePath, flagLabel, stdinState, cwd = process.cwd()) {
  if (inlineValue !== undefined && filePath !== undefined) {
    throw new CliError(`Cannot pass both --${flagLabel} and --${flagLabel}-file.`);
  }
  if (inlineValue !== undefined) return normalizeTextInput(inlineValue);
  if (filePath === undefined) return undefined;
  const trimmedPath = String(filePath).trim();
  if (!trimmedPath) throw new CliError(`Option --${flagLabel}-file cannot be empty.`);
  if (trimmedPath === "-") {
    if (stdinState.used) {
      throw new CliError("Standard input (-) can only be used for one file flag per command.");
    }
    stdinState.used = true;
    return normalizeTextInput(fs.readFileSync(0, "utf8"));
  }
  const resolved = path.resolve(cwd, trimmedPath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT") throw new CliError(`File not found for --${flagLabel}-file: ${resolved}`);
    throw err;
  }
  if (!stat.isFile()) throw new CliError(`Path for --${flagLabel}-file is not a regular file: ${resolved}`);
  return normalizeTextInput(fs.readFileSync(resolved, "utf8"));
}

const splitCsvGuilds = (rawList) =>
  (rawList ?? []).flatMap((raw) => String(raw).split(",").map((p) => p.trim()).filter(Boolean));

function parseGuildFlagMap(rawList, flagName) {
  const map = new Map();
  for (const raw of rawList ?? []) {
    const parsed = normalizeGuilds(splitCsvGuilds([raw]));
    if (parsed.length === 0) throw new CliError(`Option --${flagName} cannot be empty.`);
    for (const label of parsed) map.set(slugify(label), label);
  }
  return map;
}

function resolveBooleanFlag(values, positiveFlag, negativeFlag, fallback) {
  if (values[positiveFlag] && values[negativeFlag]) {
    throw new CliError(`Cannot pass both --${positiveFlag} and --${negativeFlag}.`);
  }
  return values[positiveFlag] ? true : values[negativeFlag] ? false : fallback;
}

function resolveFlagGroup(values, defs, fallbackSource) {
  const out = {};
  for (const [pos, neg, key] of defs) {
    const val = resolveBooleanFlag(values, pos, neg, fallbackSource?.[key]);
    if (val !== undefined) out[key] = val;
  }
  return out;
}

/** Apply create/edit/duplicate options onto a base engineer config with strict mode validation. */
function applyEngineerMutationOptions(
  base,
  values,
  resolvedSlug,
  resolvedName,
  cwd = process.cwd(),
  { command = "edit", warnings = [] } = {},
) {
  if (!resolvedName) throw new CliError("Engineer name cannot be empty.");

  const stdinState = { used: false };
  const sections = {};
  for (const [flag, prop] of TEXT_SECTIONS) {
    const text = readTextSource(values[flag], values[`${flag}-file`], flag, stdinState, cwd);
    sections[prop] = text !== undefined ? text.trim() : (base[prop] ?? "");
  }

  let guilds =
    values.guilds !== undefined ? normalizeGuilds(splitCsvGuilds(values.guilds)) : [...base.guilds];
  const addedGuilds = parseGuildFlagMap(values["add-guild"], "add-guild");
  const removedGuilds = parseGuildFlagMap(values["remove-guild"], "remove-guild");
  for (const [guildSlug, label] of removedGuilds) {
    if (addedGuilds.has(guildSlug)) {
      throw new CliError(`Cannot pass both --add-guild and --remove-guild for the same guild "${label}".`);
    }
  }
  if (addedGuilds.size > 0) guilds = normalizeGuilds([...guilds, ...addedGuilds.values()]);
  if (removedGuilds.size > 0) guilds = guilds.filter((g) => !removedGuilds.has(slugify(g)));

  const hasProfile = values.profile !== undefined;
  const hasClearProfile = Boolean(values["clear-profile"]);
  const hasProvider = values.provider !== undefined;
  const customFlags = CUSTOM_MODEL_FLAGS.filter((k) =>
    Array.isArray(values[k]) ? values[k].length > 0 : values[k] !== undefined,
  ).map((k) => `--${k}`);

  if (hasProfile && !values.profile.trim()) {
    throw new CliError(
      command === "create"
        ? "Option --profile cannot be empty."
        : "Option --profile cannot be empty. Use --clear-profile to clear the profile and switch to custom mode.",
    );
  }
  if (hasProvider && !values.provider.trim()) throw new CliError("Option --provider cannot be empty.");
  if (hasProfile && hasClearProfile) throw new CliError("Cannot pass both --profile and --clear-profile.");
  if (hasProfile && customFlags.length > 0) {
    throw new CliError(
      `Cannot combine --profile with custom model options (${customFlags.join(", ")}). Use either --profile <id> or custom provider/model options.`,
    );
  }
  const nonProviderCustom = customFlags.filter((f) => f !== "--provider");
  if (
    base.modelConfigMode === "profile" &&
    !hasProfile &&
    !hasClearProfile &&
    !hasProvider &&
    nonProviderCustom.length > 0
  ) {
    const profileDesc = base.agentProfileId ? ` (profile "${base.agentProfileId}")` : "";
    throw new CliError(
      `Engineer "${base.slug}" uses profile mode${profileDesc}. Custom model options (${nonProviderCustom.join(", ")}) are ignored in profile mode. Pass --clear-profile or --provider <provider> to switch to custom mode.`,
    );
  }

  let modelFields;
  if (hasProfile || (base.modelConfigMode === "profile" && !hasClearProfile && !hasProvider)) {
    modelFields = {
      modelConfigMode: "profile",
      agentProfileId: hasProfile ? values.profile.trim() : base.agentProfileId,
      provider: "",
      model: "",
      modeId: "",
      thinkingOptionId: "",
      providerOptions: {},
    };
  } else {
    const provider = hasProvider ? values.provider.trim() : base.provider;
    let nextOptions = Object.assign(Object.create(null), base.providerOptions);
    if (values["provider-options"] !== undefined) {
      let parsed;
      try {
        parsed = JSON.parse(values["provider-options"]);
      } catch (err) {
        throw new CliError(`Invalid JSON for --provider-options: ${err.message}`);
      }
      nextOptions = Object.assign(Object.create(null), validateProviderOptions(parsed));
    }

    const setKeys = new Set();
    for (const rawOpt of values["set-option"] ?? []) {
      const [k, v] = parseOptionAssignment(rawOpt);
      nextOptions[k] = v;
      setKeys.add(k);
    }
    for (const rawUnset of values["unset-option"] ?? []) {
      const key = String(rawUnset).trim();
      if (!key) throw new CliError("Option --unset-option cannot be empty.");
      if (setKeys.has(key)) {
        throw new CliError(`Cannot pass both --set-option and --unset-option for the same key "${key}".`);
      }
      delete nextOptions[key];
    }

    if (
      hasProvider &&
      base.modelConfigMode === "custom" &&
      base.provider &&
      provider !== base.provider &&
      base.model &&
      values.model === undefined
    ) {
      warnings.push(
        `Changed provider from "${base.provider}" to "${provider}" while keeping existing model "${base.model}". Pass --model <id> to update it or --model "" to clear it.`,
      );
    }

    modelFields = {
      modelConfigMode: "custom",
      agentProfileId: "",
      provider,
      model: values.model !== undefined ? values.model.trim() : base.model,
      modeId: values.mode !== undefined ? values.mode.trim() : base.modeId,
      thinkingOptionId: values.thinking !== undefined ? values.thinking.trim() : base.thinkingOptionId,
      providerOptions: validateProviderOptions(nextOptions),
    };
  }

  const result = {
    slug: resolvedSlug,
    name: resolvedName,
    guilds,
    ...sections,
    ...modelFields,
    ...resolveFlagGroup(values, GLOBAL_KNOWLEDGE_FLAGS, base),
  };

  if (
    isUnlaunchableEngineer(result) &&
    (command === "create" ||
      command === "duplicate" ||
      !isUnlaunchableEngineer(base) ||
      hasClearProfile ||
      hasProfile ||
      hasProvider)
  ) {
    warnings.push(
      `Engineer "${result.slug}" has no profile or provider configured and cannot be launched in Paseo until you set --profile or --provider.`,
    );
  }
  return result;
}

function formatModelSummary(eng) {
  if (eng.modelConfigMode === "profile") {
    return eng.agentProfileId ? `profile:${eng.agentProfileId}` : "profile:(unset)";
  }
  const spec = eng.provider ? (eng.model ? `${eng.provider}/${eng.model}` : eng.provider) : "(unset)";
  const extras = [];
  if (eng.modeId) extras.push(`mode=${eng.modeId}`);
  if (eng.thinkingOptionId) extras.push(`thinking=${eng.thinkingOptionId}`);
  return extras.length > 0 ? `${spec} (${extras.join(", ")})` : spec;
}

function formatTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length)));
  const fmt = (cols) => cols.map((c, i) => String(c ?? "").padEnd(widths[i])).join("  ").trimEnd();
  return [fmt(headers), fmt(widths.map((w) => "-".repeat(w))), ...rows.map(fmt)].join("\n");
}

function mutationOptions(mode) {
  const isCreate = mode === "create";
  const verb = isCreate ? "" : mode === "edit" ? "Update " : "Override ";
  const clearNote = isCreate ? "" : "empty string clears; ";
  const knowledgeSuffix = mode === "duplicate" ? " on copy" : "";
  return [
    ...(isCreate
      ? [
          ["--name <name>", "Engineer display name (required)"],
          ["--slug <slug>", "Engineer slug (auto-derived from name if omitted)"],
          ["--guilds <csv>", "Comma-separated guild names (repeatable; alias: --guild)", true],
        ]
      : [
          ...(mode === "edit"
            ? [
                ["--new-slug <slug>", "Rename engineer slug and markdown filename"],
                ["--name <name>", "Update display name"],
              ]
            : [
                ["--name <name>", 'New display name (default: "<Source Name> Copy")'],
                ["--slug <slug>", 'New engineer slug (derived from --name, or unique "<slug>-copy" if both omitted)'],
              ]),
          ["--guilds <csv>", "Replace all guilds (empty string clears guilds; alias: --guild)", true],
          ["--add-guild <guild>", "Add a guild (repeatable)", true],
          ["--remove-guild <guild>", "Remove a guild (repeatable)", true],
        ]),
    ...TEXT_SECTIONS.flatMap(([flag, , title]) => [
      [`--${flag} <text>`, `${verb}${title} section${isCreate ? " text" : ""}`],
      [`--${flag}-file <path>`, `Read ${title} section from file (or "-" for stdin)`],
    ]),
    [
      "--profile <id>",
      isCreate
        ? "Use a Paseo profile ID (sets modelConfigMode to profile; alias: --agent-profile-id)"
        : "Set Paseo profile ID and switch to profile mode (clears custom model fields; alias: --agent-profile-id)",
    ],
    ...(isCreate ? [] : [["--clear-profile", "Clear Paseo profile ID and switch to custom mode"]]),
    [
      "--provider <provider>",
      isCreate
        ? "Provider ID (sets modelConfigMode to custom)"
        : `${verb}provider ID (switches to custom mode and clears any profile)`,
    ],
    ["--model <model>", `${verb}model ID (${clearNote}custom mode only)`],
    ["--mode <id>", `${verb}mode ID (${clearNote}custom mode only; alias: --mode-id)`],
    ["--thinking <id>", `${verb}thinking option ID (${clearNote}custom mode only; alias: --thinking-option-id)`],
    [
      "--provider-options <json>",
      isCreate
        ? "Provider options as a JSON object (custom mode only)"
        : "Replace provider options with JSON object (custom mode only)",
    ],
    ["--set-option <key=value>", "Set a single provider option (repeatable; custom mode only)", true],
    ...(isCreate ? [] : [["--unset-option <key>", "Remove a provider option key (repeatable; custom mode only)", true]]),
    ["--global-memory", `Enable global engineer memory${knowledgeSuffix || " (default: on)"}`],
    ["--no-global-memory", `Disable global engineer memory${knowledgeSuffix}`],
    ["--global-skills", `Enable global engineer skills${knowledgeSuffix || " (default: on)"}`],
    ["--no-global-skills", `Disable global engineer skills${knowledgeSuffix}`],
  ];
}

function defineCommand({ usage, summary, options = [], project = false, jsonDesc = "Output JSON result", colWidth = 34, args, run }) {
  const allRows = [
    ...(project ? [["--project <path>", "Target project directory (default: git root or cwd)"]] : []),
    ...options,
    ["--json", jsonDesc],
    ["-h, --help", "Show this help"],
  ];
  const spec = compileOptions(allRows);
  const help = () =>
    [
      `Usage: ${usage}`,
      "",
      summary,
      "",
      "Options:",
      ...allRows.map(([flag, desc]) => `  ${flag.padEnd(colWidth)}${desc}`),
    ].join("\n");

  return {
    help,
    exec(argv, ctx) {
      const parsed = parseArgv(argv, spec);
      if (parsed.values.help) {
        ctx.stdout.write(`${help()}\n`);
        return 0;
      }
      if (args === 0 && parsed.positionals.length > 0) {
        throw new CliError(`Unexpected argument: ${parsed.positionals[0]}`);
      }
      if (args === 1 && parsed.positionals.length !== 1) {
        throw new CliError(`Usage: ${usage}`);
      }
      return run(parsed, ctx);
    },
  };
}

function emitOutput(ctx, values, jsonValue, humanText) {
  ctx.stdout.write(values.json ? `${JSON.stringify(jsonValue, null, 2)}\n` : humanText);
  return 0;
}

function requireEngineer(rawSlug, ctx, label = "slug") {
  const slug = validateSlug(rawSlug, label);
  const engineer = loadEngineer(slug, ctx.engineersDir);
  if (!engineer) throw new CliError(`Engineer "${slug}" not found in ${ctx.engineersDir}.`);
  return { slug, engineer };
}

function deriveSlugFromName(name) {
  const derived = slugify(name);
  if (!derived) throw new CliError(`Could not derive a valid slug from name "${name}". Pass --slug explicitly.`);
  return validateSlug(derived);
}

function clearDefaultEngineers(team) {
  let hadDefault = false;
  for (const existingSlug of Object.keys(team.engineers)) {
    if (team.engineers[existingSlug]?.default) {
      delete team.engineers[existingSlug].default;
      hadDefault = true;
    }
  }
  return hadDefault;
}

function requireAssigned(team, slug, projectPath, withAssignHint = false) {
  if (!Object.hasOwn(team.engineers, slug)) {
    const hint = withAssignHint ? ` Assign it first with "paseo-engineers project assign ${slug}".` : "";
    throw new CliError(`Engineer "${slug}" is not assigned to project ${projectPath}.${hint}`);
  }
}

function resolveValidatedProjectPath(explicitProject, ctx) {
  if (explicitProject !== undefined && !String(explicitProject).trim()) {
    throw new CliError("Option --project cannot be empty.");
  }
  const projectPath = resolveProjectRoot(explicitProject, ctx.cwd);
  let stat;
  try {
    stat = fs.statSync(projectPath);
  } catch (err) {
    if (err?.code === "ENOENT") throw new CliError(`Project directory does not exist: ${projectPath}`);
    throw err;
  }
  if (!stat.isDirectory()) throw new CliError(`Project path is not a directory: ${projectPath}`);

  if (explicitProject === undefined) {
    const worktree = detectGitWorktree(projectPath);
    if (worktree?.isWorktree) {
      writeWarning(
        ctx.stderr,
        worktree.mainRepoRoot
          ? `Auto-resolved --project to git worktree "${projectPath}" (main repository: "${worktree.mainRepoRoot}"). Pass --project "${worktree.mainRepoRoot}" to target the main repository instead.`
          : `Auto-resolved --project to git worktree "${projectPath}" (".git" is a file, not a directory). Pass --project <path> explicitly to target the main repository instead.`,
      );
    }
  }
  return projectPath;
}

function finalizeEngineerSave(
  ctx,
  values,
  engineer,
  warnings,
  humanMessage,
  checkSlash = true,
  shouldSave = true,
) {
  if (shouldSave) saveEngineer(engineer, ctx.engineersDir);
  if (checkSlash) {
    const slashWarning = getSlashCommandWarning(engineer.slug);
    if (slashWarning) warnings.push(slashWarning);
  }
  for (const warning of warnings) writeWarning(ctx.stderr, warning);
  return emitOutput(ctx, values, engineer, humanMessage);
}

const COMMANDS = {
  list: defineCommand({
    usage: "paseo-engineers list [--guild <guild>] [--json]",
    summary: "List all global engineers stored in the engineers directory.",
    options: [["--guild <guild>", "Filter engineers belonging to this guild"]],
    jsonDesc: "Output JSON array",
    colWidth: 26,
    args: 0,
    run({ values }, ctx) {
      const targetGuild = values.guild !== undefined ? slugify(values.guild) : null;
      if (values.guild !== undefined && !targetGuild) {
        throw new CliError(`Invalid --guild filter "${values.guild}".`);
      }
      let engineers = loadAllEngineers(ctx.engineersDir, { stderr: ctx.stderr });
      if (targetGuild) engineers = engineers.filter((e) => e.guilds.some((g) => slugify(g) === targetGuild));
      const text =
        engineers.length === 0
          ? values.guild
            ? `No engineers found in guild "${values.guild}".\n`
            : "No engineers found.\n"
          : `${formatTable(
              ["SLUG", "NAME", "GUILDS", "MODEL"],
              engineers.map((e) => [
                e.slug,
                e.name,
                e.guilds.length > 0 ? e.guilds.join(", ") : "-",
                formatModelSummary(e),
              ]),
            )}\n`;
      return emitOutput(ctx, values, engineers, text);
    },
  }),

  show: defineCommand({
    usage: "paseo-engineers show <slug> [--json]",
    summary: "Show full configuration and prompt sections for a global engineer.",
    jsonDesc: "Output JSON object",
    colWidth: 26,
    args: 1,
    run({ values, positionals }, ctx) {
      const { engineer } = requireEngineer(positionals[0], ctx);
      if (values.json) return emitOutput(ctx, values, engineer, "");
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
      for (const [, prop, title] of TEXT_SECTIONS) lines.push("", `${title}:`, engineer[prop] || "(empty)");
      return emitOutput(ctx, values, engineer, `${lines.join("\n")}\n`);
    },
  }),

  create: defineCommand({
    usage: "paseo-engineers create --name <name> [options]",
    summary:
      "Create a new global engineer definition file (<slug>.md).\nUse either --profile <id> OR custom provider/model options (they cannot be combined).",
    options: mutationOptions("create"),
    jsonDesc: "Output created engineer as JSON",
    args: 0,
    run({ values }, ctx) {
      if (values.name === undefined) throw new CliError("Missing required option: --name <name>.");
      const name = values.name.trim();
      if (!name) throw new CliError("Option --name cannot be empty.");
      const slug = values.slug !== undefined ? validateSlug(values.slug) : deriveSlugFromName(name);
      const existingPath = getEngineerFilePath(slug, ctx.engineersDir);
      if (assertSafeRegularFileSync(existingPath, "engineer file")) {
        throw new CliError(
          `Engineer "${slug}" already exists at ${existingPath}. Use "paseo-engineers edit ${slug}" to update it.`,
        );
      }
      const warnings = [];
      const engineer = applyEngineerMutationOptions(EMPTY_ENGINEER_BASE, values, slug, name, ctx.cwd, {
        command: "create",
        warnings,
      });
      return finalizeEngineerSave(
        ctx,
        values,
        engineer,
        warnings,
        `Created engineer "${engineer.slug}" (${engineer.name}).\n`,
      );
    },
  }),

  edit: defineCommand({
    usage: "paseo-engineers edit <slug> [options]",
    summary:
      "Update fields on an existing global engineer.\nCustom model options require custom mode (pass --clear-profile or --provider to switch from profile mode).",
    options: mutationOptions("edit"),
    jsonDesc: "Output updated engineer as JSON",
    args: 1,
    run({ values, positionals }, ctx) {
      const { slug, engineer: current } = requireEngineer(positionals[0], ctx);
      if (!Object.keys(values).some((k) => k !== "help" && k !== "json")) {
        throw new CliError(
          'No changes specified. Pass at least one option to update (run "paseo-engineers edit --help" for options).',
        );
      }
      const nextSlug =
        values["new-slug"] !== undefined ? validateSlug(values["new-slug"], "new-slug") : slug;
      const isRename = nextSlug !== slug;
      const newPath = getEngineerFilePath(nextSlug, ctx.engineersDir);
      if (isRename && assertSafeRegularFileSync(newPath, "engineer file")) {
        throw new CliError(
          `Cannot rename "${slug}" to "${nextSlug}": target engineer already exists at ${newPath}.`,
        );
      }
      if (values.name !== undefined && !values.name.trim()) {
        throw new CliError("Option --name cannot be empty.");
      }

      const warnings = [];
      const updated = applyEngineerMutationOptions(
        current,
        values,
        nextSlug,
        values.name !== undefined ? values.name.trim() : current.name,
        ctx.cwd,
        { command: "edit", warnings },
      );
      if (isRename) {
        saveEngineer(updated, ctx.engineersDir);
        try {
          fs.unlinkSync(getEngineerFilePath(slug, ctx.engineersDir));
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        warnings.push(
          `Renaming "${slug}" to "${nextSlug}" does not update .paseo/engineers.json or per-project .paseo/engineers/${slug}/ folders; update affected project assignments manually.`,
        );
        warnOrphanedGlobalDirs(ctx.engineersDir, slug, warnings, ` and not moved to "${nextSlug}"`);
      }
      return finalizeEngineerSave(
        ctx,
        values,
        updated,
        warnings,
        isRename
          ? `Renamed and updated engineer "${slug}" -> "${nextSlug}" (${updated.name}).\n`
          : `Updated engineer "${updated.slug}" (${updated.name}).\n`,
        isRename,
        !isRename,
      );
    },
  }),

  duplicate: defineCommand({
    usage: "paseo-engineers duplicate <source-slug> [options]",
    summary:
      'Duplicate an existing global engineer into a new markdown file (<new-slug>.md).\nIf --name and --slug are omitted, generates "<Name> Copy" and a unique "<slug>-copy" slug.\nIf only --name is given, derives --slug from --name. If only --slug is given, defaults name to "<Name> Copy".',
    options: mutationOptions("duplicate"),
    jsonDesc: "Output duplicated engineer as JSON",
    args: 1,
    run({ values, positionals }, ctx) {
      const { slug: sourceSlug, engineer: source } = requireEngineer(
        positionals[0],
        ctx,
        "source slug",
      );
      if (values.name !== undefined && !values.name.trim()) {
        throw new CliError("Option --name cannot be empty.");
      }

      const baseSlug = source.slug.replace(/-copy(?:-\d+)?$/, "") || source.slug;
      const baseName = source.name.replace(/\s+Copy(?:\s+\d+)?$/, "").trim() || source.name;
      let nextName = values.name !== undefined ? values.name.trim() : "";
      let nextSlug = values.slug !== undefined ? validateSlug(values.slug) : "";

      if (!nextName && !nextSlug) {
        const existingSlugs = new Set(listEngineerFiles(ctx.engineersDir).map((f) => f.slug));
        let idx = 1;
        nextSlug = `${baseSlug}-copy`;
        nextName = `${baseName} Copy`;
        while (existingSlugs.has(nextSlug)) {
          idx += 1;
          nextSlug = `${baseSlug}-copy-${idx}`;
          nextName = `${baseName} Copy ${idx}`;
        }
      } else if (!nextSlug) {
        nextSlug = deriveSlugFromName(nextName);
      } else if (!nextName) {
        nextName = `${baseName} Copy`;
      }

      if (assertSafeRegularFileSync(getEngineerFilePath(nextSlug, ctx.engineersDir), "engineer file")) {
        throw new CliError(`Engineer "${nextSlug}" already exists. Pass --slug with a unique slug.`);
      }

      const warnings = [];
      const duplicated = applyEngineerMutationOptions(source, values, nextSlug, nextName, ctx.cwd, {
        command: "duplicate",
        warnings,
      });
      return finalizeEngineerSave(
        ctx,
        values,
        duplicated,
        warnings,
        `Duplicated engineer "${sourceSlug}" -> "${duplicated.slug}" (${duplicated.name}).\n`,
      );
    },
  }),

  delete: defineCommand({
    usage: "paseo-engineers delete <slug> [--json]",
    summary: "Delete a global engineer markdown file.",
    colWidth: 26,
    args: 1,
    run({ values, positionals }, ctx) {
      const slug = validateSlug(positionals[0]);
      const filePath = getEngineerFilePath(slug, ctx.engineersDir);
      if (!assertSafeRegularFileSync(filePath, "engineer file")) {
        throw new CliError(`Engineer "${slug}" not found in ${ctx.engineersDir}.`);
      }
      fs.unlinkSync(filePath);
      const warnings = [];
      warnOrphanedGlobalDirs(ctx.engineersDir, slug, warnings);
      for (const warning of warnings) writeWarning(ctx.stderr, warning);
      return emitOutput(ctx, values, { deleted: true, slug }, `Deleted engineer "${slug}".\n`);
    },
  }),

  guilds: defineCommand({
    usage: "paseo-engineers guilds [--json]",
    summary: "List all guilds referenced by global engineers.",
    jsonDesc: "Output JSON array",
    colWidth: 26,
    args: 0,
    run({ values }, ctx) {
      const guilds = aggregateGuilds(loadAllEngineers(ctx.engineersDir, { stderr: ctx.stderr }));
      const text =
        guilds.length === 0
          ? "No guilds found.\n"
          : `${formatTable(
              ["SLUG", "NAME", "COUNT", "ENGINEERS"],
              guilds.map((g) => [g.slug, g.name, String(g.count), g.engineerSlugs.join(", ")]),
            )}\n`;
      return emitOutput(ctx, values, guilds, text);
    },
  }),
};

const PROJECT_COMMANDS = {
  list: defineCommand({
    usage: "paseo-engineers project list [--project <path>] [--json]",
    summary:
      "List engineers assigned to a project, whether each exists globally, and their project instructions.",
    project: true,
    jsonDesc: "Output JSON object",
    colWidth: 26,
    args: 0,
    run({ values }, ctx) {
      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { team, teamFile } = loadProjectTeamState(projectPath);
      const globalMap = new Map(
        loadAllEngineers(ctx.engineersDir, { stderr: ctx.stderr }).map((e) => [e.slug, e]),
      );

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
            ...pickDefined(assignment, PROJECT_KNOWLEDGE_KEYS),
          };
        });

      if (values.json) return emitOutput(ctx, values, { projectPath, teamFile, engineers: entries }, "");
      const body =
        entries.length === 0
          ? "No engineers assigned.\n"
          : `${formatTable(
              ["SLUG", "DEFAULT", "GLOBAL", "NAME", "INSTRUCTIONS"],
              entries.map((entry) => {
                const firstLine =
                  entry.instructions
                    .replace(/\r\n?/g, "\n")
                    .split("\n")
                    .find((line) => line.trim() !== "")
                    ?.trim() ?? "";
                const preview = firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
                return [
                  entry.slug,
                  entry.default ? "yes" : "-",
                  entry.exists ? "ok" : "missing",
                  entry.name ?? "-",
                  preview || "-",
                ];
              }),
            )}\n`;
      return emitOutput(ctx, values, null, `Project: ${projectPath}\n${body}`);
    },
  }),

  assign: defineCommand({
    usage: "paseo-engineers project assign <slug> [options]",
    summary: "Assign an engineer to a project in <project>/.paseo/engineers.json.",
    project: true,
    options: [
      ["--instructions <text>", "Project-specific instructions"],
      ["--instructions-file <path>", 'Read instructions from file (or "-" for stdin)'],
      ["--default", "Mark this engineer as the default for new workspaces"],
      ["--no-default", "Clear the default flag on this engineer"],
      ["--project-memory", "Enable project-scoped engineer memory (default: on)"],
      ["--no-project-memory", "Disable project-scoped engineer memory"],
      ["--mute-global-memory", "Mute global memory in this project (default: unmuted)"],
      ["--no-mute-global-memory", "Unmute global memory in this project"],
      ["--project-skills", "Enable project-scoped engineer skills (default: on)"],
      ["--no-project-skills", "Disable project-scoped engineer skills"],
      ["--allow-missing", "Allow assigning a slug that does not exist globally"],
    ],
    args: 1,
    run({ values, positionals }, ctx) {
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

      const providedInstructions = readTextSource(
        values.instructions,
        values["instructions-file"],
        "instructions",
        { used: false },
        ctx.cwd,
      );
      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { team } = loadProjectTeamState(projectPath);
      const previous = team.engineers[slug];
      const instructions = providedInstructions ?? previous?.instructions ?? "";
      const knowledgeFields = resolveFlagGroup(values, PROJECT_KNOWLEDGE_FLAGS, previous);

      let isDefault = Boolean(previous?.default);
      if (values.default) {
        clearDefaultEngineers(team);
        isDefault = true;
      } else if (values["no-default"]) {
        isDefault = false;
      }

      team.engineers[slug] = {
        instructions,
        ...(isDefault ? { default: true } : {}),
        ...knowledgeFields,
      };
      const teamFile = saveProjectTeam(projectPath, team);
      return emitOutput(
        ctx,
        values,
        {
          projectPath,
          teamFile,
          slug,
          assigned: true,
          default: isDefault,
          exists: Boolean(globalEng),
          instructions,
          ...knowledgeFields,
        },
        `Assigned engineer "${slug}"${isDefault ? " (default)" : ""} to ${projectPath}.\n`,
      );
    },
  }),

  unassign: defineCommand({
    usage: "paseo-engineers project unassign <slug> [--project <path>] [--json]",
    summary: "Unassign an engineer from a project in <project>/.paseo/engineers.json.",
    project: true,
    colWidth: 26,
    args: 1,
    run({ values, positionals }, ctx) {
      const slug = validateSlug(positionals[0]);
      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { team } = loadProjectTeamState(projectPath);
      requireAssigned(team, slug, projectPath);
      delete team.engineers[slug];
      const teamFile = saveProjectTeam(projectPath, team);

      const projectKnowledgeDir = path.join(projectPath, ".paseo", "engineers", slug);
      if (pathExistsSync(projectKnowledgeDir)) {
        writeWarning(
          ctx.stderr,
          `Existing project knowledge directory for "${slug}" was left behind: ${projectKnowledgeDir}.`,
        );
      }
      return emitOutput(
        ctx,
        values,
        { projectPath, teamFile, slug, unassigned: true },
        `Unassigned engineer "${slug}" from ${projectPath}.\n`,
      );
    },
  }),

  "set-instructions": defineCommand({
    usage: "paseo-engineers project set-instructions <slug> [options]",
    summary:
      "Update project-specific instructions for an engineer already assigned to the project.\nProvide --instructions (empty string clears) or --instructions-file.",
    project: true,
    options: [
      ["--instructions <text>", "Project-specific instructions (empty string clears)"],
      ["--instructions-file <path>", 'Read instructions from file (or "-" for stdin)'],
    ],
    args: 1,
    run({ values, positionals }, ctx) {
      const slug = validateSlug(positionals[0]);
      const instructions = readTextSource(
        values.instructions,
        values["instructions-file"],
        "instructions",
        { used: false },
        ctx.cwd,
      );
      if (instructions === undefined) {
        throw new CliError(
          'Provide instructions via --instructions "..." or --instructions-file <path> (use "-" for stdin).',
        );
      }

      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { team } = loadProjectTeamState(projectPath);
      requireAssigned(team, slug, projectPath, true);
      const previous = team.engineers[slug];
      team.engineers[slug] = { ...previous, instructions };
      const teamFile = saveProjectTeam(projectPath, team);
      return emitOutput(
        ctx,
        values,
        { projectPath, teamFile, slug, default: Boolean(previous?.default), instructions },
        `Updated instructions for engineer "${slug}" in ${projectPath}.\n`,
      );
    },
  }),

  "set-default": defineCommand({
    usage: "paseo-engineers project set-default (<slug> | --none) [options]",
    summary:
      "Set or clear the default engineer pre-selected in the New workspace dialog for a project.\nOnly one engineer per project can be the default.\nPassing --none does not create .paseo/engineers.json if none exists yet.",
    project: true,
    options: [["--none", "Clear the default engineer for this project"]],
    run({ values, positionals }, ctx) {
      if (values.none && positionals.length > 0) {
        throw new CliError(
          "Usage: paseo-engineers project set-default --none [--project <path>] [--json]",
        );
      }
      if (!values.none && positionals.length !== 1) {
        throw new CliError(
          "Usage: paseo-engineers project set-default (<slug> | --none) [--project <path>] [--json]",
        );
      }

      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { team, teamFile, exists } = loadProjectTeamState(projectPath);

      if (values.none) {
        const hadDefault = clearDefaultEngineers(team);
        if (exists && hadDefault) saveProjectTeam(projectPath, team);
        const text = !exists
          ? `No project team file exists at ${teamFile}; no default engineer to clear.\n`
          : `Cleared default engineer for ${projectPath}.\n`;
        return emitOutput(ctx, values, { projectPath, teamFile, defaultSlug: null }, text);
      }

      const slug = validateSlug(positionals[0]);
      requireAssigned(team, slug, projectPath, true);
      clearDefaultEngineers(team);
      team.engineers[slug] = { ...team.engineers[slug], default: true };
      saveProjectTeam(projectPath, team);
      return emitOutput(
        ctx,
        values,
        { projectPath, teamFile, defaultSlug: slug },
        `Set default engineer for ${projectPath} to "${slug}".\n`,
      );
    },
  }),
};

const ROOT_HELP = `paseo-engineers - manage global Engineers, guilds, and project team assignments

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

Run "paseo-engineers <command> --help" for command options.`;

const PROJECT_HELP = `Usage: paseo-engineers project <subcommand> [options]

Manage project team assignments stored in <project>/.paseo/engineers.json.
Defaults --project to the nearest enclosing git root (warns when auto-resolved to a git worktree)
or the current directory if not in a git repo.

Subcommands:
  list                              List engineers assigned to a project
  assign <slug>                     Assign a global engineer to a project
  unassign <slug>                   Remove an engineer from a project
  set-instructions <slug>           Set project-specific instructions for an assigned engineer
  set-default <slug | --none>       Set or clear the default engineer for new workspaces

Run "paseo-engineers project <subcommand> --help" for options.`;

function resolveHelp(key) {
  if (!key) return ROOT_HELP;
  if (key === "project") return PROJECT_HELP;
  if (key.startsWith("project ")) {
    const sub = key.slice(8);
    return Object.hasOwn(PROJECT_COMMANDS, sub) ? PROJECT_COMMANDS[sub].help() : null;
  }
  return Object.hasOwn(COMMANDS, key) ? COMMANDS[key].help() : null;
}

function dispatchCommands(argv, ctx, table, rootHelp, label, helpCmd, helpPrefix = "") {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    ctx.stdout.write(`${rootHelp}\n`);
    return 0;
  }
  if (argv[0] === "help") {
    const key = argv.slice(1).join(" ").trim();
    const help = key ? resolveHelp(helpPrefix ? `${helpPrefix} ${key}` : key) : rootHelp;
    if (!help) throw new CliError(`Unknown ${label} "${key}". Run "${helpCmd}" for usage.`);
    ctx.stdout.write(`${help}\n`);
    return 0;
  }
  const [cmd, ...rest] = argv;
  if (Object.hasOwn(table, cmd)) return table[cmd].exec(rest, ctx);
  throw new CliError(`Unknown ${label} "${cmd}". Run "${helpCmd}" for usage.`);
}

COMMANDS.project = {
  help: () => PROJECT_HELP,
  exec: (argv, ctx) =>
    dispatchCommands(
      argv,
      ctx,
      PROJECT_COMMANDS,
      PROJECT_HELP,
      "project subcommand",
      "paseo-engineers project --help",
      "project",
    ),
};

/** Run the CLI with injectable streams, cwd, and environment for easy testing. */
export function runCli(argv, options = {}) {
  const env = options.env ?? process.env;
  const ctx = {
    env,
    cwd: options.cwd ?? process.cwd(),
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    engineersDir: options.engineersDir ?? getEngineersDir(env),
  };

  try {
    return dispatchCommands(argv, ctx, COMMANDS, ROOT_HELP, "command", "paseo-engineers --help");
  } catch (err) {
    ctx.stderr.write(`Error: ${errMsg(err)}\n`);
    return err instanceof CliError ? err.exitCode : 1;
  }
}

function normalizePathForCompare(rawPath) {
  let resolved;
  try {
    resolved = (fs.realpathSync.native ?? fs.realpathSync)(rawPath);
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
  process.exitCode = runCli(process.argv.slice(2));
}
