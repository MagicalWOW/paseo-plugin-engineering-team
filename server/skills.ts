import * as path from "node:path";
import type { AgentToolContext, PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isGlobalSkillsEnabled,
  isProjectSkillsEnabled,
  type EngineerConfig,
  type ProjectEngineerAssignment,
} from "../shared/types";
import {
  assertRevisionMatches,
  commitKnowledgeBatchLocked,
  ensureJournalRecovered,
  withTargetLock,
} from "./journal";
import {
  MAX_SKILL_FILE_BYTES,
  SKILL_ROOT_FILENAME,
  buildBoundKnowledgeTarget,
  buildSkillDeleteChanges,
  compareCodeUnits,
  computeSkillRootRevision,
  getGlobalKnowledgeRoot,
  getKnowledgeFileSegments,
  knowledgeError,
  loadSkillsInScope,
  readKnowledgeFileWithRevision,
  readSafeTextFile,
  readSkillTreeFiles,
  resolveAssignedAgentById,
  resolveAssignedAgentFromContext,
  sha256Text,
  validateSkillId,
  validateSkillRelativePath,
  type ResolvedAssignedAgent,
  type ResolvedKnowledgeTarget,
} from "./knowledge";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ResolvedActiveSkill {
  id: string;
  name: string;
  description: string;
  scope: "project" | "global";
  skillMdPath: string;
  rootRevision: string;
}

/**
 * Resolve active skills for an Engineer with precedence `project > global`.
 * Excludes disabled scopes.
 */
