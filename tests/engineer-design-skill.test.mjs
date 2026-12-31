import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  parseEngineerMarkdown,
  serializeEngineerMarkdown,
} from "../server/engineer-format.mjs";
import {
  ENGINEER_SLUG_REGEX,
  EngineerConfigSchema,
  RESERVED_SLASH_COMMANDS,
} from "../shared/types.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SKILL_NAME = "paseo-engineer-design";
const SKILL_DIR = path.join(REPO_ROOT, "skills", SKILL_NAME);
const SKILL_MD_PATH = path.join(SKILL_DIR, "SKILL.md");
const REF_DIR = path.join(SKILL_DIR, "references");
const SIBLING_SKILL_MD_PATH = path.join(REPO_ROOT, "skills", "paseo-engineers", "SKILL.md");
const README_PATH = path.join(REPO_ROOT, "README.md");

const StrictEngineerSchema = EngineerConfigSchema.strict();
const AUXILIARY_FILES = new Set([
  "README.md",
  "CHANGELOG.md",
  "INSTALLATION_GUIDE.md",
  "QUICK_REFERENCE.md",
]);

function normalizeLf(text) {
  return text.replace(/\r\n?/g, "\n");
}

function slugifyGithubHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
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
        if (matcher(h2[1])) startLine = i + 1;
      } else {
        return lines.slice(startLine, i).join("\n");
      }
    }
  }
  return startLine === -1 ? null : lines.slice(startLine).join("\n");
}

