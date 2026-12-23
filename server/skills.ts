import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext, PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  isGlobalSkillsEnabled,
  isProjectSkillsEnabled,
  slugify,
  type EngineerConfig,
  type KnowledgeTarget,
  type ProjectEngineerAssignment,
} from "../shared/types";
import {
  commitKnowledgeBatchLocked,
  ensureJournalRecovered,
  withTargetLock,
  type StoredJournalChange,
} from "./journal";
import {
  MAX_SKILL_FILE_BYTES,
  SKILL_ROOT_FILENAME,
  assertSafeWalk,
  buildBoundKnowledgeTarget,
  compareCodeUnits,
  computeSkillRootRevision,
  getGlobalKnowledgeRoot,
  getKnowledgeFilePath,
  getKnowledgeFileSegments,
  getPluginDataDir,
  isDreamAgent,
  isEexist,
  knowledgeError,
  listSkillIdsInScope,
  parseSkillFrontmatter,
  readKnowledgeFileWithRevision,
  readSafeTextFile,
  readSharedSkillsState,
  readSkillTreeFiles,
  sha256Text,
  validateSkillId,
  validateSkillRelativePath,
  writeSharedSkillsState,
  type ResolvedKnowledgeTarget,
} from "./knowledge";
import { resolveBoundWorkspace } from "./project-binding";
import { getEngineer, readProjectTeam } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];

export const BUILTIN_SKILL_CREATOR_ID = "skill-creator";

export const BUILTIN_SKILL_CREATOR_CONTENT = `---
name: skill-creator
description: Use when creating, updating, or refining an Engineer skill (including via /learn) to capture a repeatable workflow, troubleshooting procedure, or domain checklist with engineers_skill_manage. Not for project facts, session notes, or architectural decision logs (put those in memory.md or decisions.md).
---

# Skill creator

Capture repeatable, non-trivial procedures as durable Engineer skills using \`engineers_skill_manage\`. Keep one-off facts, project notes, and decision rationale in \`memory.md\` or \`decisions.md\` instead.

## Before you start

1. Pick the target scope:
   - \`project\` (default): repository-specific workflows, build/test/deploy recipes, and codebase conventions.
   - \`global\`: cross-project habits for this Engineer.
   - \`shared\`: team-wide procedures reusable by every Engineer. New \`shared\` skills start pending (\`enabled: false\`) until a user enables them in the Team Global Skills UI.
2. Call \`engineers_skill_manage\` with \`{ action: "list", scope }\` before writing. Check whether an existing skill already covers the job and whether a higher-precedence scope (\`project > global > shared\`) would shadow the new skill.

## Steps

1. Decide whether to update or create. If an existing skill already covers the same job, call \`read\` to inspect it and get its current \`revision\`, then refine it with \`patch\` (or \`edit\` for a full rewrite). Create a new skill only when no existing skill fits.
2. Distill the repeatable method. Drop one-off names, dates, ticket IDs, and general knowledge any agent already has. Keep exact commands, ordering, edge cases, gotchas, and verification checks.
3. Pick a clear skill ID. Use 1-80 lowercase characters matching \`^[a-z0-9][a-z0-9_-]{0,79}$\` (never \`_shared\`). Prefer a short hyphenated job name (for example \`run-db-migrations\`) and set frontmatter \`name\` to match the skill ID.
4. Write \`SKILL.md\` with trigger conditions in frontmatter. Put "Use when ..." triggers and "Not for ..." boundaries in the single-line YAML frontmatter \`description\`, because Engineers only see \`name\` and \`description\` before opening \`SKILL.md\`. Quote \`description\` if it contains \`:\` followed by a space or special YAML characters. Keep the body imperative and concise: Purpose, Before you start (if needed), numbered Steps, Rules or Gotchas, Done when, and pointers to any supporting files.
5. Add supporting files only for long or situational detail. After \`create\` writes \`SKILL.md\`, use \`write_file\` to add reference docs (\`references/...\`), scripts (\`scripts/...\`), or templates (\`assets/...\`). Keep references one level deep from \`SKILL.md\`, and state in \`SKILL.md\` exactly when to open each file.
6. Verify and report. Re-read the skill if you made several edits to confirm clean formatting and accurate paths. If you created a new \`shared\` skill, tell the user it is pending activation in the Team Global Skills UI.

## Rules

- If the requested scope is disabled (\`DISABLED\`), stop and inform the user. Never spill over into \`global\` or \`shared\` when \`project\` skills are disabled.
- Never put API keys, tokens, passwords, or personal data in any skill file.
- Never put trigger conditions only in a "When to use" body section; the body is read only after the skill has triggered.
- Do not try to activate a \`shared\` skill with a tool call; agents cannot enable \`shared\` skills.

## Tool reference and gotchas

- Actions on \`engineers_skill_manage\`:
  - \`list\`: list skills, status, revision, and files in a scope.
  - \`read\`: read \`SKILL.md\` (default) or a supporting \`path\`, returning \`revision\`.
  - \`create\`: create a new skill's \`SKILL.md\` (fails with \`CONFLICT\` if the skill exists; \`expectedRevision\` must be omitted or \`null\`).
  - \`patch\`: apply one unique literal replacement (\`oldText\` -> \`newText\`) in \`SKILL.md\` or a supporting \`path\`.
  - \`edit\`: replace the full \`SKILL.md\` (pass \`expectedRevision\` to avoid overwriting concurrent changes).
  - \`write_file\` / \`remove_file\`: add, update, or remove supporting files only (never \`SKILL.md\`). Create \`SKILL.md\` first.
  - \`delete\`: remove the entire skill directory.
- Path and size limits: use forward-slash relative paths only (no \`..\`, no leading or trailing \`/\`, max depth 8). Each file is limited to 512 KB.
- Revision behavior: \`SKILL.md\` uses a root revision across the entire skill tree (plus \`enabled\` state for \`shared\`), so adding or editing a supporting file changes \`SKILL.md\`'s revision. Supporting files use per-file revisions, and \`write_file\` refuses to overwrite an existing file unless you pass \`expectedRevision\` (or use \`patch\`).
- Error recovery: on \`CONFLICT\` (stale \`expectedRevision\` or \`oldText\` matched 0 or multiple places), call \`read\` for the latest text and \`revision\`, then retry with unique surrounding context.

## Done when

- The skill is saved in the requested scope with valid YAML frontmatter (\`name\` and trigger-ready \`description\`), concrete steps, and verification criteria.
- Any new \`shared\` skill is clearly flagged to the user as pending activation in the Team Global Skills UI.
`;

