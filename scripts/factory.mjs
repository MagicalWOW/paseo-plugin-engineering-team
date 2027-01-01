#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WORKER_SLUG_REGEX,
  normalizeTeams,
  parseProjectWorkforce,
  parseWorkerMarkdown,
  serializeProjectWorkforce,
  serializeWorkerMarkdown,
  slugify,
  validateProviderOptions as validateCanonicalProviderOptions,
} from "../server/worker-format.mjs";
import { RESERVED_SLASH_COMMANDS, toSlashCommandName } from "../shared/slash-commands.mjs";

export {
  RESERVED_SLASH_COMMANDS,
  parseWorkerMarkdown,
  serializeWorkerMarkdown,
};

class CliError extends Error {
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
  ["global-memory", "no-global-memory", "globalMemoryEnabled", "global worker memory"],
  ["global-skills", "no-global-skills", "globalSkillsEnabled", "global worker skills"],
];

const PROJECT_KNOWLEDGE_FLAGS = [
  ["project-memory", "no-project-memory", "projectMemoryEnabled", "Enable", "Disable", "project-scoped worker memory", "on"],
  ["mute-global-memory", "no-mute-global-memory", "muteGlobalMemory", "Mute", "Unmute", "global memory in this project", "unmuted"],
  ["project-skills", "no-project-skills", "projectSkillsEnabled", "Enable", "Disable", "project-scoped worker skills", "on"],
];

const PROJECT_KNOWLEDGE_KEYS = PROJECT_KNOWLEDGE_FLAGS.map(([, , key]) => key);