export async function resolveActiveSkillsForEngineer(input: {
  engineer: EngineerConfig;
  assignment: ProjectEngineerAssignment | null;
  projectPath: string | null;
}): Promise<ResolvedActiveSkill[]> {
  const globalEnabled = isGlobalSkillsEnabled(input.engineer);
  const projectEnabled = Boolean(
    input.projectPath && input.assignment && isProjectSkillsEnabled(input.assignment),
  );

  const [globalSkills, projectSkills] = await Promise.all([
    globalEnabled
      ? loadSkillsInScope(
          getGlobalKnowledgeRoot(),
          { scope: "global", engineerSlug: input.engineer.slug },
          { skipErrors: true, logLabel: `global ("${input.engineer.slug}")` },
        )
      : Promise.resolve([]),
    projectEnabled
      ? loadSkillsInScope(
          path.resolve(input.projectPath!),
          {
            scope: "project",
            projectPath: path.resolve(input.projectPath!),
            engineerSlug: input.engineer.slug,
          },
          { skipErrors: true, logLabel: `project ("${input.engineer.slug}")` },
        )
      : Promise.resolve([]),
  ]);

  const winning = new Map<string, ResolvedActiveSkill>();
  for (const skill of globalSkills) {
    winning.set(skill.id, {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      scope: "global",
      skillMdPath: skill.skillMdPath,
      rootRevision: skill.rootRevision,
    });
  }
  for (const skill of projectSkills) {
    winning.set(skill.id, {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      scope: "project",
      skillMdPath: skill.skillMdPath,
      rootRevision: skill.rootRevision,
    });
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
  scope?: "project" | "global";
  id?: string;
  path?: string;
  text?: string;
  oldText?: string;
  newText?: string;
  expectedRevision?: string | null;
}

function resolveSkillScopeTargetForCaller(
  caller: ResolvedAssignedAgent,
  scope: "project" | "global",
): ResolvedKnowledgeTarget {
  if (scope === "project") {
    if (!isProjectSkillsEnabled(caller.assignment)) {
      throw knowledgeError(
        "DISABLED",
        `Project skills are disabled for @${caller.engineer.slug} in this project. Do not spill over to global scope.`,
      );
    }
    return buildBoundKnowledgeTarget({
      scope: "project",
      projectPath: caller.bound.projectPath,
      engineerSlug: caller.engineer.slug,
      engineer: caller.engineer,
      assignment: caller.assignment,
      projectRootPath: caller.bound.projectRootPath,
      projectName: caller.bound.projectName,
    });
  }

  if (!isGlobalSkillsEnabled(caller.engineer)) {
    throw knowledgeError("DISABLED", `Global skills are disabled for @${caller.engineer.slug}.`);
  }
  return buildBoundKnowledgeTarget({
    scope: "global",
    engineerSlug: caller.engineer.slug,
    engineer: caller.engineer,
  });
}

function requireSkillId(input: SkillManageInput): string {
  if (!input.id) throw knowledgeError("INVALID", `Action "${input.action}" requires "id".`);
  return validateSkillId(input.id);
}

function requireSkillText(input: SkillManageInput): string {
  if (typeof input.text !== "string") {
    throw knowledgeError("INVALID", `Action "${input.action}" requires "text".`);
  }
  assertSkillTextSize(input.text);
  return input.text;
}

function assertSkillTextSize(text: string): void {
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
  while ((offset = haystack.indexOf(needle, offset)) !== -1) {
    count += 1;
    offset += needle.length;
  }
  return count;
}

export async function executeSkillManage(
  input: SkillManageInput,
  context: AgentToolContext,
): Promise<{ text: string; structuredContent: unknown }> {
  await ensureJournalRecovered();
  const caller = await resolveAssignedAgentFromContext(
    context.paseo,
    context.agent,
    "Background and dream agents cannot manage Engineer skills.",
  );
  const scope = input.scope ?? "project";
  const resolved = resolveSkillScopeTargetForCaller(caller, scope);

  switch (input.action) {
    case "list": {
      const loaded = await loadSkillsInScope(resolved.rootDir, resolved.target);
      const skills = loaded.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        scope,
        revision: s.rootRevision,
        files: s.files,
      }));
      const lines =
        skills.length === 0
          ? [`No skills found in ${scope} scope.`]
          : skills.map(
              (s) =>
                `- ${s.id}${s.description ? ` - ${s.description}` : ""} (rev: ${s.revision.slice(0, 12)}, files: ${s.files.join(", ")})`,
            );
      return { text: lines.join("\n"), structuredContent: { scope, skills } };
    }

    case "read": {
      const id = requireSkillId(input);
      const relPath = input.path ?? SKILL_ROOT_FILENAME;
      validateSkillRelativePath(relPath);
      const result = await readKnowledgeFileWithRevision(resolved, {
        kind: "skill",
        id,
        path: relPath,
      });
      if (result.text === null) {
        throw knowledgeError(
          "INVALID",
          `Skill file "${relPath}" in skill "${id}" (${scope}) does not exist.`,
        );
      }
      return {
        text: `skill=${id} scope=${scope} path=${relPath} revision=${result.revision}\n\n${result.text}`,
        structuredContent: { id, scope, path: relPath, revision: result.revision, text: result.text },
      };
    }

    case "create": {
      const id = requireSkillId(input);
      const text = requireSkillText(input);
      if (input.expectedRevision !== undefined && input.expectedRevision !== null) {
        throw knowledgeError(
          "INVALID",
          'Action "create" only accepts expectedRevision: null (or omitted).',
        );
      }

      return withTargetLock(resolved.targetKey, async () => {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        if (tree.size > 0) {
          throw knowledgeError(
            "CONFLICT",
            `Skill "${id}" already exists in ${scope} scope. Use "patch" or "edit" instead.`,
          );
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file: { kind: "skill", id, path: SKILL_ROOT_FILENAME }, before: null, after: text }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });
        const revision = computeSkillRootRevision(new Map([[SKILL_ROOT_FILENAME, text]]));
        return {
          text: `Created skill "${id}" in ${scope} scope (revision: ${revision}).`,
          structuredContent: { id, scope, path: SKILL_ROOT_FILENAME, revision, journalId },
        };
      });
    }

    case "edit": {
      const id = requireSkillId(input);
      const text = requireSkillText(input);

      return withTargetLock(resolved.targetKey, async () => {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        const beforeText = tree.get(SKILL_ROOT_FILENAME);
        if (beforeText === undefined) {
          throw knowledgeError(
            "CONFLICT",
            `Skill "${id}" does not exist in ${scope} scope. Use "create" first.`,
          );
        }
        const currentRevision = computeSkillRootRevision(tree);
        assertRevisionMatches(input.expectedRevision, currentRevision, `skill "${id}"`);

        if (beforeText === text) {
          return {
            text: `Skill "${id}" (${scope}) already matches the provided content (no changes).`,
            structuredContent: { id, scope, path: SKILL_ROOT_FILENAME, revision: currentRevision, journalId: null },
          };
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file: { kind: "skill", id, path: SKILL_ROOT_FILENAME }, before: beforeText, after: text }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });
        const nextTree = new Map(tree);
        nextTree.set(SKILL_ROOT_FILENAME, text);
        const nextRevision = computeSkillRootRevision(nextTree);
        return {
          text: `Updated skill "${id}" in ${scope} scope (revision: ${nextRevision}).`,
          structuredContent: { id, scope, path: SKILL_ROOT_FILENAME, revision: nextRevision, journalId },
        };
      });
    }

    case "patch": {
      const id = requireSkillId(input);
      if (typeof input.oldText !== "string" || input.oldText.length === 0) {
        throw knowledgeError("INVALID", 'Action "patch" requires a non-empty "oldText".');
      }
      if (typeof input.newText !== "string") {
        throw knowledgeError("INVALID", 'Action "patch" requires "newText".');
      }
      const relPath = input.path ?? SKILL_ROOT_FILENAME;
      validateSkillRelativePath(relPath);

      return withTargetLock(resolved.targetKey, async () => {
        const isRoot = relPath === SKILL_ROOT_FILENAME;
        const tree = isRoot ? await readSkillTreeFiles(resolved.rootDir, resolved.target, id) : null;
        const beforeText = isRoot
          ? (tree!.get(SKILL_ROOT_FILENAME) ?? null)
          : await readSafeTextFile(
              resolved.rootDir,
              getKnowledgeFileSegments(resolved.target, { kind: "skill", id, path: relPath }),
              MAX_SKILL_FILE_BYTES,
            );
        const currentRevision = isRoot
          ? computeSkillRootRevision(tree!)
          : beforeText === null
            ? null
            : sha256Text(beforeText);

        if (beforeText === null) {
          throw knowledgeError(
            "CONFLICT",
            `File "${relPath}" in skill "${id}" (${scope}) does not exist.`,
          );
        }
        assertRevisionMatches(input.expectedRevision, currentRevision, `"${relPath}" in skill "${id}"`);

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
        assertSkillTextSize(afterText);

        if (afterText === beforeText) {
          return {
            text: `Patch produced no changes in "${relPath}" of skill "${id}".`,
            structuredContent: { id, scope, path: relPath, revision: currentRevision, journalId: null },
          };
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file: { kind: "skill", id, path: relPath }, before: beforeText, after: afterText }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });

        let nextRevision: string | null;
        if (isRoot && tree) {
          const nextTree = new Map(tree);
          nextTree.set(SKILL_ROOT_FILENAME, afterText);
          nextRevision = computeSkillRootRevision(nextTree);
        } else {
          nextRevision = sha256Text(afterText);
        }

        return {
          text: `Patched "${relPath}" in skill "${id}" (${scope}, revision: ${nextRevision}).`,
          structuredContent: { id, scope, path: relPath, revision: nextRevision, journalId },
        };
      });
    }

    case "delete": {
      const id = requireSkillId(input);

      return withTargetLock(resolved.targetKey, async () => {
        const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
        if (tree.size === 0) {
          throw knowledgeError("CONFLICT", `Skill "${id}" does not exist in ${scope} scope.`);
        }
        assertRevisionMatches(input.expectedRevision, computeSkillRootRevision(tree), `skill "${id}"`);

        const changes = buildSkillDeleteChanges(id, tree);
        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes,
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });
        return {
          text: `Deleted skill "${id}" (${changes.length} file${changes.length === 1 ? "" : "s"}) from ${scope} scope.`,
          structuredContent: { id, scope, deleted: true, revision: null, journalId },
        };
      });
    }

    case "write_file": {
      const id = requireSkillId(input);
      if (!input.path) throw knowledgeError("INVALID", 'Action "write_file" requires "path".');
      if (input.path === SKILL_ROOT_FILENAME) {
        throw knowledgeError(
          "INVALID",
          'Action "write_file" is for supporting files only; use "create", "edit", or "patch" for SKILL.md.',
        );
      }
      validateSkillRelativePath(input.path);
      const text = requireSkillText(input);
      const relPath = input.path;

      return withTargetLock(resolved.targetKey, async () => {
        const file = { kind: "skill" as const, id, path: relPath };
        const [skillMd, beforeText] = await Promise.all([
          readSafeTextFile(
            resolved.rootDir,
            getKnowledgeFileSegments(resolved.target, { kind: "skill", id, path: SKILL_ROOT_FILENAME }),
            MAX_SKILL_FILE_BYTES,
          ),
          readSafeTextFile(
            resolved.rootDir,
            getKnowledgeFileSegments(resolved.target, file),
            MAX_SKILL_FILE_BYTES,
          ),
        ]);
        if (skillMd === null) {
          throw knowledgeError(
            "INVALID",
            `Skill "${id}" does not exist in ${scope} scope. Create SKILL.md before adding supporting files.`,
          );
        }

        const currentRevision = beforeText === null ? null : sha256Text(beforeText);
        if (input.expectedRevision !== undefined) {
          assertRevisionMatches(input.expectedRevision, currentRevision, `"${relPath}" in skill "${id}"`);
        } else if (beforeText !== null) {
          throw knowledgeError(
            "CONFLICT",
            `Supporting file "${relPath}" already exists in skill "${id}". Pass expectedRevision to overwrite or use "patch".`,
          );
        }

        if (beforeText === text) {
          return {
            text: `File "${relPath}" in skill "${id}" already matches the provided content.`,
            structuredContent: { id, scope, path: relPath, revision: currentRevision, journalId: null },
          };
        }

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file, before: beforeText, after: text }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });
        const nextRevision = sha256Text(text);
        return {
          text: `Wrote supporting file "${relPath}" in skill "${id}" (${scope}, revision: ${nextRevision}).`,
          structuredContent: { id, scope, path: relPath, revision: nextRevision, journalId },
        };
      });
    }

    case "remove_file": {
      const id = requireSkillId(input);
      if (!input.path) throw knowledgeError("INVALID", 'Action "remove_file" requires "path".');
      if (input.path === SKILL_ROOT_FILENAME) {
        throw knowledgeError(
          "INVALID",
          'Action "remove_file" cannot remove SKILL.md; use "delete" to remove the entire skill.',
        );
      }
      validateSkillRelativePath(input.path);
      const relPath = input.path;

      return withTargetLock(resolved.targetKey, async () => {
        const file = { kind: "skill" as const, id, path: relPath };
        const beforeText = await readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, file),
          MAX_SKILL_FILE_BYTES,
        );
        if (beforeText === null) {
          throw knowledgeError(
            "CONFLICT",
            `Supporting file "${relPath}" does not exist in skill "${id}" (${scope}).`,
          );
        }
        assertRevisionMatches(input.expectedRevision, sha256Text(beforeText), `"${relPath}" in skill "${id}"`);

        const { journalId } = await commitKnowledgeBatchLocked({
          resolved,
          changes: [{ file, before: beforeText, after: null }],
          source: "agent",
          agentId: context.agent.id,
          recordJournal: true,
        });
        return {
          text: `Removed supporting file "${relPath}" from skill "${id}" (${scope}).`,
          structuredContent: { id, scope, path: relPath, removed: true, revision: null, journalId },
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
    scope: "project" | "global";
    instructions: string;
  },
): Promise<{ sent: boolean }> {
  const { engineer, assignment } = await resolveAssignedAgentById(
    paseo,
    input.workspaceId,
    input.agentId,
    "Cannot run /learn on a background or dream agent.",
  );

  if (input.scope === "project" && !isProjectSkillsEnabled(assignment)) {
    throw knowledgeError(
      "DISABLED",
      `Project skills are disabled for @${engineer.slug} in this project. Enable project skills first.`,
    );
  }
  if (input.scope === "global" && !isGlobalSkillsEnabled(engineer)) {
    throw knowledgeError(
      "DISABLED",
      `Global skills are disabled for @${engineer.slug}. Enable global skills first.`,
    );
  }

  const extraInstructions = input.instructions.trim();
  const promptLines = [
    `[Engineer Skill Capture - scope: ${input.scope}]`,
    "",
    `Capture the reusable procedural knowledge from this session into a skill in \`scope: "${input.scope}"\` using \`engineers_skill_manage\`.`,
    "",
    "Steps:",
    `1. Call \`engineers_skill_manage\` with \`{ action: "list", scope: "${input.scope}" }\` first to check existing skills.`,
    '2. If an existing skill already covers this procedure, read it and refine it with `action: "patch"` rather than duplicating it. Otherwise create a concise new skill with `action: "create"`.',
    "3. Write `SKILL.md` with YAML frontmatter (`name`, `description`), clear trigger conditions, ordered executable steps, verification criteria, and negative boundaries (what not to do).",
    `4. Stay strictly in \`scope: "${input.scope}"\`; do not write to another scope.`,
  ];

  if (extraInstructions) {
    promptLines.push("", "User focus / instructions:", extraInstructions);
  }

  await paseo.agents.ref(input.agentId).send(promptLines.join("\n"), {
    activeTurnBehavior: "queue",
  });

  return { sent: true };
}