// Cache seeding completion per (dataDir, globalRoot) pair so repeated reads stay fast.
const seededKeySet = new Set<string>();

/**
 * Seed the built-in editable `skill-creator` skill into `_shared` ONCE via exclusive
 * file creation + durable seeded marker. Never overwrites, re-enables, or re-seeds
 * after edits, disable, or deletion.
 */
export async function ensureBuiltinSkillsSeeded(): Promise<void> {
  const cacheKey = `${getPluginDataDir()}::${getGlobalKnowledgeRoot()}`;
  if (seededKeySet.has(cacheKey)) {
    return;
  }

  await withTargetLock("shared", async () => {
    if (seededKeySet.has(cacheKey)) {
      return;
    }

    const state = await readSharedSkillsState();
    if (state.seededBuiltins[BUILTIN_SKILL_CREATOR_ID] === true) {
      seededKeySet.add(cacheKey);
      return;
    }

    const sharedRoot = getGlobalKnowledgeRoot();
    const target: KnowledgeTarget = { scope: "shared" };
    const segments = getKnowledgeFileSegments(target, {
      kind: "skill",
      id: BUILTIN_SKILL_CREATOR_ID,
      path: SKILL_ROOT_FILENAME,
    });

    const { fullPath } = await assertSafeWalk(sharedRoot, segments, "write", "file");

    let createdByUs = false;
    try {
      await fs.writeFile(fullPath, BUILTIN_SKILL_CREATOR_CONTENT, {
        encoding: "utf8",
        flag: "wx",
      });
      createdByUs = true;
    } catch (error) {
      if (!isEexist(error)) {
        throw error;
      }
    }

    state.seededBuiltins[BUILTIN_SKILL_CREATOR_ID] = true;
    if (createdByUs) {
      state.enabled[BUILTIN_SKILL_CREATOR_ID] = true;
    }
    await writeSharedSkillsState(state);
    seededKeySet.add(cacheKey);
  });
}

export interface ResolvedActiveSkill {
  id: string;
  name: string;
  description: string;
  scope: "project" | "global" | "shared";
  skillMdPath: string;
  rootRevision: string;
  enabled: boolean;
}

/**
 * Resolve active skills for an Engineer with precedence `project > global > shared`.
 * Excludes disabled `_shared` skills and disabled scopes.
 */