const EMPTY_WORKER_BASE = Object.freeze({
  slug: "",
  name: "",
  teams: [],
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
    ? `Slug "${slug}" ${reason}, so Paseo will not register a direct /${slug} slash command (it still works via @${slug} and /worker ${slug}; teams also work via /team <team>).`
    : null;
}

const isUnlaunchableWorker = (worker) =>
  worker.modelConfigMode === "profile" ? !worker.agentProfileId : !worker.provider;

function pathExistsSync(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function warnOrphanedGlobalDirs(workersDir, slug, warnings, suffix = "") {
  const root = path.dirname(workersDir);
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

/** Resolve the global workers directory from environment variables or default ~/.paseo. */
export function getWorkersDir(env = process.env) {
  const override = env.PASEO_FACTORY_DIR?.trim();
  if (override) return path.resolve(override);
  const paseoHome = env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(path.resolve(paseoHome), "factory", "workers");
}

/** Validate a worker slug and return it, or throw CliError. */
function validateSlug(slug, label = "slug") {
  const value = String(slug ?? "").trim();
  if (!value || !WORKER_SLUG_REGEX.test(value)) {
    throw new CliError(
      `Invalid ${label} "${value}". Must match ${WORKER_SLUG_REGEX} (lowercase letters, digits, hyphens, underscores; starting with a letter or digit).`,
    );
  }
  return value;
}

const validateProviderOptions = (input) => asCliError(() => validateCanonicalProviderOptions(input));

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
function parseOptionAssignment(raw) {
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

function assertSafeProjectWorkforceLocationSync(projectPath) {
  const dotFactoryDir = path.join(projectPath, ".paseo-factory");
  const configFile = path.join(dotFactoryDir, "config.json");
  try {
    const dirStat = fs.lstatSync(dotFactoryDir);
    if (dirStat.isSymbolicLink()) {
      throw new CliError(`Refusing to access symlinked ".paseo-factory" directory in ${projectPath}`);
    }
    if (!dirStat.isDirectory()) {
      throw new CliError(`Refusing to access ".paseo-factory" in ${projectPath}: path is not a directory.`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    if (err?.code !== "ENOENT") throw err;
    return { configFile, exists: false };
  }
  return { configFile, exists: assertSafeRegularFileSync(configFile, ".paseo-factory/config.json") };
}

/** Write a file atomically via temp file + rename in the same directory. */
function atomicWriteFile(filePath, content, label = "file") {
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

const getWorkerFilePath = (slug, workersDir = getWorkersDir()) =>
  path.join(workersDir, `${validateSlug(slug)}.md`);

function listWorkerFiles(workersDir) {
  let entries;
  try {
    entries = fs.readdirSync(workersDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const slug = entry.name.slice(0, -3);
    if (WORKER_SLUG_REGEX.test(slug)) files.push({ slug, filePath: path.join(workersDir, entry.name) });
  }
  return files;
}

function loadAllWorkers(workersDir = getWorkersDir(), options = {}) {
  const stderr = options.stderr ?? process.stderr;
  const workers = [];
  for (const { slug, filePath } of listWorkerFiles(workersDir)) {
    try {
      workers.push(parseWorkerMarkdown(fs.readFileSync(filePath, "utf8"), slug));
    } catch (err) {
      writeWarning(stderr, `Skipping unreadable or malformed worker file "${filePath}": ${errMsg(err)}`);
    }
  }
  return workers.sort((a, b) => a.slug.localeCompare(b.slug));
}

function loadWorker(slug, workersDir = getWorkersDir()) {
  const validSlug = validateSlug(slug);
  const filePath = path.join(workersDir, `${validSlug}.md`);
  if (!assertSafeRegularFileSync(filePath, "worker file")) return null;
  return parseWorkerMarkdown(fs.readFileSync(filePath, "utf8"), validSlug);
}

function saveWorker(worker, workersDir = getWorkersDir()) {
  const filePath = getWorkerFilePath(worker.slug, workersDir);
  atomicWriteFile(filePath, asCliError(() => serializeWorkerMarkdown(worker)), "worker file");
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

export function getProjectWorkforceFilePath(projectPath) {
  return path.join(projectPath, ".paseo-factory", "config.json");
}

function loadProjectWorkforceState(projectPath) {
  const { configFile, exists } = assertSafeProjectWorkforceLocationSync(projectPath);
  if (!exists) return { workforce: { version: 1, workers: {} }, configFile, exists: false };
  try {
    return {
      workforce: parseProjectWorkforce(fs.readFileSync(configFile, "utf8")),
      configFile,
      exists: true,
    };
  } catch (err) {
    throw new CliError(`Failed to parse ${configFile}: ${errMsg(err)}`);
  }
}

function saveProjectWorkforce(projectPath, workforceConfig) {
  const { configFile } = assertSafeProjectWorkforceLocationSync(projectPath);
  atomicWriteFile(
    configFile,
    asCliError(() => serializeProjectWorkforce(workforceConfig)),
    ".paseo-factory/config.json",
  );
  return configFile;
}

function aggregateTeams(workers) {
  const map = new Map();
  for (const worker of workers) {
    for (const teamName of worker.teams) {
      const teamSlug = slugify(teamName);
      if (!teamSlug) continue;
      let entry = map.get(teamSlug);
      if (!entry) map.set(teamSlug, (entry = { name: teamName, slug: teamSlug, slugs: new Set() }));
      entry.slugs.add(worker.slug);
    }
  }
  return [...map.values()]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((t) => {
      const workerSlugs = [...t.slugs].sort();
      return { name: t.name, slug: t.slug, workerSlugs, count: workerSlugs.length };
    });
}

function compileOptions(rows) {
  const booleans = new Set(["help", "json"]);
  const values = new Set();
  const multi = new Set();
  const aliases = new Map([["-h", "--help"]]);
  for (const [flagCol, desc, isMulti] of rows) {
    const match = flagCol.match(/^(--[a-z][a-z0-9-]*)(?:\s+<[^>]+>)?$/);
    if (!match) continue;
    const name = match[1].slice(2);
    if (isMulti) multi.add(name);
    else if (flagCol.includes("<")) values.add(name);
    else booleans.add(name);
    const aliasMatch = desc.match(/alias:\s*(--[a-z][a-z0-9-]*)/);
    if (aliasMatch) aliases.set(aliasMatch[1], match[1]);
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
    token = aliases.get(token) ?? token;
    if (!token.startsWith("--")) {
      if (token.startsWith("-") && token !== "-") throw new CliError(`Unknown option: ${token}.`);
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    let name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);
    const aliased = aliases.get(`--${name}`);
    if (aliased) name = aliased.slice(2);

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

const splitCsvTeams = (rawList) =>
  (rawList ?? []).flatMap((raw) => String(raw).split(",").map((p) => p.trim()).filter(Boolean));

function parseTeamFlagMap(rawList, flagName) {
  const map = new Map();
  for (const raw of rawList ?? []) {
    const parsed = normalizeTeams(splitCsvTeams([raw]));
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

/** Apply create/edit/duplicate options onto a base worker config with strict mode validation. */
function applyWorkerMutationOptions(
  base,
  values,
  resolvedSlug,
  resolvedName,
  cwd = process.cwd(),
  { command = "edit", warnings = [] } = {},
) {
  if (!resolvedName) throw new CliError("Worker name cannot be empty.");

  const stdinState = { used: false };
  const sections = {};
  for (const [flag, prop] of TEXT_SECTIONS) {
    const text = readTextSource(values[flag], values[`${flag}-file`], flag, stdinState, cwd);
    sections[prop] = text !== undefined ? text.trim() : (base[prop] ?? "");
  }

  let teams =
    values.teams !== undefined ? normalizeTeams(splitCsvTeams(values.teams)) : [...base.teams];
  const addedTeams = parseTeamFlagMap(values["add-team"], "add-team");
  const removedTeams = parseTeamFlagMap(values["remove-team"], "remove-team");
  for (const [teamSlug, label] of removedTeams) {
    if (addedTeams.has(teamSlug)) {
      throw new CliError(`Cannot pass both --add-team and --remove-team for the same team "${label}".`);
    }
  }
  if (addedTeams.size > 0) teams = normalizeTeams([...teams, ...addedTeams.values()]);
  if (removedTeams.size > 0) teams = teams.filter((t) => !removedTeams.has(slugify(t)));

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
      `Worker "${base.slug}" uses profile mode${profileDesc}. Custom model options (${nonProviderCustom.join(", ")}) are ignored in profile mode. Pass --clear-profile or --provider <provider> to switch to custom mode.`,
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
    teams,
    ...sections,
    ...modelFields,
    ...resolveFlagGroup(values, GLOBAL_KNOWLEDGE_FLAGS, base),
  };

  if (
    isUnlaunchableWorker(result) &&
    (command === "create" ||
      command === "duplicate" ||
      !isUnlaunchableWorker(base) ||
      hasClearProfile ||
      hasProfile ||
      hasProvider)
  ) {
    warnings.push(
      `Worker "${result.slug}" has no profile or provider configured and cannot be launched in Paseo until you set --profile or --provider.`,
    );
  }
  return result;
}

function formatModelSummary(worker) {
  if (worker.modelConfigMode === "profile") {
    return worker.agentProfileId ? `profile:${worker.agentProfileId}` : "profile:(unset)";
  }
  const spec = worker.provider
    ? worker.model
      ? `${worker.provider}/${worker.model}`
      : worker.provider
    : "(unset)";
  const extras = [];
  if (worker.modeId) extras.push(`mode=${worker.modeId}`);
  if (worker.thinkingOptionId) extras.push(`thinking=${worker.thinkingOptionId}`);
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
          ["--name <name>", "Worker display name (required)"],
          ["--slug <slug>", "Worker slug (auto-derived from name if omitted)"],
          ["--teams <csv>", "Comma-separated team names (repeatable; alias: --team)", true],
        ]
      : [
          ...(mode === "edit"
            ? [
                ["--new-slug <slug>", "Rename worker slug and markdown filename"],
                ["--name <name>", "Update display name"],
              ]
            : [
                ["--name <name>", 'New display name (default: "<Source Name> Copy")'],
                ["--slug <slug>", 'New worker slug (derived from --name, or unique "<slug>-copy" if both omitted)'],
              ]),
          ["--teams <csv>", "Replace all teams (empty string clears teams; alias: --team)", true],
          ["--add-team <team>", "Add a team (repeatable)", true],
          ["--remove-team <team>", "Remove a team (repeatable)", true],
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
    ...GLOBAL_KNOWLEDGE_FLAGS.flatMap(([pos, neg, , label]) => [
      [`--${pos}`, `Enable ${label}${knowledgeSuffix || " (default: on)"}`],
      [`--${neg}`, `Disable ${label}${knowledgeSuffix}`],
    ]),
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

function requireWorker(rawSlug, ctx, label = "slug") {
  const slug = validateSlug(rawSlug, label);
  const worker = loadWorker(slug, ctx.workersDir);
  if (!worker) throw new CliError(`Worker "${slug}" not found in ${ctx.workersDir}.`);
  return { slug, worker };
}

function deriveSlugFromName(name) {
  const derived = slugify(name);
  if (!derived) throw new CliError(`Could not derive a valid slug from name "${name}". Pass --slug explicitly.`);
  return validateSlug(derived);
}

function clearDefaultWorkers(workforce) {
  let hadDefault = false;
  for (const existingSlug of Object.keys(workforce.workers)) {
    if (workforce.workers[existingSlug]?.default) {
      delete workforce.workers[existingSlug].default;
      hadDefault = true;
    }
  }
  return hadDefault;
}

function requireAssigned(workforce, slug, projectPath, withAssignHint = false) {
  if (!Object.hasOwn(workforce.workers, slug)) {
    const hint = withAssignHint ? ` Assign it first with "factory project assign ${slug}".` : "";
    throw new CliError(`Worker "${slug}" is not assigned to project ${projectPath}.${hint}`);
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

function finalizeWorkerSave(
  ctx,
  values,
  worker,
  warnings,
  humanMessage,
  checkSlash = true,
  shouldSave = true,
) {
  if (shouldSave) saveWorker(worker, ctx.workersDir);
  if (checkSlash) {
    const slashWarning = getSlashCommandWarning(worker.slug);
    if (slashWarning) warnings.push(slashWarning);
  }
  for (const warning of warnings) writeWarning(ctx.stderr, warning);
  return emitOutput(ctx, values, worker, humanMessage);
}

const COMMANDS = {
  list: defineCommand({
    usage: "factory list [--team <team>] [--json]",
    summary: "List all global workers stored in the workers directory.",
    options: [["--team <team>", "Filter workers belonging to this team"]],
    jsonDesc: "Output JSON array",
    colWidth: 26,
    args: 0,
    run({ values }, ctx) {
      const targetTeam = values.team !== undefined ? slugify(values.team) : null;
      if (values.team !== undefined && !targetTeam) {
        throw new CliError(`Invalid --team filter "${values.team}".`);
      }
      let workers = loadAllWorkers(ctx.workersDir, { stderr: ctx.stderr });
      if (targetTeam) workers = workers.filter((w) => w.teams.some((t) => slugify(t) === targetTeam));
      const text =
        workers.length === 0
          ? values.team
            ? `No workers found in team "${values.team}".\n`
            : "No workers found.\n"
          : `${formatTable(
              ["SLUG", "NAME", "TEAMS", "MODEL"],
              workers.map((w) => [
                w.slug,
                w.name,
                w.teams.length > 0 ? w.teams.join(", ") : "-",
                formatModelSummary(w),
              ]),
            )}\n`;
      return emitOutput(ctx, values, workers, text);
    },
  }),

  show: defineCommand({
    usage: "factory show <slug> [--json]",
    summary: "Show full configuration and prompt sections for a global worker.",
    jsonDesc: "Output JSON object",
    colWidth: 26,
    args: 1,
    run({ values, positionals }, ctx) {
      const { worker } = requireWorker(positionals[0], ctx);
      if (values.json) return emitOutput(ctx, values, worker, "");
      const lines = [
        `Slug:    ${worker.slug}`,
        `Name:    ${worker.name}`,
        `Teams:   ${worker.teams.length > 0 ? worker.teams.join(", ") : "-"}`,
        `Config:  ${formatModelSummary(worker)}`,
      ];
      if (Object.keys(worker.providerOptions).length > 0) {
        lines.push(`Options: ${JSON.stringify(worker.providerOptions)}`);
      }
      if (worker.globalMemoryEnabled !== undefined || worker.globalSkillsEnabled !== undefined) {
        lines.push(
          `Global:  memory=${worker.globalMemoryEnabled !== false ? "on" : "off"}, skills=${worker.globalSkillsEnabled !== false ? "on" : "off"}`,
        );
      }
      for (const [, prop, title] of TEXT_SECTIONS) lines.push("", `${title}:`, worker[prop] || "(empty)");
      return emitOutput(ctx, values, worker, `${lines.join("\n")}\n`);
    },
  }),

  create: defineCommand({
    usage: "factory create --name <name> [options]",
    summary:
      "Create a new global worker definition file (<slug>.md).\nUse either --profile <id> OR custom provider/model options (they cannot be combined).",
    options: mutationOptions("create"),
    jsonDesc: "Output created worker as JSON",
    args: 0,
    run({ values }, ctx) {
      if (values.name === undefined) throw new CliError("Missing required option: --name <name>.");
      const name = values.name.trim();
      if (!name) throw new CliError("Option --name cannot be empty.");
      const slug = values.slug !== undefined ? validateSlug(values.slug) : deriveSlugFromName(name);
      const existingPath = getWorkerFilePath(slug, ctx.workersDir);
      if (assertSafeRegularFileSync(existingPath, "worker file")) {
        throw new CliError(
          `Worker "${slug}" already exists at ${existingPath}. Use "factory edit ${slug}" to update it.`,
        );
      }
      const warnings = [];
      const worker = applyWorkerMutationOptions(EMPTY_WORKER_BASE, values, slug, name, ctx.cwd, {
        command: "create",
        warnings,
      });
      return finalizeWorkerSave(
        ctx,
        values,
        worker,
        warnings,
        `Created worker "${worker.slug}" (${worker.name}).\n`,
      );
    },
  }),

  edit: defineCommand({
    usage: "factory edit <slug> [options]",
    summary:
      "Update fields on an existing global worker.\nCustom model options require custom mode (pass --clear-profile or --provider to switch from profile mode).",
    options: mutationOptions("edit"),
    jsonDesc: "Output updated worker as JSON",
    args: 1,
    run({ values, positionals }, ctx) {
      const { slug, worker: current } = requireWorker(positionals[0], ctx);
      if (!Object.keys(values).some((k) => k !== "help" && k !== "json")) {
        throw new CliError(
          'No changes specified. Pass at least one option to update (run "factory edit --help" for options).',
        );
      }
      const nextSlug =
        values["new-slug"] !== undefined ? validateSlug(values["new-slug"], "new-slug") : slug;
      const isRename = nextSlug !== slug;
      const newPath = getWorkerFilePath(nextSlug, ctx.workersDir);
      if (isRename && assertSafeRegularFileSync(newPath, "worker file")) {
        throw new CliError(
          `Cannot rename "${slug}" to "${nextSlug}": target worker already exists at ${newPath}.`,
        );
      }
      if (values.name !== undefined && !values.name.trim()) {
        throw new CliError("Option --name cannot be empty.");
      }

      const warnings = [];
      const updated = applyWorkerMutationOptions(
        current,
        values,
        nextSlug,
        values.name !== undefined ? values.name.trim() : current.name,
        ctx.cwd,
        { command: "edit", warnings },
      );
      if (isRename) {
        saveWorker(updated, ctx.workersDir);
        try {
          fs.unlinkSync(getWorkerFilePath(slug, ctx.workersDir));
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        warnings.push(
          `Renaming "${slug}" to "${nextSlug}" does not update .paseo-factory/config.json or per-project .paseo-factory/workers/${slug}/ folders; update affected project assignments manually.`,
        );
        warnOrphanedGlobalDirs(ctx.workersDir, slug, warnings, ` and not moved to "${nextSlug}"`);
      }
      return finalizeWorkerSave(
        ctx,
        values,
        updated,
        warnings,
        isRename
          ? `Renamed and updated worker "${slug}" -> "${nextSlug}" (${updated.name}).\n`
          : `Updated worker "${updated.slug}" (${updated.name}).\n`,
        isRename,
        !isRename,
      );
    },
  }),

  duplicate: defineCommand({
    usage: "factory duplicate <source-slug> [options]",
    summary:
      'Duplicate an existing global worker into a new markdown file (<new-slug>.md).\nIf --name and --slug are omitted, generates "<Name> Copy" and a unique "<slug>-copy" slug.\nIf only --name is given, derives --slug from --name. If only --slug is given, defaults name to "<Name> Copy".',
    options: mutationOptions("duplicate"),
    jsonDesc: "Output duplicated worker as JSON",
    args: 1,
    run({ values, positionals }, ctx) {
      const { slug: sourceSlug, worker: source } = requireWorker(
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
        const existingSlugs = new Set(listWorkerFiles(ctx.workersDir).map((f) => f.slug));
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

      if (assertSafeRegularFileSync(getWorkerFilePath(nextSlug, ctx.workersDir), "worker file")) {
        throw new CliError(`Worker "${nextSlug}" already exists. Pass --slug with a unique slug.`);
      }

      const warnings = [];
      const duplicated = applyWorkerMutationOptions(source, values, nextSlug, nextName, ctx.cwd, {
        command: "duplicate",
        warnings,
      });
      return finalizeWorkerSave(
        ctx,
        values,
        duplicated,
        warnings,
        `Duplicated worker "${sourceSlug}" -> "${duplicated.slug}" (${duplicated.name}).\n`,
      );
    },
  }),

  delete: defineCommand({
    usage: "factory delete <slug> [--json]",
    summary: "Delete a global worker markdown file.",
    colWidth: 26,
    args: 1,
    run({ values, positionals }, ctx) {
      const slug = validateSlug(positionals[0]);
      const filePath = getWorkerFilePath(slug, ctx.workersDir);
      if (!assertSafeRegularFileSync(filePath, "worker file")) {
        throw new CliError(`Worker "${slug}" not found in ${ctx.workersDir}.`);
      }
      fs.unlinkSync(filePath);
      const warnings = [];
      warnOrphanedGlobalDirs(ctx.workersDir, slug, warnings);
      for (const warning of warnings) writeWarning(ctx.stderr, warning);
      return emitOutput(ctx, values, { deleted: true, slug }, `Deleted worker "${slug}".\n`);
    },
  }),

  teams: defineCommand({
    usage: "factory teams [--json]",
    summary: "List all teams referenced by global workers.",
    jsonDesc: "Output JSON array",
    colWidth: 26,
    args: 0,
    run({ values }, ctx) {
      const teams = aggregateTeams(loadAllWorkers(ctx.workersDir, { stderr: ctx.stderr }));
      const text =
        teams.length === 0
          ? "No teams found.\n"
          : `${formatTable(
              ["SLUG", "NAME", "COUNT", "WORKERS"],
              teams.map((t) => [t.slug, t.name, String(t.count), t.workerSlugs.join(", ")]),
            )}\n`;
      return emitOutput(ctx, values, teams, text);
    },
  }),
};

const PROJECT_COMMANDS = {
  list: defineCommand({
    usage: "factory project list [--project <path>] [--json]",
    summary:
      "List workers assigned to a project and whether each exists globally.",
    project: true,
    jsonDesc: "Output JSON object",
    colWidth: 26,
    args: 0,
    run({ values }, ctx) {
      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { workforce, configFile } = loadProjectWorkforceState(projectPath);
      const globalMap = new Map(
        loadAllWorkers(ctx.workersDir, { stderr: ctx.stderr }).map((w) => [w.slug, w]),
      );

      const entries = Object.keys(workforce.workers)
        .sort()
        .map((slug) => {
          const globalWorker = globalMap.get(slug);
          const assignment = workforce.workers[slug];
          return {
            slug,
            exists: Boolean(globalWorker),
            name: globalWorker?.name ?? null,
            teams: globalWorker?.teams ?? [],
            default: Boolean(assignment.default),
            ...pickDefined(assignment, PROJECT_KNOWLEDGE_KEYS),
          };
        });

      if (values.json) return emitOutput(ctx, values, { projectPath, configFile, workers: entries }, "");
      const body =
        entries.length === 0
          ? "No workers assigned.\n"
          : `${formatTable(
              ["SLUG", "DEFAULT", "GLOBAL", "NAME"],
              entries.map((entry) => [
                entry.slug,
                entry.default ? "yes" : "-",
                entry.exists ? "ok" : "missing",
                entry.name ?? "-",
              ]),
            )}\n`;
      return emitOutput(ctx, values, null, `Project: ${projectPath}\n${body}`);
    },
  }),

  assign: defineCommand({
    usage: "factory project assign <slug> [options]",
    summary: "Assign a worker to a project in <project>/.paseo-factory/config.json.",
    project: true,
    options: [
      ["--default", "Mark this worker as the default for new workspaces"],
      ["--no-default", "Clear the default flag on this worker"],
      ...PROJECT_KNOWLEDGE_FLAGS.flatMap(([pos, neg, , posVerb, negVerb, label, def]) => [
        [`--${pos}`, `${posVerb} ${label} (default: ${def})`],
        [`--${neg}`, `${negVerb} ${label}`],
      ]),
      ["--allow-missing", "Allow assigning a slug that does not exist globally"],
    ],
    args: 1,
    run({ values, positionals }, ctx) {
      if (values.default && values["no-default"]) {
        throw new CliError("Cannot pass both --default and --no-default.");
      }
      const slug = validateSlug(positionals[0]);
      const globalWorker = loadWorker(slug, ctx.workersDir);
      if (!globalWorker && !values["allow-missing"]) {
        throw new CliError(
          `Global worker "${slug}" does not exist in ${ctx.workersDir}. Create it first or pass --allow-missing.`,
        );
      }

      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { workforce } = loadProjectWorkforceState(projectPath);
      const previous = Object.hasOwn(workforce.workers, slug) ? workforce.workers[slug] : undefined;
      const knowledgeFields = resolveFlagGroup(values, PROJECT_KNOWLEDGE_FLAGS, previous);

      let isDefault = Boolean(previous?.default);
      if (values.default) {
        clearDefaultWorkers(workforce);
        isDefault = true;
      } else if (values["no-default"]) {
        isDefault = false;
      }

      workforce.workers[slug] = {
        ...(isDefault ? { default: true } : {}),
        ...knowledgeFields,
      };
      const configFile = saveProjectWorkforce(projectPath, workforce);
      return emitOutput(
        ctx,
        values,
        {
          projectPath,
          configFile,
          slug,
          assigned: true,
          default: isDefault,
          exists: Boolean(globalWorker),
          ...knowledgeFields,
        },
        `Assigned worker "${slug}"${isDefault ? " (default)" : ""} to ${projectPath}.\n`,
      );
    },
  }),

  unassign: defineCommand({
    usage: "factory project unassign <slug> [--project <path>] [--json]",
    summary: "Unassign a worker from a project in <project>/.paseo-factory/config.json.",
    project: true,
    colWidth: 26,
    args: 1,
    run({ values, positionals }, ctx) {
      const slug = validateSlug(positionals[0]);
      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { workforce } = loadProjectWorkforceState(projectPath);
      requireAssigned(workforce, slug, projectPath);
      delete workforce.workers[slug];
      const configFile = saveProjectWorkforce(projectPath, workforce);

      const projectKnowledgeDir = path.join(projectPath, ".paseo-factory", "workers", slug);
      if (pathExistsSync(projectKnowledgeDir)) {
        writeWarning(
          ctx.stderr,
          `Existing project knowledge directory for "${slug}" was left behind: ${projectKnowledgeDir}.`,
        );
      }
      return emitOutput(
        ctx,
        values,
        { projectPath, configFile, slug, unassigned: true },
        `Unassigned worker "${slug}" from ${projectPath}.\n`,
      );
    },
  }),

  "set-default": defineCommand({
    usage: "factory project set-default (<slug> | --none) [options]",
    summary:
      "Set or clear the default worker pre-selected in the New workspace dialog for a project.\nOnly one worker per project can be the default.\nPassing --none does not create .paseo-factory/config.json if none exists yet.",
    project: true,
    options: [["--none", "Clear the default worker for this project"]],
    run({ values, positionals }, ctx) {
      if (values.none && positionals.length > 0) {
        throw new CliError(
          "Usage: factory project set-default --none [--project <path>] [--json]",
        );
      }
      if (!values.none && positionals.length !== 1) {
        throw new CliError(
          "Usage: factory project set-default (<slug> | --none) [--project <path>] [--json]",
        );
      }

      const projectPath = resolveValidatedProjectPath(values.project, ctx);
      const { workforce, configFile, exists } = loadProjectWorkforceState(projectPath);

      if (values.none) {
        const hadDefault = clearDefaultWorkers(workforce);
        if (exists && hadDefault) saveProjectWorkforce(projectPath, workforce);
        const text = !exists
          ? `No project workforce file exists at ${configFile}; no default worker to clear.\n`
          : `Cleared default worker for ${projectPath}.\n`;
        return emitOutput(ctx, values, { projectPath, configFile, defaultSlug: null }, text);
      }

      const slug = validateSlug(positionals[0]);
      requireAssigned(workforce, slug, projectPath, true);
      clearDefaultWorkers(workforce);
      workforce.workers[slug] = { ...workforce.workers[slug], default: true };
      saveProjectWorkforce(projectPath, workforce);
      return emitOutput(
        ctx,
        values,
        { projectPath, configFile, defaultSlug: slug },
        `Set default worker for ${projectPath} to "${slug}".\n`,
      );
    },
  }),
};

const ROOT_HELP = `factory - manage global Workers, Teams, and project workforce assignments

Usage:
  factory <command> [options]

Commands:
  list                      List global workers
  show <slug>               Show full details for a worker
  create                    Create a global worker
  edit <slug>               Edit an existing global worker
  duplicate <slug>          Duplicate a global worker
  delete <slug>             Delete a global worker
  teams                     List all teams across global workers
  project <subcommand>      Manage workers assigned to a project

Global options:
  --json                    Output machine-readable JSON
  -h, --help                Show help for a command

Environment:
  PASEO_FACTORY_DIR         Override global workers directory (default: ~/.paseo/factory/workers)
  PASEO_HOME                Override Paseo home directory (default: ~/.paseo)

Run "factory <command> --help" for command options.`;

const PROJECT_HELP = `Usage: factory project <subcommand> [options]

Manage project workforce assignments stored in <project>/.paseo-factory/config.json.
Defaults --project to the nearest enclosing git root (warns when auto-resolved to a git worktree)
or the current directory if not in a git repo.

Subcommands:
  list                              List workers assigned to a project
  assign <slug>                     Assign a global worker to a project
  unassign <slug>                   Remove a worker from a project
  set-default <slug | --none>       Set or clear the default worker for new workspaces

Run "factory project <subcommand> --help" for options.`;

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
      "factory project --help",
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
    workersDir: options.workersDir ?? getWorkersDir(env),
  };

  try {
    return dispatchCommands(argv, ctx, COMMANDS, ROOT_HELP, "command", "factory --help");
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
