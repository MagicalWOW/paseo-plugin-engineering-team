/**
 * Canonical zero-dependency parser and serializer for Paseo Engineer Markdown
 * files (YAML frontmatter + Markdown sections) and project team JSON files
 * (`.paseo/engineers.json`).
 *
 * Shared directly by the `paseo-engineers` server runtime and the
 * `scripts/paseo-engineers.mjs` CLI.
 */

export const ENGINEER_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

const SIMPLE_YAML_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
// ASCII space only (never \t, \r, \n) and no leading YAML indicator characters (@, +, -, ?, :, #, etc.).
const SAFE_UNQUOTED_SCALAR_REGEX = /^[A-Za-z0-9._/][A-Za-z0-9._/ -]*$/;
const YAML_RESERVED_SCALARS = new Set([
  "true",
  "false",
  "null",
  "yes",
  "no",
  "on",
  "off",
  "~",
  ".nan",
  ".inf",
  "+.inf",
  "-.inf",
]);
const YAML_NUMBER_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const YAML_RADIX_NUMBER_REGEX = /^[+-]?0[xXoObB][0-9a-fA-F_]+$/;
const YAML_BLOCK_SCALAR_REGEX = /^[|>][+-]?\d*$/;

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Convert any display name or guild name into a clean lowercase slug. */
export function slugify(input) {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

/** Deduplicate and trim a list of guild labels while keeping first-seen display casing. */
export function normalizeGuilds(guilds) {
  const seen = new Set();
  const out = [];
  for (const raw of guilds ?? []) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    const key = slugify(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

const FORBIDDEN_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Validate a providerOptions record and return a normalized shallow copy with sorted keys. */
export function validateProviderOptions(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("providerOptions must be a plain object.");
  }
  const out = {};
  for (const key of Object.keys(input).sort(compareCodeUnits)) {
    if (!key) {
      throw new Error("providerOptions keys cannot be empty.");
    }
    if (FORBIDDEN_OPTION_KEYS.has(key)) {
      throw new Error(`Forbidden providerOptions key "${key}".`);
    }
    const val = input[key];
    const valid =
      val === null ||
      typeof val === "string" ||
      typeof val === "boolean" ||
      (typeof val === "number" && Number.isFinite(val));
    if (!valid) {
      throw new Error(
        `Invalid providerOptions value for "${key}". Values must be string, finite number, boolean, or null.`,
      );
    }
    out[key] = val;
  }
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatYamlScalar(value) {
  const str = String(value ?? "");
  if (str.length === 0) return '""';
  if (str !== str.trim()) return JSON.stringify(str);
  if (str === "---" || str === "...") return JSON.stringify(str);
  const lower = str.toLowerCase();
  if (YAML_RESERVED_SCALARS.has(lower)) return JSON.stringify(str);
  if (YAML_NUMBER_REGEX.test(str) || YAML_RADIX_NUMBER_REGEX.test(str)) {
    return JSON.stringify(str);
  }
  if (!SAFE_UNQUOTED_SCALAR_REGEX.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function formatYamlKey(key) {
  if (SIMPLE_YAML_KEY_REGEX.test(key) && !YAML_RESERVED_SCALARS.has(key.toLowerCase())) {
    return key;
  }
  return JSON.stringify(key);
}

function formatProviderOptionValue(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("providerOptions numeric values must be finite.");
    }
    return String(value);
  }
  return formatYamlScalar(value);
}

function stripUnquotedComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "#") {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function parseDoubleQuotedScalar(trimmed) {
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      if (i !== trimmed.length - 1) {
        throw new Error(`Unexpected trailing characters after double-quoted YAML scalar: ${trimmed}`);
      }
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed !== "string") {
          throw new Error("Expected string scalar.");
        }
        return parsed;
      } catch (err) {
        throw new Error(
          `Invalid double-quoted YAML scalar ${trimmed}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    i += 1;
  }
  throw new Error(`Unterminated double-quoted YAML scalar: ${trimmed}`);
}

function parseSingleQuotedScalar(trimmed) {
  let out = "";
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "'") {
      if (trimmed[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      if (i !== trimmed.length - 1) {
        throw new Error(`Unexpected trailing characters after single-quoted YAML scalar: ${trimmed}`);
      }
      return out;
    }
    out += ch;
    i += 1;
  }
  throw new Error(`Unterminated single-quoted YAML scalar: ${trimmed}`);
}

function parseYamlStringScalar(raw) {
  const trimmed = stripUnquotedComment(raw).trim();
  if (trimmed.length === 0) {
    return { value: "", wasQuoted: false };
  }
  if (trimmed.startsWith('"')) {
    return { value: parseDoubleQuotedScalar(trimmed), wasQuoted: true };
  }
  if (trimmed.startsWith("'")) {
    return { value: parseSingleQuotedScalar(trimmed), wasQuoted: true };
  }
  if (YAML_BLOCK_SCALAR_REGEX.test(trimmed)) {
    throw new Error(`Unsupported YAML block scalar indicator "${trimmed}".`);
  }
  if (trimmed.startsWith("&") || trimmed.startsWith("*") || trimmed.startsWith("!")) {
    throw new Error(`Unsupported YAML indicator in scalar "${trimmed}".`);
  }
  return { value: trimmed, wasQuoted: false };
}

function parseYamlBooleanScalar(raw, fieldName) {
  const { value, wasQuoted } = parseYamlStringScalar(raw);
  if (wasQuoted || (value !== "true" && value !== "false")) {
    throw new Error(
      `Invalid boolean value "${raw}" for "${fieldName}" in YAML frontmatter (expected true or false).`,
    );
  }
  return value === "true";
}

/** Parse a YAML scalar into a typed providerOption value (string | number | boolean | null). */
export function parseProviderOptionScalar(raw) {
  const { value, wasQuoted } = parseYamlStringScalar(raw);
  if (wasQuoted) return value;
  if (value === "" || value === "null" || value === "~") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (value.startsWith("[") || value.startsWith("{")) {
    throw new Error(`Unsupported nested collection value in providerOptions: ${value}`);
  }
  if (YAML_NUMBER_REGEX.test(value)) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw new Error(`Non-finite numeric value in providerOptions: "${value}".`);
    }
    return num;
  }
  return value;
}

function findKeyValueSeparator(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === ":") {
      const next = line[i + 1];
      if (next === undefined || /\s/.test(next)) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelCommas(content) {
  const parts = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (content[i + 1] === "'") {
          current += content[i + 1];
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === "\\") {
        if (i + 1 < content.length) {
          current += content[i + 1];
          i += 1;
        }
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
    } else if (ch === "]" || ch === "}") {
      if (depth === 0) {
        throw new Error(`Unmatched closing "${ch}" in YAML flow collection.`);
      }
      depth -= 1;
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }

  if (inSingle || inDouble) {
    throw new Error("Unterminated quoted string in YAML flow collection.");
  }
  if (depth !== 0) {
    throw new Error("Unterminated nested bracket or brace in YAML flow collection.");
  }

  if (current.trim().length > 0) {
    parts.push(current);
  }
  return parts;
}

function parseInlineStringArray(raw) {
  const trimmed = stripUnquotedComment(raw).trim();
  if (trimmed === "[]") return [];
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) {
      throw new Error(`Unterminated YAML sequence for guilds: ${trimmed}`);
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    for (const part of splitTopLevelCommas(inner)) {
      const partTrimmed = part.trim();
      if (!partTrimmed) {
        throw new Error(`Empty item in guilds sequence: ${trimmed}`);
      }
      if (partTrimmed.startsWith("[") || partTrimmed.startsWith("{")) {
        throw new Error(`Nested collection is not supported in guilds: ${trimmed}`);
      }
      const value = parseYamlStringScalar(partTrimmed).value.trim();
      if (value) items.push(value);
    }
    return items;
  }
  if (trimmed.startsWith("{")) {
    throw new Error(`Expected array or string for guilds, got mapping: ${trimmed}`);
  }
  const { value, wasQuoted } = parseYamlStringScalar(trimmed);
  const clean = value.trim();
  if (!clean) return [];
  if (wasQuoted) return [clean];
  return clean
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseInlineProviderOptions(raw) {
  const trimmed = stripUnquotedComment(raw).trim();
  if (!trimmed || trimmed === "{}") return {};
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new Error(`Invalid inline providerOptions mapping: ${trimmed}`);
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) {
      throw new Error("providerOptions must be an object.");
    }
    return validateProviderOptions(parsed);
  } catch (jsonErr) {
    // Only fall back to YAML flow mapping syntax if JSON.parse failed as syntax error,
    // NOT if validateProviderOptions rejected nested/invalid values.
    if (!(jsonErr instanceof SyntaxError)) {
      throw jsonErr;
    }
  }

  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};
  const out = {};
  for (const pair of splitTopLevelCommas(inner)) {
    const colonIdx = findKeyValueSeparator(pair);
    if (colonIdx === -1) {
      throw new Error(`Malformed entry in inline providerOptions: "${pair.trim()}".`);
    }
    const key = parseYamlStringScalar(pair.slice(0, colonIdx)).value.trim();
    if (!key) {
      throw new Error(`Empty key in inline providerOptions: "${pair.trim()}".`);
    }
    out[key] = parseProviderOptionScalar(pair.slice(colonIdx + 1));
  }
  return validateProviderOptions(out);
}

function parseFrontmatterBlock(yamlText) {
  const data = {};
  const lines = yamlText.split("\n");

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      index += 1;
      continue;
    }

    if (/^\s/.test(line)) {
      throw new Error(`Unexpected indentation in YAML frontmatter on line ${index + 1}: "${line}".`);
    }

    const colonIdx = findKeyValueSeparator(line);
    if (colonIdx === -1) {
      throw new Error(`Malformed YAML frontmatter line ${index + 1}: "${line}".`);
    }

    const rawKey = line.slice(0, colonIdx).trim();
    const key = parseYamlStringScalar(rawKey).value.trim();
    if (!key) {
      throw new Error(`Empty key in YAML frontmatter on line ${index + 1}.`);
    }
    const rawValue = stripUnquotedComment(line.slice(colonIdx + 1)).trim();

    if (key === "guilds") {
      if (rawValue.length > 0) {
        data.guilds = parseInlineStringArray(rawValue);
        index += 1;
      } else {
        const items = [];
        index += 1;
        while (index < lines.length) {
          const nextLine = lines[index] ?? "";
          const nextTrimmed = nextLine.trim();
          if (!nextTrimmed || nextTrimmed.startsWith("#")) {
            index += 1;
            continue;
          }
          if (!/^\s+/.test(nextLine)) break;
          const itemMatch = nextLine.match(/^\s+-(?:\s+(.*))?$/);
          if (!itemMatch) {
            throw new Error(
              `Malformed guilds list entry on frontmatter line ${index + 1}: "${nextLine}".`,
            );
          }
          const rawItem = (itemMatch[1] ?? "").trim();
          const itemValue = parseYamlStringScalar(rawItem).value.trim();
          if (itemValue) items.push(itemValue);
          index += 1;
        }
        data.guilds = items;
      }
      continue;
    }

    if (key === "providerOptions") {
      if (rawValue.length > 0) {
        data.providerOptions = parseInlineProviderOptions(rawValue);
        index += 1;
      } else {
        const map = {};
        let expectedIndent = null;
        index += 1;
        while (index < lines.length) {
          const nextLine = lines[index] ?? "";
          const nextTrimmed = nextLine.trim();
          if (!nextTrimmed || nextTrimmed.startsWith("#")) {
            index += 1;
            continue;
          }
          const indentMatch = nextLine.match(/^(\s+)/);
          if (!indentMatch) break;
          const indentLen = indentMatch[1].length;
          if (expectedIndent === null) {
            expectedIndent = indentLen;
          } else if (indentLen !== expectedIndent) {
            throw new Error(
              `Unsupported nested or misaligned indentation in providerOptions on line ${index + 1}: "${nextLine}".`,
            );
          }
          const subColonIdx = findKeyValueSeparator(nextLine);
          if (subColonIdx === -1) {
            throw new Error(
              `Malformed providerOptions entry on line ${index + 1}: "${nextLine}".`,
            );
          }
          const subKey = parseYamlStringScalar(nextLine.slice(0, subColonIdx)).value.trim();
          if (!subKey) {
            throw new Error(`Empty key in providerOptions on line ${index + 1}.`);
          }
          map[subKey] = parseProviderOptionScalar(nextLine.slice(subColonIdx + 1));
          index += 1;
        }
        data.providerOptions = validateProviderOptions(map);
      }
      continue;
    }

    const { value: scalar } = parseYamlStringScalar(rawValue);
    switch (key) {
      case "slug":
        data.slug = scalar;
        break;
      case "name":
        data.name = scalar;
        break;
      case "modelConfigMode":
        if (scalar && scalar !== "profile" && scalar !== "custom") {
          throw new Error(
            `Invalid modelConfigMode "${scalar}" in YAML frontmatter (expected "profile" or "custom").`,
          );
        }
        data.modelConfigMode = scalar;
        break;
      case "agentProfileId":
        data.agentProfileId = scalar;
        break;
      case "provider":
        data.provider = scalar;
        break;
      case "model":
        data.model = scalar;
        break;
      case "modeId":
        data.modeId = scalar;
        break;
      case "thinkingOptionId":
        data.thinkingOptionId = scalar;
        break;
      case "globalMemoryEnabled":
        data.globalMemoryEnabled = parseYamlBooleanScalar(rawValue, "globalMemoryEnabled");
        break;
      case "globalSkillsEnabled":
        data.globalSkillsEnabled = parseYamlBooleanScalar(rawValue, "globalSkillsEnabled");
        break;
      default:
        break;
    }
    index += 1;
  }

  return data;
}

function matchSectionHeading(heading) {
  const normalized = heading.trim().toLowerCase().replace(/\s+/g, " ");
  switch (normalized) {
    case "goal":
      return "goal";
    case "job description":
      return "jobDescription";
    case "success criteria":
      return "successCriteria";
    case "when to call":
      return "whenToCall";
    case "what not to do":
      return "whatNotToDo";
    default:
      return null;
  }
}

// Matches an ATX `##` heading with optional leading backslash escapes and optional CommonMark closing `#`s.
const SECTION_HEADING_LINE_REGEX = /^(\\*)##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE_OPEN_REGEX = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_REGEX = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

function updateFenceState(line, activeFence) {
  if (activeFence) {
    const closeMatch = line.match(FENCE_CLOSE_REGEX);
    if (
      closeMatch &&
      closeMatch[1][0] === activeFence.char &&
      closeMatch[1].length >= activeFence.len
    ) {
      return { insideFence: true, nextFence: null };
    }
    return { insideFence: true, nextFence: activeFence };
  }

  const openMatch = line.match(FENCE_OPEN_REGEX);
  if (openMatch) {
    const marker = openMatch[1];
    const info = openMatch[2] ?? "";
    // Per CommonMark, backtick fence info strings cannot contain backticks.
    if (marker[0] === "~" || !info.includes("`")) {
      return {
        insideFence: true,
        nextFence: { char: marker[0], len: marker.length },
      };
    }
  }

  return { insideFence: false, nextFence: null };
}

function normalizeBodySection(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").trim();
}

function escapeSectionBody(content) {
  if (!content) return "";
  let activeFence = null;
  return content
    .split("\n")
    .map((line) => {
      const { insideFence, nextFence } = updateFenceState(line, activeFence);
      activeFence = nextFence;
      if (insideFence) {
        return line;
      }
      const match = line.match(SECTION_HEADING_LINE_REGEX);
      if (match && matchSectionHeading(match[2] ?? "")) {
        return `\\${line}`;
      }
      return line;
    })
    .join("\n");
}

function parseBodySections(body) {
  const sections = {
    goal: [],
    jobDescription: [],
    successCriteria: [],
    whenToCall: [],
    whatNotToDo: [],
  };

  let currentSection = null;
  let activeFence = null;

  for (const line of body.split("\n")) {
    const { insideFence, nextFence } = updateFenceState(line, activeFence);
    activeFence = nextFence;

    if (insideFence) {
      if (currentSection) {
        sections[currentSection].push(line);
      }
      continue;
    }

    const headingMatch = line.match(SECTION_HEADING_LINE_REGEX);
    if (headingMatch) {
      const matchedSection = matchSectionHeading(headingMatch[2] ?? "");
      if (matchedSection) {
        if ((headingMatch[1] ?? "").length === 0) {
          currentSection = matchedSection;
          continue;
        }
        if (currentSection) {
          sections[currentSection].push(line.slice(1));
        }
        continue;
      }
    }

    if (currentSection) {
      sections[currentSection].push(line);
    }
  }

  return {
    goal: sections.goal.join("\n").trim(),
    jobDescription: sections.jobDescription.join("\n").trim(),
    successCriteria: sections.successCriteria.join("\n").trim(),
    whenToCall: sections.whenToCall.join("\n").trim(),
    whatNotToDo: sections.whatNotToDo.join("\n").trim(),
  };
}

/** Parse a global Engineer Markdown document into a normalized EngineerConfig object. */
export function parseEngineerMarkdown(text, fallbackSlug) {
  if (typeof text !== "string") {
    throw new Error("Engineer markdown content must be a string.");
  }

  const normalizedText = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalizedText.split("\n");

  if (!/^---[ \t]*$/.test(lines[0] ?? "")) {
    throw new Error("Invalid Engineer markdown: missing opening YAML frontmatter delimiter '---'.");
  }

  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i] ?? "")) {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    throw new Error("Invalid Engineer markdown: unterminated YAML frontmatter (missing closing '---').");
  }

  const yamlBlock = lines.slice(1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n");

  const frontmatter = parseFrontmatterBlock(yamlBlock);
  const sections = parseBodySections(body);

  let resolvedSlug = "";
  if (frontmatter.slug !== undefined && frontmatter.slug.trim() !== "") {
    const trimmedSlug = frontmatter.slug.trim();
    if (!ENGINEER_SLUG_REGEX.test(trimmedSlug)) {
      throw new Error(`Invalid engineer slug "${trimmedSlug}" in frontmatter.`);
    }
    resolvedSlug = trimmedSlug;
  } else if (fallbackSlug !== undefined && String(fallbackSlug).trim() !== "") {
    const trimmedFallback = String(fallbackSlug).trim();
    if (!ENGINEER_SLUG_REGEX.test(trimmedFallback)) {
      throw new Error(`Invalid fallback engineer slug "${trimmedFallback}".`);
    }
    resolvedSlug = trimmedFallback;
  } else if (frontmatter.name && frontmatter.name.trim() !== "") {
    resolvedSlug = slugify(frontmatter.name);
  }

  if (!resolvedSlug || !ENGINEER_SLUG_REGEX.test(resolvedSlug)) {
    throw new Error(`Missing or invalid engineer slug "${resolvedSlug}".`);
  }

  const resolvedName = (frontmatter.name ?? "").trim() || resolvedSlug;

  return {
    slug: resolvedSlug,
    name: resolvedName,
    guilds: normalizeGuilds(frontmatter.guilds ?? []),
    goal: sections.goal,
    jobDescription: sections.jobDescription,
    successCriteria: sections.successCriteria,
    whenToCall: sections.whenToCall,
    whatNotToDo: sections.whatNotToDo,
    modelConfigMode: frontmatter.modelConfigMode === "profile" ? "profile" : "custom",
    agentProfileId: frontmatter.agentProfileId ?? "",
    provider: frontmatter.provider ?? "",
    model: frontmatter.model ?? "",
    modeId: frontmatter.modeId ?? "",
    thinkingOptionId: frontmatter.thinkingOptionId ?? "",
    providerOptions: validateProviderOptions(frontmatter.providerOptions ?? {}),
    ...(frontmatter.globalMemoryEnabled !== undefined
      ? { globalMemoryEnabled: frontmatter.globalMemoryEnabled }
      : {}),
    ...(frontmatter.globalSkillsEnabled !== undefined
      ? { globalSkillsEnabled: frontmatter.globalSkillsEnabled }
      : {}),
  };
}

/** Serialize an EngineerConfig object into canonical YAML frontmatter + Markdown. */
export function serializeEngineerMarkdown(value) {
  if (!isPlainObject(value)) {
    throw new Error("Engineer config must be a plain object.");
  }

  const rawSlug = typeof value.slug === "string" ? value.slug.trim() : "";
  const slug = ENGINEER_SLUG_REGEX.test(rawSlug) ? rawSlug : slugify(rawSlug);
  if (!slug || !ENGINEER_SLUG_REGEX.test(slug)) {
    throw new Error(`Invalid engineer slug "${String(value.slug ?? "")}".`);
  }

  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name) {
    throw new Error("Engineer name cannot be empty.");
  }

  const mode = value.modelConfigMode ?? "custom";
  if (mode !== "profile" && mode !== "custom") {
    throw new Error(`Invalid modelConfigMode "${String(mode)}".`);
  }
  if (
    value.globalMemoryEnabled !== undefined &&
    typeof value.globalMemoryEnabled !== "boolean"
  ) {
    throw new Error('Invalid "globalMemoryEnabled" flag (expected a boolean).');
  }
  if (
    value.globalSkillsEnabled !== undefined &&
    typeof value.globalSkillsEnabled !== "boolean"
  ) {
    throw new Error('Invalid "globalSkillsEnabled" flag (expected a boolean).');
  }

  const guilds = normalizeGuilds(value.guilds ?? []);
  const providerOptions = validateProviderOptions(value.providerOptions ?? {});

  const lines = [
    "---",
    `slug: ${formatYamlScalar(slug)}`,
    `name: ${formatYamlScalar(name)}`,
  ];

  if (guilds.length === 0) {
    lines.push("guilds: []");
  } else {
    lines.push("guilds:");
    for (const guild of guilds) {
      lines.push(`  - ${formatYamlScalar(guild)}`);
    }
  }

  lines.push(`modelConfigMode: ${formatYamlScalar(mode)}`);
  lines.push(`agentProfileId: ${formatYamlScalar(value.agentProfileId ?? "")}`);
  lines.push(`provider: ${formatYamlScalar(value.provider ?? "")}`);
  lines.push(`model: ${formatYamlScalar(value.model ?? "")}`);
  lines.push(`modeId: ${formatYamlScalar(value.modeId ?? "")}`);
  lines.push(`thinkingOptionId: ${formatYamlScalar(value.thinkingOptionId ?? "")}`);

  const optionEntries = Object.entries(providerOptions).sort(([a], [b]) => compareCodeUnits(a, b));
  if (optionEntries.length === 0) {
    lines.push("providerOptions: {}");
  } else {
    lines.push("providerOptions:");
    for (const [key, optVal] of optionEntries) {
      lines.push(`  ${formatYamlKey(key)}: ${formatProviderOptionValue(optVal)}`);
    }
  }

  if (value.globalMemoryEnabled !== undefined) {
    lines.push(`globalMemoryEnabled: ${value.globalMemoryEnabled ? "true" : "false"}`);
  }
  if (value.globalSkillsEnabled !== undefined) {
    lines.push(`globalSkillsEnabled: ${value.globalSkillsEnabled ? "true" : "false"}`);
  }

  lines.push("---");

  const successCriteria = normalizeBodySection(value.successCriteria);
  const sectionBlocks = [
    ["Goal", normalizeBodySection(value.goal)],
    ["Job Description", normalizeBodySection(value.jobDescription)],
    ...(successCriteria.length > 0 ? [["Success Criteria", successCriteria]] : []),
    ["When to Call", normalizeBodySection(value.whenToCall)],
    ["What Not to Do", normalizeBodySection(value.whatNotToDo)],
  ];

  for (const [heading, content] of sectionBlocks) {
    lines.push("");
    lines.push(`## ${heading}`);
    if (content.length > 0) {
      lines.push("");
      lines.push(escapeSectionBody(content));
    }
  }

  return `${lines.join("\n")}\n`;
}

/** Validate and normalize a ProjectTeamConfig (sorted keys, at most one default). */
export function normalizeProjectTeamConfig(value) {
  if (!isPlainObject(value)) {
    throw new Error("Project team config must be a JSON object.");
  }
  if (value.version !== undefined && value.version !== 1) {
    throw new Error(
      `Unsupported project team config version ${JSON.stringify(value.version)} (expected 1).`,
    );
  }
  const rawEngineers = value.engineers === undefined ? {} : value.engineers;
  if (!isPlainObject(rawEngineers)) {
    throw new Error('Project team config "engineers" field must be an object.');
  }

  const normalizedEngineers = {};
  let sawDefault = false;

  for (const slug of Object.keys(rawEngineers).sort(compareCodeUnits)) {
    if (!ENGINEER_SLUG_REGEX.test(slug)) {
      throw new Error(`Invalid engineer slug "${slug}" in project team config.`);
    }
    const entry = rawEngineers[slug];
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid assignment entry for engineer "${slug}" (expected an object).`);
    }
    if (entry.instructions !== undefined && typeof entry.instructions !== "string") {
      throw new Error(`Invalid "instructions" for engineer "${slug}" (expected a string).`);
    }
    if (entry.default !== undefined && typeof entry.default !== "boolean") {
      throw new Error(`Invalid "default" flag for engineer "${slug}" (expected a boolean).`);
    }
    if (
      entry.projectMemoryEnabled !== undefined &&
      typeof entry.projectMemoryEnabled !== "boolean"
    ) {
      throw new Error(
        `Invalid "projectMemoryEnabled" flag for engineer "${slug}" (expected a boolean).`,
      );
    }
    if (entry.muteGlobalMemory !== undefined && typeof entry.muteGlobalMemory !== "boolean") {
      throw new Error(
        `Invalid "muteGlobalMemory" flag for engineer "${slug}" (expected a boolean).`,
      );
    }
    if (
      entry.projectSkillsEnabled !== undefined &&
      typeof entry.projectSkillsEnabled !== "boolean"
    ) {
      throw new Error(
        `Invalid "projectSkillsEnabled" flag for engineer "${slug}" (expected a boolean).`,
      );
    }
    const instructions = entry.instructions ?? "";
    const isDefault = entry.default === true && !sawDefault;
    if (isDefault) {
      sawDefault = true;
    }
    const normalizedEntry = isDefault ? { instructions, default: true } : { instructions };
    if (entry.projectMemoryEnabled !== undefined) {
      normalizedEntry.projectMemoryEnabled = entry.projectMemoryEnabled;
    }
    if (entry.muteGlobalMemory !== undefined) {
      normalizedEntry.muteGlobalMemory = entry.muteGlobalMemory;
    }
    if (entry.projectSkillsEnabled !== undefined) {
      normalizedEntry.projectSkillsEnabled = entry.projectSkillsEnabled;
    }
    normalizedEngineers[slug] = normalizedEntry;
  }

  return {
    version: 1,
    engineers: normalizedEngineers,
  };
}

/** Parse a `.paseo/engineers.json` text payload into a normalized ProjectTeamConfig. */
export function parseProjectTeam(text) {
  if (typeof text !== "string") {
    throw new Error("Project team config text must be a string.");
  }
  const cleaned = text.replace(/^\uFEFF/, "");
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `Invalid JSON in project team config: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return normalizeProjectTeamConfig(parsed);
}

/** Serialize a ProjectTeamConfig into deterministic formatted JSON. */
export function serializeProjectTeam(value) {
  const normalized = normalizeProjectTeamConfig(value);
  return `${JSON.stringify(normalized, null, 2)}\n`;
}