export async function resolveActiveSkillsForEngineer(input: {
  engineer: EngineerConfig;
  assignment: ProjectEngineerAssignment | null;
  projectPath: string | null;
}): Promise<ResolvedActiveSkill[]> {
  await ensureBuiltinSkillsSeeded();

  const winning = new Map<string, ResolvedActiveSkill>();
  const globalRoot = getGlobalKnowledgeRoot();

  // 1. Team Global (_shared) skills that are explicitly enabled.
  const sharedState = await readSharedSkillsState();
  const sharedTarget: KnowledgeTarget = { scope: "shared" };
  let sharedIds: string[] = [];
  try {
    sharedIds = await listSkillIdsInScope(globalRoot, sharedTarget);
  } catch (error) {
    console.error("[paseo-engineers] Failed to list shared skills:", error);
  }

  for (const id of sharedIds) {
    if (sharedState.enabled[id] !== true) continue;
    try {
      const tree = await readSkillTreeFiles(globalRoot, sharedTarget, id);
      const skillMd = tree.get(SKILL_ROOT_FILENAME);
      if (skillMd === undefined) continue;
      const rootRevision = computeSkillRootRevision(tree, true);
      if (!rootRevision) continue;
      const fm = parseSkillFrontmatter(skillMd);
      winning.set(id, {
        id,
        name: fm.name || id,
        description: fm.description || "",
        scope: "shared",
        skillMdPath: getKnowledgeFilePath(globalRoot, sharedTarget, {
          kind: "skill",
          id,
          path: SKILL_ROOT_FILENAME,
        }),
        rootRevision,
        enabled: true,
      });
    } catch (error) {
      console.error(`[paseo-engineers] Skipping unreadable shared skill "${id}":`, error);
    }
  }

  // 2. Engineer Global skills (overrides shared).
  if (isGlobalSkillsEnabled(input.engineer)) {
    const globalTarget: KnowledgeTarget = {
      scope: "global",
      engineerSlug: input.engineer.slug,
    };
    let globalIds: string[] = [];
    try {
      globalIds = await listSkillIdsInScope(globalRoot, globalTarget);
    } catch (error) {
      console.error(
        `[paseo-engineers] Failed to list global skills for "${input.engineer.slug}":`,
        error,
      );
    }
    for (const id of globalIds) {
      try {
        const tree = await readSkillTreeFiles(globalRoot, globalTarget, id);
        const skillMd = tree.get(SKILL_ROOT_FILENAME);
        if (skillMd === undefined) continue;
        const rootRevision = computeSkillRootRevision(tree, undefined);
        if (!rootRevision) continue;
        const fm = parseSkillFrontmatter(skillMd);
        winning.set(id, {
          id,
          name: fm.name || id,
          description: fm.description || "",
          scope: "global",
          skillMdPath: getKnowledgeFilePath(globalRoot, globalTarget, {
            kind: "skill",
            id,
            path: SKILL_ROOT_FILENAME,
          }),
          rootRevision,
          enabled: true,
        });
      } catch (error) {
        console.error(
          `[paseo-engineers] Skipping unreadable global skill "${id}" for "${input.engineer.slug}":`,
          error,
        );
      }
    }
  }

  // 3. Project skills (overrides global & shared).
  if (input.projectPath && input.assignment && isProjectSkillsEnabled(input.assignment)) {
    const canonicalProject = path.resolve(input.projectPath);
    const projectTarget: KnowledgeTarget = {
      scope: "project",
      projectPath: canonicalProject,
      engineerSlug: input.engineer.slug,
    };
    let projectIds: string[] = [];
    try {
      projectIds = await listSkillIdsInScope(canonicalProject, projectTarget);
    } catch (error) {
      console.error(
        `[paseo-engineers] Failed to list project skills for "${input.engineer.slug}":`,
        error,
      );
    }
    for (const id of projectIds) {
      try {
        const tree = await readSkillTreeFiles(canonicalProject, projectTarget, id);
        const skillMd = tree.get(SKILL_ROOT_FILENAME);
        if (skillMd === undefined) continue;
        const rootRevision = computeSkillRootRevision(tree, undefined);
        if (!rootRevision) continue;
        const fm = parseSkillFrontmatter(skillMd);
        winning.set(id, {
          id,
          name: fm.name || id,
          description: fm.description || "",
          scope: "project",
          skillMdPath: getKnowledgeFilePath(canonicalProject, projectTarget, {
            kind: "skill",
            id,
            path: SKILL_ROOT_FILENAME,
          }),
          rootRevision,
          enabled: true,
        });
      } catch (error) {
        console.error(
          `[paseo-engineers] Skipping unreadable project skill "${id}" for "${input.engineer.slug}":`,
          error,
        );
      }
    }
  }

  return Array.from(winning.values()).sort((a, b) => compareCodeUnits(a.id, b.id));
}

// ============================================================================
// engineers_skill_manage tool implementation
// ============================================================================

export interface SkillManageInput {
  action:
    | "list"
    | "read"
    | "create"
    | "patch"
    | "edit"
    | "delete"
    | "write_file"
    | "remove_file";
  scope?: "project" | "global" | "shared";
  id?: string;
  path?: string;
  text?: string;
  oldText?: string;
  newText?: string;
  expectedRevision?: string | null;
}

function extractEngineerSlugFromMetadataOrLabels(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): string | null {
  const fromLabel = agent.labels?.[ENGINEER_LABEL_KEY]?.trim();
  if (fromLabel) {
    return slugify(fromLabel) || null;
  }
  const rawMeta = agent.metadata?.[ENGINEER_METADATA_KEY];
  if (rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)) {
    const parsed = EngineerAgentMetadataSchema.safeParse(rawMeta);
    if (parsed.success) {
      return slugify(parsed.data.engineerSlug) || null;
    }
  }
  return null;
}

