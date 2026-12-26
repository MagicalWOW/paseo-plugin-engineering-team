import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
export type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];

export interface BoundProjectTarget {
  projectPath: string;
  projectRootPath: string;
  projectId: string | null;
  projectName: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Canonicalize an existing filesystem path via realpath; returns null if missing. */
export async function canonicalizeExistingPath(rawPath: string): Promise<string | null> {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  try {
    return await fs.realpath(resolved);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
}

async function canonicalizeCandidate(rawPath: string): Promise<string> {
  const resolved = path.resolve(rawPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Reject symlinked `.paseo` directories or `.paseo/engineers.json` files
 * (and non-directory `.paseo` / non-file `engineers.json`) so team config I/O
 * cannot escape the bound project directory.
 */
export async function assertSafeProjectTeamLocation(
  projectDir: string,
): Promise<{ dotPaseoDir: string; configPath: string }> {
  const dotPaseoDir = path.join(projectDir, ".paseo");
  const configPath = path.join(dotPaseoDir, "engineers.json");

  try {
    const dirStat = await fs.lstat(dotPaseoDir);
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked ".paseo" directory in "${projectDir}".`);
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`Refusing to access ".paseo" in "${projectDir}": path is not a directory.`);
    }
  } catch (error) {
    if (isEnoent(error)) {
      return { dotPaseoDir, configPath };
    }
    throw error;
  }

  try {
    const fileStat = await fs.lstat(configPath);
    if (fileStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to access symlinked ".paseo/engineers.json" file in "${projectDir}".`,
      );
    }
    if (!fileStat.isFile()) {
      throw new Error(
        `Refusing to access ".paseo/engineers.json" in "${projectDir}": path is not a regular file.`,
      );
    }
  } catch (error) {
    if (!isEnoent(error)) {
      throw error;
    }
  }

  return { dotPaseoDir, configPath };
}

/** Paginate `paseo.workspaces.list()` until exhausted (with cursor-loop and page-limit guards). */
export async function listAllWorkspaces(
  paseo: PaseoApi,
  maxPages = 20,
): Promise<PaseoWorkspace[]> {
  const entries: PaseoWorkspace[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const result = await paseo.workspaces.list({
      page: {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      },
    });
    entries.push(...result.entries);

    const nextCursor = result.pageInfo?.nextCursor ?? undefined;
    if (!result.pageInfo?.hasMore || !nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return entries;
}

function projectDisplayName(project: PaseoProject): string {
  return project.projectCustomName || project.projectDisplayName;
}

/**
 * Validate a requested `projectPath` against local `paseo.projects.list()`
 * (`projects[].projectRootPath`) or paginated registered `workspaceDirectory`
 * linked by `projectId`. Exact canonical matches only — no descendant/prefix
 * matching and no cwd fallback.
 */
export async function resolveBoundProjectPath(
  paseo: PaseoApi,
  rawProjectPath: string,
): Promise<BoundProjectTarget> {
  const trimmed = rawProjectPath.trim();
  if (!trimmed) {
    throw new Error("Project path is required.");
  }

  const canonicalRequested = await canonicalizeExistingPath(trimmed);
  if (!canonicalRequested) {
    throw new Error(`Project path "${trimmed}" does not exist.`);
  }

  const { projects } = await paseo.projects.list();
  const projectsById = new Map<string, { project: PaseoProject; canonicalRoot: string }>();

  for (const project of projects) {
    if (!project.projectRootPath) continue;
    const canonicalRoot = await canonicalizeCandidate(project.projectRootPath);
    projectsById.set(project.projectId, { project, canonicalRoot });
    if (canonicalRoot === canonicalRequested) {
      await assertSafeProjectTeamLocation(canonicalRequested);
      return {
        projectPath: canonicalRequested,
        projectRootPath: canonicalRoot,
        projectId: project.projectId,
        projectName: projectDisplayName(project),
        workspaceId: null,
        workspaceName: null,
      };
    }
  }

  const workspaces = await listAllWorkspaces(paseo);
  for (const ws of workspaces) {
    if (!ws.projectId) continue;
    const registeredProject = projectsById.get(ws.projectId);
    if (!registeredProject) continue;

    if (ws.workspaceDirectory) {
      const canonicalWsDir = await canonicalizeCandidate(ws.workspaceDirectory);
      if (canonicalWsDir === canonicalRequested) {
        await assertSafeProjectTeamLocation(canonicalRequested);
        if (registeredProject.canonicalRoot !== canonicalRequested) {
          await assertSafeProjectTeamLocation(registeredProject.canonicalRoot);
        }
        return {
          projectPath: canonicalRequested,
          projectRootPath: registeredProject.canonicalRoot,
          projectId: registeredProject.project.projectId,
          projectName: projectDisplayName(registeredProject.project),
          workspaceId: ws.id,
          workspaceName: ws.title || ws.name,
        };
      }
    }
  }

  throw new Error(
    `Path "${trimmed}" is not a registered Paseo project root or workspace directory.`,
  );
}

/**
 * Validate a `workspaceId` via `workspaces.ref(id).refresh()` (with paginated
 * `workspaces.list()` fallback) and link it to a registered project in
 * `paseo.projects.list()`. Exact canonical matches only, no cwd fallback.
 */
export async function resolveBoundWorkspace(
  paseo: PaseoApi,
  rawWorkspaceId: string,
  prefetchedWorkspace?: PaseoWorkspace | null,
): Promise<BoundProjectTarget> {
  const workspaceId = rawWorkspaceId.trim();
  if (!workspaceId) {
    throw new Error("Workspace ID is required.");
  }

  let workspace: PaseoWorkspace | null =
    prefetchedWorkspace && prefetchedWorkspace.id === workspaceId
      ? prefetchedWorkspace
      : null;
  if (!workspace) {
    try {
      workspace = await paseo.workspaces.ref(workspaceId).refresh();
    } catch {
      workspace = null;
    }
  }

  if (!workspace) {
    const allWorkspaces = await listAllWorkspaces(paseo);
    workspace = allWorkspaces.find((entry) => entry.id === workspaceId) ?? null;
  }

  if (workspace?.id !== workspaceId) {
    throw new Error(`Workspace "${workspaceId}" is not registered.`);
  }

  const { projects } = await paseo.projects.list();
  let matchedProject: PaseoProject | null = null;
  let canonicalProjectRoot: string | null = null;

  if (workspace.projectId) {
    const byId = projects.find((project) => project.projectId === workspace!.projectId);
    if (byId && byId.projectRootPath) {
      matchedProject = byId;
      canonicalProjectRoot = await canonicalizeCandidate(byId.projectRootPath);
    }
  }

  // A supplied ID is authoritative. Only legacy workspaces without one can bind by path.
  if (!workspace.projectId && workspace.projectRootPath) {
    const wsCanonicalRoot = await canonicalizeCandidate(workspace.projectRootPath);
    for (const project of projects) {
      if (!project.projectRootPath) continue;
      const projCanonical = await canonicalizeCandidate(project.projectRootPath);
      if (projCanonical === wsCanonicalRoot) {
        matchedProject = project;
        canonicalProjectRoot = projCanonical;
        break;
      }
    }
  }

  if (!matchedProject || !canonicalProjectRoot) {
    throw new Error(
      `Workspace "${workspaceId}" is not bound to a registered Paseo project.`,
    );
  }

  if (
    workspace.projectId &&
    workspace.projectRootPath &&
    workspace.projectRootPath !== matchedProject.projectRootPath &&
    (await canonicalizeCandidate(workspace.projectRootPath)) !== canonicalProjectRoot
  ) {
    throw new Error(`Workspace "${workspaceId}" has a conflicting project root.`);
  }

  let canonicalWorkspaceDir: string | null = null;
  if (workspace.workspaceDirectory) {
    canonicalWorkspaceDir = await canonicalizeExistingPath(workspace.workspaceDirectory);
  }

  const targetPath = canonicalWorkspaceDir ?? canonicalProjectRoot;
  await assertSafeProjectTeamLocation(targetPath);
  if (canonicalProjectRoot !== targetPath) {
    await assertSafeProjectTeamLocation(canonicalProjectRoot);
  }

  return {
    projectPath: targetPath,
    projectRootPath: canonicalProjectRoot,
    projectId: matchedProject.projectId,
    projectName: projectDisplayName(matchedProject),
    workspaceId: workspace.id,
    workspaceName: workspace.title || workspace.name,
  };
}

/**
 * Validate either `workspaceId` or `projectPath` (or both, requiring agreement
 * on the same registered project) against registered Paseo projects/workspaces.
 */
export async function resolveBoundTarget(
  paseo: PaseoApi,
  input: { projectPath?: string; workspaceId?: string },
): Promise<BoundProjectTarget> {
  const workspaceId = input.workspaceId?.trim();
  const projectPath = input.projectPath?.trim();

  if (workspaceId && projectPath) {
    const [boundWs, boundPath] = await Promise.all([
      resolveBoundWorkspace(paseo, workspaceId),
      resolveBoundProjectPath(paseo, projectPath),
    ]);
    if (boundWs.projectId && boundPath.projectId && boundWs.projectId !== boundPath.projectId) {
      throw new Error(
        `Workspace "${workspaceId}" does not belong to project "${projectPath}".`,
      );
    }
    return boundWs;
  }

  if (workspaceId) {
    return resolveBoundWorkspace(paseo, workspaceId);
  }

  if (projectPath) {
    return resolveBoundProjectPath(paseo, projectPath);
  }

  throw new Error("Either workspaceId or projectPath is required.");
}