function extractFencedBlocks(markdown, langPattern) {
  const normalized = normalizeLf(markdown);
  const blocks = [];
  const regex = new RegExp(
    `^\`\`\`(?:${langPattern})[ \\t]*\\n([\\s\\S]*?)^\\\`\\\`\\\`[ \\t]*$`,
    "gm",
  );
  let match;
  while ((match = regex.exec(normalized)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

function listFilesRecursive(dir, base = dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, base));
    } else if (entry.isFile()) {
      results.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return results.sort();
}

describe("paseo-engineer-design skill structure and invariants", () => {
  test("folder layout, frontmatter, naming, and size limits comply with Agent Skills rules", () => {
    assert.equal(existsSync(SKILL_MD_PATH), true, "Missing skills/paseo-engineer-design/SKILL.md");

    const allFiles = listFilesRecursive(SKILL_DIR);
    for (const rel of allFiles) {
      assert.equal(
        AUXILIARY_FILES.has(path.basename(rel)),
        false,
        `Unexpected auxiliary file in skill folder: ${rel}`,
      );
    }

    const skillMd = normalizeLf(readFileSync(SKILL_MD_PATH, "utf8"));
    const lines = skillMd.split("\n");
    assert.ok(lines.length <= 500, `SKILL.md exceeds 500 lines (${lines.length})`);
    assert.ok(
      Buffer.byteLength(skillMd, "utf8") <= 20_000,
      `SKILL.md exceeds 20,000-byte token budget`,
    );

    const fmMatch = skillMd.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(fmMatch, "SKILL.md missing valid YAML frontmatter");
    const fm = fmMatch[1];

    const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim();
    const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim();
    const compatibility = fm.match(/^compatibility:\s*(.+)$/m)?.[1]?.trim();

    assert.equal(name, SKILL_NAME);
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(name.length <= 64);

    assert.ok(description, "Frontmatter description is required");
    assert.ok(description.startsWith("Use when "), "Description must open with 'Use when '");
    assert.ok(description.includes("Not for "), "Description must include a 'Not for ' clause");
    assert.ok(description.length <= 1024, `Description exceeds 1024 chars (${description.length})`);
    assert.doesNotMatch(description, /[<>]/, "Description must not contain angle brackets");
    assert.doesNotMatch(description, /:\s/, "Unquoted single-line description must not contain ': '");

    assert.ok(compatibility && compatibility.length <= 500, "Compatibility field must fit within 500 chars");

    // No "When to use" section in the body (must live in frontmatter description)
    const body = skillMd.slice(fmMatch[0].length);
    assert.doesNotMatch(body, /^##\s+when to use\b/im, "Body must not have a 'When to use' section");
  });

  test("progressive disclosure, one-level references, TOC anchors, and portable paths hold", () => {
    const skillMd = normalizeLf(readFileSync(SKILL_MD_PATH, "utf8"));
    const refFiles = readdirSync(REF_DIR)
      .filter((f) => f.endsWith(".md"))
      .sort();
    assert.ok(refFiles.length >= 3, "Expected reference files in references/");

    for (const refFile of refFiles) {
      const relPath = `references/${refFile}`;
      assert.ok(
        skillMd.includes(relPath),
        `SKILL.md must reference supporting file "${relPath}"`,
      );

      const content = normalizeLf(readFileSync(path.join(REF_DIR, refFile), "utf8"));
      // One level deep: reference files must not link to other files in references/
      assert.doesNotMatch(
        content,
        /references\/[a-z0-9._-]+\.md/i,
        `${relPath} must not chain to another reference file`,
      );

      // TOC anchor parity for every reference file that includes a Contents section (required > 100 lines)
      const toc = extractMarkdownSection(content, /^Contents$/i);
      const lineCount = content.split("\n").length;
      if (lineCount > 100) {
        assert.ok(toc, `${relPath} (${lineCount} lines) must start with a '## Contents' TOC`);
      }
      if (toc) {
        const headings = new Set();
        let inFence = false;
        for (const line of content.split("\n")) {
          if (/^```/.test(line)) {
            inFence = !inFence;
            continue;
          }
          if (inFence) continue;
          const m = line.match(/^#{2,6}\s+(.+?)\s*$/);
          if (m) headings.add(slugifyGithubHeading(m[1]));
        }
        const anchors = [...toc.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
        assert.ok(anchors.length > 0, `Expected TOC links in ${relPath}`);
        for (const anchor of anchors) {
          assert.ok(headings.has(anchor), `Broken TOC anchor "#${anchor}" in ${relPath}`);
        }
      }
    }

    // Every references/... path mentioned in SKILL.md must exist
    for (const match of skillMd.matchAll(/references\/[a-z0-9._-]+\.md/gi)) {
      const target = path.join(SKILL_DIR, match[0]);
      assert.equal(existsSync(target), true, `SKILL.md references missing file "${match[0]}"`);
    }

    // No backslash paths, no personal/project leakage, no runtime-specific subagent tool names
    const allFiles = listFilesRecursive(SKILL_DIR);
    for (const rel of allFiles) {
      const content = normalizeLf(readFileSync(path.join(SKILL_DIR, rel), "utf8"));
      assert.doesNotMatch(content, /references\\|scripts\\|assets\\/, `${rel} must use forward slashes`);
      assert.doesNotMatch(
        content,
        /\b(?:Steffi|Stefanie|EVERYWOW|PressWOW|tilbora|Gutendocs)\b/i,
        `${rel} must not contain personal or project-specific names`,
      );
      assert.doesNotMatch(
        content,
        /(?:\/home\/|\/Users\/|~\/\.gemini)/,
        `${rel} must not hardcode machine-specific paths`,
      );
      assert.doesNotMatch(
        content,
        /\b(?:invoke_subagent|define_subagent|send_message|run_workflow)\b/,
        `${rel} must describe subagents generically, not via runtime-specific tool names`,
      );
    }
  });

  test("documented Paseo constraints, canonical example, sibling trigger separation, and README link stay in parity", () => {
    const skillMd = normalizeLf(readFileSync(SKILL_MD_PATH, "utf8"));
    const calMd = normalizeLf(
      readFileSync(path.join(REF_DIR, "challenge-calibration.md"), "utf8"),
    );

    // Core Paseo technical invariants match runtime
    assert.ok(
      skillMd.includes(`\`${ENGINEER_SLUG_REGEX.toString()}\``),
      `SKILL.md must document exact ENGINEER_SLUG_REGEX (${ENGINEER_SLUG_REGEX})`,
    );
    assert.ok(skillMd.includes("72 characters"), "SKILL.md must document the 72-character slash command truncation limit");
    assert.ok(skillMd.includes("180 characters"), "SKILL.md must document the 180-character roster truncation limit");
    assert.ok(skillMd.includes("## "), "SKILL.md must document the '##' heading parser gotcha");
    assert.ok(
      /independent subagent|fresh-context/i.test(skillMd),
      "SKILL.md must require an independent fresh-context subagent challenge review",
    );

    // Verify the parser actually drops content after an unrecognized `##` heading (codifying the gotcha)
    const brokenMd = [
      "---",
      "slug: test-role",
      "name: Test Role",
      "---",
      "",
      "## Goal",
      "",
      "Verify heading parsing.",
      "",
      "## Job Description",
      "",
      "Kept line.",
      "",
      "## Subheading That Breaks Parsing",
      "",
      "Dropped line.",
    ].join("\n");
    const parsedBroken = parseEngineerMarkdown(brokenMd, "test-role");
    assert.equal(parsedBroken.jobDescription, "Kept line.");

    // Canonical Engineer example in challenge-calibration.md matches Step 4 format, parses cleanly
    // through parseEngineerMarkdown when given YAML frontmatter, fits slash/roster limits, and
    // avoids reserved slash commands.
    const mdBlocks = extractFencedBlocks(calMd, "markdown");
    assert.equal(mdBlocks.length, 1, "Expected 1 canonical markdown Engineer example in challenge-calibration.md");
    const exampleBlock = mdBlocks[0];
    const exName = exampleBlock.match(/^- \*\*Name\*\*:\s*(.+)$/m)?.[1]?.trim();
    const exSlug = exampleBlock.match(/^- \*\*Slug\*\*:\s*(.+)$/m)?.[1]?.trim();
    const exGuilds = (exampleBlock.match(/^- \*\*Guilds\*\*:\s*(.+)$/m)?.[1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.ok(exName && exSlug, "Canonical example must declare Name and Slug");
    const bodyStart = exampleBlock.indexOf("\n## Goal\n");
    assert.ok(bodyStart !== -1, "Canonical example must include '## Goal' matching Step 4");
    const exampleSections = exampleBlock.slice(bodyStart + 1);
    const wrappedMd = [
      "---",
      `slug: ${exSlug}`,
      `name: ${exName}`,
      "guilds:",
      ...exGuilds.map((g) => `  - ${g}`),
      "---",
      "",
      exampleSections,
    ].join("\n");
    const parsedExample = parseEngineerMarkdown(wrappedMd);
    StrictEngineerSchema.parse(parsedExample);
    assert.ok(parsedExample.goal && parsedExample.jobDescription && parsedExample.successCriteria && parsedExample.whenToCall && parsedExample.whatNotToDo);
    assert.equal(
      RESERVED_SLASH_COMMANDS.has(parsedExample.slug),
      false,
      "Canonical example slug must not collide with a reserved slash command",
    );
    assert.ok(
      `${parsedExample.name} - ${parsedExample.goal}`.length <= 72,
      `Canonical example '${parsedExample.name} - ${parsedExample.goal}' exceeds 72 chars`,
    );
    assert.ok(
      parsedExample.whenToCall.length <= 180,
      `Canonical example When to Call exceeds 180 chars (${parsedExample.whenToCall.length})`,
    );
    // Verify canonical example preserves all sections and contains zero hedging / escape hatches
    assert.equal(
      serializeEngineerMarkdown(parsedExample).includes("Benchmark runtime before and after"),
      true,
    );
    assert.doesNotMatch(
      exampleBlock,
      /\b(?:up to|until .*proves otherwise|confirm(?:ed)? clean|leave it untouched|where appropriate|strive for|allowed to|feels|non-trivial|speculative)\b/i,
      "Canonical Engineer example must not contain hedging, strawmen, weak permissions, or escape hatches",
    );
    assert.doesNotMatch(
      calMd,
      /Reject requirements that force extra code/i,
      "challenge-calibration.md must not contain over-specified requirement-rejection boilerplate",
    );
    assert.match(
      calMd,
      /Leave things unsaid/i,
      "challenge-calibration.md must teach the virtue of restraint and leaving things unsaid",
    );

    // Core skill principles and reserved slash-command parity codified as invariants
    const teamMd = normalizeLf(readFileSync(path.join(REF_DIR, "team-design.md"), "utf8"));
    assert.ok(
      /Product Owner/.test(teamMd) &&
        /Test Architect/.test(teamMd) &&
        /Code Optimizer/.test(teamMd) &&
        /Developer/.test(teamMd),
      "team-design.md must establish the 4-role adversarial core",
    );
    assert.match(
      calMd,
      /do NOT need to understand/i,
      "challenge-calibration.md ruthless subagent prompt must forbid context/sympathy",
    );
    assert.match(
      calMd,
      /Do NOT inspect workspace files/i,
      "challenge-calibration.md blind reviewer must forbid workspace inspection",
    );
    assert.match(
      teamMd,
      /Do NOT inspect workspace files/i,
      "team-design.md blind roster reviewer must forbid workspace inspection",
    );
    for (const [label, text] of [
      ["SKILL.md", skillMd],
      ["references/challenge-calibration.md", calMd],
      ["references/team-design.md", teamMd],
    ]) {
      for (const reserved of RESERVED_SLASH_COMMANDS) {
        assert.ok(
          text.includes(`\`${reserved}\``),
          `${label} reserved slash command list is missing "${reserved}"`,
        );
      }
    }

    // Sibling skill trigger separation and README documentation
    const siblingSkillMd = normalizeLf(readFileSync(SIBLING_SKILL_MD_PATH, "utf8"));
    const siblingDesc = siblingSkillMd.match(/^description:\s*(.+)$/m)?.[1] ?? "";
    assert.ok(
      siblingDesc.includes(SKILL_NAME),
      `skills/paseo-engineers/SKILL.md description should reference ${SKILL_NAME} in its Not for clause`,
    );

    const readme = normalizeLf(readFileSync(README_PATH, "utf8"));
    assert.ok(
      readme.includes(`skills/${SKILL_NAME}/`),
      `README.md must link to skills/${SKILL_NAME}/`,
    );
  });
});