async function resolveAssignedCallerForSkills(
  paseo: PaseoApi,
  agent: {
    id: string;
    workspaceId: string | null;
    background: boolean;
    metadata: Readonly<Record<string, unknown>>;
  },
): Promise<{
  engineer: EngineerConfig;
  assignment: ProjectEngineerAssignment;
  projectPath: string;
  projectRootPath: string;
  projectName: string | null;
}> {
  if (agent.background || isDreamAgent(agent)) {
    throw knowledgeError("DISABLED", "Background and dream agents cannot manage Engineer skills.");
  }

  let slug = extractEngineerSlugFromMetadataOrLabels({ metadata: agent.metadata });
  let workspaceId = agent.workspaceId;

  if (!slug || !workspaceId) {
    const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
    if (refreshed?.agent) {
      if (refreshed.agent.background || isDreamAgent(refreshed.agent)) {
        throw knowledgeError("DISABLED", "Background and dream agents cannot manage Engineer skills.");
      }
      slug =
        slug ??
        extractEngineerSlugFromMetadataOrLabels({
          labels: refreshed.agent.labels,
          metadata: refreshed.agent.metadata,
        });
      workspaceId = workspaceId ?? refreshed.agent.workspaceId ?? null;
    }
  }

  if (!slug) {
    throw knowledgeError(
      "UNASSIGNED",
      "Current session is not running as an Engineer assigned to this project.",
    );
  }

  if (!workspaceId) {
    throw knowledgeError(
      "UNASSIGNED",
      "Current session is not attached to a registered Paseo workspace.",
    );
  }

  let bound: Awaited<ReturnType<typeof resolveBoundWorkspace>>;
  try {
    bound = await resolveBoundWorkspace(paseo, workspaceId);
  } catch (error) {
    throw knowledgeError(
      "UNASSIGNED",
      error instanceof Error ? error.message : String(error),
    );
  }

  const [engineer, teamRead] = await Promise.all([
    getEngineer(slug).catch(() => null),
    readProjectTeam(bound.projectPath, bound.projectRootPath),
  ]);

  if (teamRead.parseError) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Project team configuration is malformed: ${teamRead.parseError}`,
    );
  }

  const assignment = teamRead.config.engineers[slug];
  if (!engineer || !assignment) {
    throw knowledgeError(
      "UNASSIGNED",
      `Engineer "@${slug}" is not assigned to project "${bound.projectName ?? bound.projectPath}".`,
    );
  }

  return {
    engineer,
    assignment,
    projectPath: bound.projectPath,
    projectRootPath: bound.projectRootPath,
    projectName: bound.projectName,
  };
}

function resolveSkillScopeTargetForCaller(
  caller: Awaited<ReturnType<typeof resolveAssignedCallerForSkills>>,
  scope: "project" | "global" | "shared",
): ResolvedKnowledgeTarget {
  if (scope === "project") {
    if (!isProjectSkillsEnabled(caller.assignment)) {
      throw knowledgeError(
        "DISABLED",
        `Project skills are disabled for @${caller.engineer.slug} in this project. Do not spill over to global or shared scope.`,
      );
    }
    return buildBoundKnowledgeTarget({
      scope: "project",
      projectPath: caller.projectPath,
      engineerSlug: caller.engineer.slug,
      engineer: caller.engineer,
      assignment: caller.assignment,
      projectRootPath: caller.projectRootPath,
      projectName: caller.projectName,
    });
  }

  if (scope === "global") {
    if (!isGlobalSkillsEnabled(caller.engineer)) {
      throw knowledgeError(
        "DISABLED",
        `Global skills are disabled for @${caller.engineer.slug}.`,
      );
    }
    return buildBoundKnowledgeTarget({
      scope: "global",
      engineerSlug: caller.engineer.slug,
      engineer: caller.engineer,
    });
  }

  return buildBoundKnowledgeTarget({ scope: "shared" });
}

function assertTextSize(text: string): void {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_SKILL_FILE_BYTES) {
    throw knowledgeError(
      "INVALID",
      `Skill file content exceeds maximum allowed size (${bytes} > ${MAX_SKILL_FILE_BYTES} bytes).`,
    );
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx === -1) break;
    count += 1;
    offset = idx + needle.length;
  }
  return count;
}

export async function executeSkillManage(
  input: SkillManageInput,
  context: AgentToolContext,
): Promise<{ text: string; structuredContent: unknown }> {
  await ensureJournalRecovered();
  const caller = await resolveAssignedCallerForSkills(context.paseo, context.agent);
  const scope = input.scope ?? "project";

  if (scope === "shared") {
    await ensureBuiltinSkillsSeeded();
  }

  const resolved = resolveSkillScopeTargetForCaller(caller, scope);

  switch (input.action) {
    case "list": {
      const ids = await listSkillIdsInScope(resolved.rootDir, resolved.target);
      const sharedState = scope === "shared" ? await readSharedSkillsState() : null;
      const skills: Array<{
        id: string;
        name: string;
        description: string;
        scope: "project" | "global" | "shared";
        enabled: boolean;
        revision: string;
        files: string[];
      }> = [];

      for (const id of ids) {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        const skillMd = tree.get(SKILL_ROOT_FILENAME);
        if (skillMd === undefined) continue;
        const enabled =
          scope === "shared" ? Boolean(sharedState?.enabled[id] === true) : true;
        const rootRev = computeSkillRootRevision(
          tree,
          scope === "shared" ? enabled : undefined,
        );
        if (!rootRev) continue;
        const fm = parseSkillFrontmatter(skillMd);
        skills.push({
          id,
          name: fm.name || id,
          description: fm.description || "",
          scope,
          enabled,
          revision: rootRev,
          files: Array.from(tree.keys()).sort(compareCodeUnits),
        });
      }

      const lines =
        skills.length === 0
          ? [`No skills found in ${scope} scope.`]
          : skills.map((s) => {
              const statusSuffix =
                scope === "shared" ? (s.enabled ? " [enabled]" : " [pending UI activation]") : "";
              const descSuffix = s.description ? ` - ${s.description}` : "";
              return `- ${s.id}${statusSuffix}${descSuffix} (rev: ${s.revision.slice(0, 12)}, files: ${s.files.join(", ")})`;
            });

      return {
        text: lines.join("\n"),
        structuredContent: { scope, skills },
      };
    }

    case "read": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "read" requires "id".');
      }
      const id = validateSkillId(input.id);
      const relPath = input.path ?? SKILL_ROOT_FILENAME;
      validateSkillRelativePath(relPath);

      const file = { kind: "skill" as const, id, path: relPath };
      const result = await readKnowledgeFileWithRevision(resolved, file);
      if (result.text === null) {
        throw knowledgeError(
          "INVALID",
          `Skill file "${relPath}" in skill "${id}" (${scope}) does not exist.`,
        );
      }

      const headerParts = [
        `skill=${id}`,
        `scope=${scope}`,
        `path=${relPath}`,
        `revision=${result.revision}`,
      ];
      if (result.enabled !== undefined) {
        headerParts.push(`enabled=${result.enabled}`);
      }

      return {
        text: `${headerParts.join(" ")}\n\n${result.text}`,
        structuredContent: {
          id,
          scope,
          path: relPath,
          revision: result.revision,
          ...(result.enabled !== undefined ? { enabled: result.enabled } : {}),
          text: result.text,
        },
      };
    }

    case "create": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "create" requires "id".');
      }
      if (typeof input.text !== "string") {
        throw knowledgeError("INVALID", 'Action "create" requires "text".');
      }
      if (input.expectedRevision !== undefined && input.expectedRevision !== null) {
        throw knowledgeError(
          "INVALID",
          'Action "create" only accepts expectedRevision: null (or omitted).',
        );
      }
      const id = validateSkillId(input.id);
      assertTextSize(input.text);

      return withTargetLock(resolved.targetKey, async () => {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        if (tree.size > 0) {
          throw knowledgeError(
            "CONFLICT",
            `Skill "${id}" already exists in ${scope} scope. Use "patch" or "edit" instead.`,
          );
        }

        const file = { kind: "skill" as const, id, path: SKILL_ROOT_FILENAME };
        const change: StoredJournalChange = {
          file,
          before: null,
          after: input.text!,
          ...(scope === "shared" ? { afterEnabled: false } : {}),
        };

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [change],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        const nextTree = new Map([[SKILL_ROOT_FILENAME, input.text!]]);
        const revision = computeSkillRootRevision(
          nextTree,
          scope === "shared" ? false : undefined,
        );
        const pendingNote =
          scope === "shared"
            ? " It starts pending (enabled: false) until a user enables it in the Team Global Skills UI."
            : "";

        return {
          text: `Created skill "${id}" in ${scope} scope (revision: ${revision}).${pendingNote}`,
          structuredContent: {
            id,
            scope,
            path: SKILL_ROOT_FILENAME,
            revision,
            journalId,
            ...(scope === "shared" ? { enabled: false } : {}),
          },
        };
      });
    }

    case "edit": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "edit" requires "id".');
      }
      if (typeof input.text !== "string") {
        throw knowledgeError("INVALID", 'Action "edit" requires "text".');
      }
      const id = validateSkillId(input.id);
      assertTextSize(input.text);

      return withTargetLock(resolved.targetKey, async () => {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        const beforeText = tree.get(SKILL_ROOT_FILENAME);
        if (beforeText === undefined) {
          throw knowledgeError(
            "CONFLICT",
            `Skill "${id}" does not exist in ${scope} scope. Use "create" first.`,
          );
        }
        const sharedState = scope === "shared" ? await readSharedSkillsState() : null;
        const enabled =
          scope === "shared" ? Boolean(sharedState?.enabled[id] === true) : undefined;
        const currentRevision = computeSkillRootRevision(tree, enabled);

        if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
          throw knowledgeError(
            "CONFLICT",
            `Revision mismatch for skill "${id}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
          );
        }

        if (beforeText === input.text) {
          return {
            text: `Skill "${id}" (${scope}) already matches the provided content (no changes).`,
            structuredContent: {
              id,
              scope,
              path: SKILL_ROOT_FILENAME,
              revision: currentRevision,
              journalId: null,
            },
          };
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [
            {
              file: { kind: "skill", id, path: SKILL_ROOT_FILENAME },
              before: beforeText,
              after: input.text!,
            },
          ],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        const nextTree = new Map(tree);
        nextTree.set(SKILL_ROOT_FILENAME, input.text!);
        const nextRevision = computeSkillRootRevision(nextTree, enabled);

        return {
          text: `Updated skill "${id}" in ${scope} scope (revision: ${nextRevision}).`,
          structuredContent: {
            id,
            scope,
            path: SKILL_ROOT_FILENAME,
            revision: nextRevision,
            journalId,
          },
        };
      });
    }

    case "patch": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "patch" requires "id".');
      }
      if (typeof input.oldText !== "string" || input.oldText.length === 0) {
        throw knowledgeError("INVALID", 'Action "patch" requires a non-empty "oldText".');
      }
      if (typeof input.newText !== "string") {
        throw knowledgeError("INVALID", 'Action "patch" requires "newText".');
      }
      const id = validateSkillId(input.id);
      const relPath = input.path ?? SKILL_ROOT_FILENAME;
      validateSkillRelativePath(relPath);

      return withTargetLock(resolved.targetKey, async () => {
        const isRoot = relPath === SKILL_ROOT_FILENAME;
        let tree: Map<string, string> | null = null;
        let enabled: boolean | undefined;
        let beforeText: string | null;
        let currentRevision: string | null;

        if (isRoot) {
          tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
          const sharedState = scope === "shared" ? await readSharedSkillsState() : null;
          enabled = scope === "shared" ? Boolean(sharedState?.enabled[id] === true) : undefined;
          beforeText = tree.get(SKILL_ROOT_FILENAME) ?? null;
          currentRevision = computeSkillRootRevision(tree, enabled);
        } else {
          const segments = getKnowledgeFileSegments(resolved.target, {
            kind: "skill",
            id,
            path: relPath,
          });
          beforeText = await readSafeTextFile(resolved.rootDir, segments, MAX_SKILL_FILE_BYTES);
          currentRevision = beforeText === null ? null : sha256Text(beforeText);
        }

        if (beforeText === null) {
          throw knowledgeError(
            "CONFLICT",
            `File "${relPath}" in skill "${id}" (${scope}) does not exist.`,
          );
        }

        if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
          throw knowledgeError(
            "CONFLICT",
            `Revision mismatch for "${relPath}" in skill "${id}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
          );
        }

        const matchCount = countOccurrences(beforeText, input.oldText!);
        if (matchCount === 0) {
          throw knowledgeError(
            "CONFLICT",
            `oldText was not found in "${relPath}" of skill "${id}". Read the latest file first.`,
          );
        }
        if (matchCount > 1) {
          throw knowledgeError(
            "CONFLICT",
            `oldText matched ${matchCount} locations in "${relPath}" of skill "${id}". Provide more surrounding context so the match is unique.`,
          );
        }

        const matchIdx = beforeText.indexOf(input.oldText!);
        const afterText =
          beforeText.slice(0, matchIdx) +
          input.newText! +
          beforeText.slice(matchIdx + input.oldText!.length);

        assertTextSize(afterText);

        if (afterText === beforeText) {
          return {
            text: `Patch produced no changes in "${relPath}" of skill "${id}".`,
            structuredContent: {
              id,
              scope,
              path: relPath,
              revision: currentRevision,
              journalId: null,
            },
          };
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [
            {
              file: { kind: "skill", id, path: relPath },
              before: beforeText,
              after: afterText,
            },
          ],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        let nextRevision: string | null;
        if (isRoot && tree) {
          const nextTree = new Map(tree);
          nextTree.set(SKILL_ROOT_FILENAME, afterText);
          nextRevision = computeSkillRootRevision(nextTree, enabled);
        } else {
          nextRevision = sha256Text(afterText);
        }

        return {
          text: `Patched "${relPath}" in skill "${id}" (${scope}, revision: ${nextRevision}).`,
          structuredContent: {
            id,
            scope,
            path: relPath,
            revision: nextRevision,
            journalId,
          },
        };
      });
    }

    case "delete": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "delete" requires "id".');
      }
      const id = validateSkillId(input.id);

      return withTargetLock(resolved.targetKey, async () => {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        if (tree.size === 0) {
          throw knowledgeError("CONFLICT", `Skill "${id}" does not exist in ${scope} scope.`);
        }
        const sharedState = scope === "shared" ? await readSharedSkillsState() : null;
        const beforeEnabled =
          scope === "shared" ? Boolean(sharedState?.enabled[id] === true) : undefined;
        const currentRevision = computeSkillRootRevision(tree, beforeEnabled);

        if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
          throw knowledgeError(
            "CONFLICT",
            `Revision mismatch for skill "${id}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
          );
        }

        // Delete supporting files first and SKILL.md last.
        const sortedPaths = Array.from(tree.keys()).sort((a, b) => {
          if (a === SKILL_ROOT_FILENAME) return 1;
          if (b === SKILL_ROOT_FILENAME) return -1;
          return compareCodeUnits(a, b);
        });

        const changes: StoredJournalChange[] = sortedPaths.map((relPath) => ({
          file: { kind: "skill", id, path: relPath },
          before: tree.get(relPath)!,
          after: null,
          ...(relPath === SKILL_ROOT_FILENAME && beforeEnabled !== undefined
            ? { beforeEnabled }
            : {}),
        }));

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes,
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        return {
          text: `Deleted skill "${id}" (${sortedPaths.length} file${sortedPaths.length === 1 ? "" : "s"}) from ${scope} scope.`,
          structuredContent: {
            id,
            scope,
            deleted: true,
            revision: null,
            journalId,
          },
        };
      });
    }

    case "write_file": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "write_file" requires "id".');
      }
      if (!input.path) {
        throw knowledgeError("INVALID", 'Action "write_file" requires "path".');
      }
      if (input.path === SKILL_ROOT_FILENAME) {
        throw knowledgeError(
          "INVALID",
          'Action "write_file" is for supporting files only; use "create", "edit", or "patch" for SKILL.md.',
        );
      }
      if (typeof input.text !== "string") {
        throw knowledgeError("INVALID", 'Action "write_file" requires "text".');
      }
      const id = validateSkillId(input.id);
      validateSkillRelativePath(input.path);
      assertTextSize(input.text);

      return withTargetLock(resolved.targetKey, async () => {
        const skillMd = await readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, {
            kind: "skill",
            id,
            path: SKILL_ROOT_FILENAME,
          }),
          MAX_SKILL_FILE_BYTES,
        );
        if (skillMd === null) {
          throw knowledgeError(
            "INVALID",
            `Skill "${id}" does not exist in ${scope} scope. Create SKILL.md before adding supporting files.`,
          );
        }

        const file = { kind: "skill" as const, id, path: input.path! };
        const segments = getKnowledgeFileSegments(resolved.target, file);
        const beforeText = await readSafeTextFile(resolved.rootDir, segments, MAX_SKILL_FILE_BYTES);
        const currentRevision = beforeText === null ? null : sha256Text(beforeText);

        if (input.expectedRevision !== undefined) {
          if (input.expectedRevision !== currentRevision) {
            throw knowledgeError(
              "CONFLICT",
              `Revision mismatch for "${input.path}" in skill "${id}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
            );
          }
        } else if (beforeText !== null) {
          throw knowledgeError(
            "CONFLICT",
            `Supporting file "${input.path}" already exists in skill "${id}". Pass expectedRevision to overwrite or use "patch".`,
          );
        }

        if (beforeText === input.text) {
          return {
            text: `File "${input.path}" in skill "${id}" already matches the provided content.`,
            structuredContent: {
              id,
              scope,
              path: input.path,
              revision: currentRevision,
              journalId: null,
            },
          };
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file, before: beforeText, after: input.text! }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        const nextRevision = sha256Text(input.text!);
        return {
          text: `Wrote supporting file "${input.path}" in skill "${id}" (${scope}, revision: ${nextRevision}).`,
          structuredContent: {
            id,
            scope,
            path: input.path,
            revision: nextRevision,
            journalId,
          },
        };
      });
    }

    case "remove_file": {
      if (!input.id) {
        throw knowledgeError("INVALID", 'Action "remove_file" requires "id".');
      }
      if (!input.path) {
        throw knowledgeError("INVALID", 'Action "remove_file" requires "path".');
      }
      if (input.path === SKILL_ROOT_FILENAME) {
        throw knowledgeError(
          "INVALID",
          'Action "remove_file" cannot remove SKILL.md; use "delete" to remove the entire skill.',
        );
      }
      const id = validateSkillId(input.id);
      validateSkillRelativePath(input.path);

      return withTargetLock(resolved.targetKey, async () => {
        const file = { kind: "skill" as const, id, path: input.path! };
        const segments = getKnowledgeFileSegments(resolved.target, file);
        const beforeText = await readSafeTextFile(resolved.rootDir, segments, MAX_SKILL_FILE_BYTES);
        const currentRevision = beforeText === null ? null : sha256Text(beforeText);

        if (beforeText === null) {
          throw knowledgeError(
            "CONFLICT",
            `Supporting file "${input.path}" does not exist in skill "${id}" (${scope}).`,
          );
        }

        if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
          throw knowledgeError(
            "CONFLICT",
            `Revision mismatch for "${input.path}" in skill "${id}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
          );
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file, before: beforeText, after: null }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        return {
          text: `Removed supporting file "${input.path}" from skill "${id}" (${scope}).`,
          structuredContent: {
            id,
            scope,
            path: input.path,
            removed: true,
            revision: null,
            journalId,
          },
        };
      });
    }
  }
}

