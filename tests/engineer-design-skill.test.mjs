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
  test("folder layout, frontmatter, naming, and thin-router SKILL.md limits comply with Agent Skills rules", () => {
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
    assert.ok(lines.length <= 150, `Thin-router SKILL.md should stay concise (${lines.length} lines)`);
    assert.ok(
      Buffer.byteLength(skillMd, "utf8") <= 12_000,
      `Thin-router SKILL.md exceeds compact byte budget`,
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
    assert.match(compatibility, /Requires.*subagent/i, "Compatibility must require subagent support");

    const body = skillMd.slice(fmMatch[0].length);
    assert.doesNotMatch(body, /^##\s+when to use\b/im, "Body must not have a 'When to use' section");
  });

  test("progressive disclosure, one-level references, TOC anchors, and portable paths hold", () => {
    const skillMd = normalizeLf(readFileSync(SKILL_MD_PATH, "utf8"));
    const refFiles = readdirSync(REF_DIR)
      .filter((f) => f.endsWith(".md"))
      .sort();
    assert.deepEqual(refFiles, [
      "audit-and-rewrite.md",
      "blind-review.md",
      "role-authoring.md",
      "team-design.md",
    ]);

    for (const refFile of refFiles) {
      const relPath = `references/${refFile}`;
      assert.ok(
        skillMd.includes(relPath),
        `SKILL.md must reference supporting file "${relPath}"`,
      );

      const content = normalizeLf(readFileSync(path.join(REF_DIR, refFile), "utf8"));
      assert.doesNotMatch(
        content,
        /references\/[a-z0-9._-]+\.md/i,
        `${relPath} must not chain to another reference file`,
      );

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

    for (const match of skillMd.matchAll(/references\/[a-z0-9._-]+\.md/gi)) {
      const target = path.join(SKILL_DIR, match[0]);
      assert.equal(existsSync(target), true, `SKILL.md references missing file "${match[0]}"`);
    }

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
      assert.doesNotMatch(
        content,
        /\b300\s+words?\b/i,
        `${rel} must not enforce a fabricated 300-word limit`,
      );
      assert.doesNotMatch(
        content,
        /paseo-engineers project (?:list|assign|set-instructions|unassign)/i,
        `${rel} must stay strictly at the global Engineer level`,
      );
      assert.doesNotMatch(
        content,
        /UNVERIFIED BY BLIND REVIEWER|cold-read self-audit/i,
        `${rel} must require subagents with no self-review fallback`,
      );
      assert.doesNotMatch(
        content,
        /\bDocument Architect\b/,
        `${rel} must use "Documentation Architect", not "Document Architect"`,
      );
    }
  });

  test("Paseo constraints, divergent/convergent model, canonical example, reserved commands, and sibling parity hold", () => {
    const skillMd = normalizeLf(readFileSync(SKILL_MD_PATH, "utf8"));
    const authoringMd = normalizeLf(readFileSync(path.join(REF_DIR, "role-authoring.md"), "utf8"));
    const teamMd = normalizeLf(readFileSync(path.join(REF_DIR, "team-design.md"), "utf8"));
    const auditMd = normalizeLf(readFileSync(path.join(REF_DIR, "audit-and-rewrite.md"), "utf8"));
    const blindMd = normalizeLf(readFileSync(path.join(REF_DIR, "blind-review.md"), "utf8"));

    // Core Paseo technical invariants
    assert.ok(
      authoringMd.includes(`\`${ENGINEER_SLUG_REGEX.toString()}\``),
      `role-authoring.md must document exact ENGINEER_SLUG_REGEX (${ENGINEER_SLUG_REGEX})`,
    );
    assert.ok(skillMd.includes("72 characters"), "SKILL.md must document 72-char slash command limit");
    assert.ok(skillMd.includes("180 characters"), "SKILL.md must document 180-char roster limit");
    assert.doesNotMatch(
      skillMd,
      /corrupts parsing/i,
      "SKILL.md must not document the fixed '##' heading parser bug",
    );
    assert.doesNotMatch(
      blindMd,
      /any un-fenced `##` appears inside a field body/i,
      "blind-review.md must not fail drafts for using '##' inside field bodies",
    );

    // Verify parser preserves unrecognized `##` headings and lines beneath them intact
    const h2SubheadingMd = [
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
      "## Subheading Inside Field",
      "",
      "Preserved line.",
    ].join("\n");
    const parsedWithH2 = parseEngineerMarkdown(h2SubheadingMd, "test-role");
    assert.equal(
      parsedWithH2.jobDescription,
      "Kept line.\n\n## Subheading Inside Field\n\nPreserved line.",
    );

    // Canonical Engineer example in role-authoring.md parses strictly and has zero hedging
    const mdBlocks = extractFencedBlocks(authoringMd, "markdown");
    assert.equal(mdBlocks.length, 2, "Expected 1 template block + 1 canonical example block in role-authoring.md");
    const exampleBlock = mdBlocks[1];
    const exName = exampleBlock.match(/^- \*\*Name\*\*:\s*(.+)$/m)?.[1]?.trim();
    const exSlug = exampleBlock.match(/^- \*\*Slug\*\*:\s*(.+)$/m)?.[1]?.trim();
    const exGuilds = (exampleBlock.match(/^- \*\*Guilds\*\*:\s*(.+)$/m)?.[1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.ok(exName && exSlug, "Canonical example must declare Name and Slug");
    const bodyStart = exampleBlock.indexOf("\n## Goal\n");
    assert.ok(bodyStart !== -1, "Canonical example must include '## Goal'");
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
    assert.ok(
      parsedExample.goal &&
        parsedExample.jobDescription &&
        parsedExample.successCriteria &&
        parsedExample.whenToCall &&
        parsedExample.whatNotToDo,
    );
    assert.equal(RESERVED_SLASH_COMMANDS.has(parsedExample.slug), false);
    assert.ok(parsedExample.goal.length <= 180);
    assert.ok(parsedExample.whenToCall.length <= 180);
    assert.equal(serializeEngineerMarkdown(parsedExample).includes("Benchmark runtime before and after"), true);
    assert.doesNotMatch(
      exampleBlock,
      /\b(?:up to|until .*proves otherwise|confirm(?:ed)? clean|leave it untouched|where appropriate|strive for|allowed to|feels|non-trivial|speculative)\b/i,
      "Canonical Engineer example must not contain hedging or escape hatches",
    );

    // Architectural & domain invariants from real test drives
    assert.match(authoringMd, /Divergent/i);
    assert.match(authoringMd, /Convergent/i);
    assert.match(authoringMd, /1,500 words/i);
    assert.match(authoringMd, /Leave things unsaid/i);
    assert.match(authoringMd, /research.*modern best practices/i);
    assert.doesNotMatch(
      authoringMd,
      /Cut your first working design in half/i,
      "Divergent Developers must not be told to slash their own code in half",
    );
    assert.match(teamMd, /exclusively on the global/i);
    assert.match(teamMd, /open loops/i);
    assert.match(teamMd, /dedicated authoring subagent/i);
    assert.match(authoringMd, /AGENTS\.md/);
    assert.match(authoringMd, /role-specific project instructions/i);
    assert.match(authoringMd, /Documentation Architect/);
    assert.match(teamMd, /Documentation Architect/);
    assert.match(teamMd, /Who knows to call whom/i);
    assert.match(auditMd, /Preserve the existing slug/i);
    assert.match(blindMd, /1,500 words/i);
    assert.match(blindMd, /Non-blocking notes/i);
    assert.match(blindMd, /blow the user away/i);
    assert.match(blindMd, /positively as well as negatively/i);
    assert.doesNotMatch(
      blindMd,
      />\s*72\s*chars/i,
      "blind-review.md must allow Goal up to 180 chars instead of failing at 72 chars",
    );
    assert.match(skillMd, /\bBeta\b/);
    assert.match(skillMd, /human review and editing/i);
    assert.match(blindMd, /still apply the valid pass-3 findings/i);
    assert.doesNotMatch(blindMd, /present the reviewer's verbatim, unedited critique/i);
    assert.match(blindMd, /do NOT need to understand/i);
    assert.match(blindMd, /Do NOT inspect workspace files/i);
    assert.match(blindMd, /Subagents are mandatory/i);

    // Reserved slash-command parity across role-authoring.md and blind-review.md
    for (const [label, text] of [
      ["references/role-authoring.md", authoringMd],
      ["references/blind-review.md", blindMd],
    ]) {
      for (const reserved of RESERVED_SLASH_COMMANDS) {
        assert.ok(
          text.includes(`\`${reserved}\``),
          `${label} reserved slash command list is missing "${reserved}"`,
        );
      }
    }

    // Sibling skill trigger separation and README link
    const siblingSkillMd = normalizeLf(readFileSync(SIBLING_SKILL_MD_PATH, "utf8"));
    const siblingDesc = siblingSkillMd.match(/^description:\s*(.+)$/m)?.[1] ?? "";
    assert.ok(siblingDesc.includes(SKILL_NAME));

    const readme = normalizeLf(readFileSync(README_PATH, "utf8"));
    assert.ok(readme.includes(`skills/${SKILL_NAME}/`));
  });
});