// ============================================================================
// learnRpc handler
// ============================================================================

export async function triggerLearnInAgent(
  paseo: PaseoApi,
  input: {
    workspaceId: string;
    agentId: string;
    scope: "project" | "global" | "shared";
    instructions: string;
  },
): Promise<{ sent: boolean }> {
  let bound: Awaited<ReturnType<typeof resolveBoundWorkspace>>;
  try {
    bound = await resolveBoundWorkspace(paseo, input.workspaceId);
  } catch (error) {
    throw knowledgeError(
      "UNASSIGNED",
      error instanceof Error ? error.message : String(error),
    );
  }

  const refreshed = await paseo.agents.ref(input.agentId).refresh().catch(() => null);
  const agent = refreshed?.agent ?? null;
  if (!agent) {
    throw knowledgeError("UNAVAILABLE", `Agent "${input.agentId}" was not found.`);
  }
  if (agent.archivedAt) {
    throw knowledgeError("UNAVAILABLE", `Agent "${input.agentId}" is archived.`);
  }
  if (agent.background || isDreamAgent(agent)) {
    throw knowledgeError("DISABLED", "Cannot run /learn on a background or dream agent.");
  }
  if (!agent.workspaceId || agent.workspaceId !== input.workspaceId) {
    throw knowledgeError(
      "INVALID",
      `Agent "${input.agentId}" does not belong to workspace "${input.workspaceId}".`,
    );
  }

  const slug = extractEngineerSlugFromMetadataOrLabels({
    labels: agent.labels,
    metadata: agent.metadata,
  });
  if (!slug) {
    throw knowledgeError(
      "UNASSIGNED",
      `Agent "${input.agentId}" is not running as an assigned Engineer.`,
    );
  }

  const [engineer, teamRead] = await Promise.all([
    getEngineer(slug).catch(() => null),
    readProjectTeam(bound.projectPath, bound.projectRootPath),
  ]);
  if (teamRead.parseError) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Project team configuration is malformed: ${teamRead.parseError}`,
    );
  }
  const assignment = teamRead.config.engineers[slug];
  if (!engineer || !assignment) {
    throw knowledgeError(
      "UNASSIGNED",
      `Engineer "@${slug}" is not assigned to project "${bound.projectName ?? bound.projectPath}".`,
    );
  }

  if (input.scope === "project" && !isProjectSkillsEnabled(assignment)) {
    throw knowledgeError(
      "DISABLED",
      `Project skills are disabled for @${slug} in this project. Enable project skills first.`,
    );
  }
  if (input.scope === "global" && !isGlobalSkillsEnabled(engineer)) {
    throw knowledgeError(
      "DISABLED",
      `Global skills are disabled for @${slug}. Enable global skills first.`,
    );
  }

  if (input.scope === "shared") {
    await ensureBuiltinSkillsSeeded();
  }

  const extraInstructions = input.instructions.trim();
  const sharedReminder =
    input.scope === "shared"
      ? "\n- Remember: newly created `shared` skills start pending (`enabled: false`) until a user activates them in the Team Global Skills UI."
      : "";

  const promptLines = [
    `[Engineer Skill Capture - scope: ${input.scope}]`,
    "",
    `Capture the reusable procedural knowledge from this session into a skill in \`scope: "${input.scope}"\` using \`engineers_skill_manage\`.`,
    "",
    "Steps:",
    `1. Call \`engineers_skill_manage\` with \`{ action: "list", scope: "${input.scope}" }\` first to check existing skills.`,
    "2. If an existing skill already covers this procedure, read it and refine it with `action: \"patch\"` rather than duplicating it. Otherwise create a concise new skill with `action: \"create\"`.",
    "3. Write `SKILL.md` with YAML frontmatter (`name`, `description`), clear trigger conditions, ordered executable steps, verification criteria, and negative boundaries (what not to do).",
    `4. Stay strictly in \`scope: "${input.scope}"\`; do not write to another scope.${sharedReminder}`,
  ];

  if (extraInstructions) {
    promptLines.push("", "User focus / instructions:", extraInstructions);
  }

  await paseo.agents.ref(input.agentId).send(promptLines.join("\n"), {
    activeTurnBehavior: "queue",
  });

  return { sent: true };
}
