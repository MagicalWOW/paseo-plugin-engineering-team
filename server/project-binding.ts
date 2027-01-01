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

export function isEnoent(error: unknown): boolean {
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
  try {
    return await fs.realpath(path.resolve(trimmed));
  } catch (error) {
    if (isEnoent(error)) return null;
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

async function assertSafeLstat(
  targetPath: string,
  kind: "dir" | "file",
  label: string,
  projectDir: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to access symlinked "${label}" ${kind === "dir" ? "directory" : "file"} in "${projectDir}".`,
      );
    }
    if (kind === "dir" ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(
        `Refusing to access "${label}" in "${projectDir}": path is not a ${kind === "dir" ? "directory" : "regular file"}.`,
      );
    }
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

/**
 * Reject symlinked `.paseo-factory` directories or `.paseo-factory/config.json` files
 * (and non-directory `.paseo-factory` / non-file `config.json`) so workforce config I/O
 * cannot escape the bound project directory.
 */
export async function assertSafeProjectWorkforceLocation(
  projectDir: string,
): Promise<{ factoryDir: string; configPath: string }> {
  const factoryDir = path.join(projectDir, ".paseo-factory");
  const configPath = path.join(factoryDir, "config.json");
  if (await assertSafeLstat(factoryDir, "dir", ".paseo-factory", projectDir)) {
    await assertSafeLstat(configPath, "file", ".paseo-factory/config.json", projectDir);
  }
  return { factoryDir, configPath };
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
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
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

/** Lookup a workspace via `workspaces.ref(id).refresh()` with paginated list fallback. */
export async function findWorkspaceById(
  paseo: PaseoApi,
  workspaceId: string,
  prefetched?: PaseoWorkspace | null,
): Promise<PaseoWorkspace | null> {
  if (prefetched && prefetched.id === workspaceId) return prefetched;
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    if (ws) return ws;
  } catch {
    // Fall back to paginated list.
  }
  try {
    const all = await listAllWorkspaces(paseo);
    return all.find((entry) => entry.id === workspaceId) ?? null;
  } catch {
    return null;
  }
}

function projectDisplayName(project: PaseoProject): string {
  return project.projectCustomName || project.projectDisplayName;
}

async function assertSafeProjectLocations(
  primaryPath: string,
  rootPath: string,
): Promise<void> {
  await assertSafeProjectWorkforceLocation(primaryPath);
  if (rootPath !== primaryPath) {
    await assertSafeProjectWorkforceLocation(rootPath);
  }
}

/**
 * Validate a requested `projectPath` against local `paseo.projects.list()`
 * (`projects[].projectRootPath`) or paginated registered `workspaceDirectory`
 * linked by `projectId`. Exact canonical matches only - no descendant/prefix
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

  const [canonicalRequested, { projects }] = await Promise.all([
    canonicalizeExistingPath(trimmed),
    paseo.projects.list(),
  ]);
  if (!canonicalRequested) {
    throw new Error(`Project path "${trimmed}" does not exist.`);
  }

  const projectsWithRoot = projects.filter((p) => Boolean(p.projectRootPath));
  const canonicalRoots = await Promise.all(
    projectsWithRoot.map((p) => canonicalizeCandidate(p.projectRootPath)),
  );
  const projectsById = new Map<string, { project: PaseoProject; canonicalRoot: string }>();

  for (let i = 0; i < projectsWithRoot.length; i += 1) {
    const project = projectsWithRoot[i]!;
    const canonicalRoot = canonicalRoots[i]!;
    projectsById.set(project.projectId, { project, canonicalRoot });
    if (canonicalRoot === canonicalRequested) {
      await assertSafeProjectWorkforceLocation(canonicalRequested);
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
  const candidateWs = workspaces.filter(
    (ws) => ws.projectId && ws.workspaceDirectory && projectsById.has(ws.projectId),
  );
  const canonicalWsDirs = await Promise.all(
    candidateWs.map((ws) => canonicalizeCandidate(ws.workspaceDirectory!)),
  );

  for (let i = 0; i < candidateWs.length; i += 1) {
    if (canonicalWsDirs[i] !== canonicalRequested) continue;
    const ws = candidateWs[i]!;
    const registeredProject = projectsById.get(ws.projectId!)!;
    await assertSafeProjectLocations(canonicalRequested, registeredProject.canonicalRoot);
    return {
      projectPath: canonicalRequested,
      projectRootPath: registeredProject.canonicalRoot,
      projectId: registeredProject.project.projectId,
      projectName: projectDisplayName(registeredProject.project),
      workspaceId: ws.id,
      workspaceName: ws.title || ws.name,
    };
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

  const [workspace, { projects }] = await Promise.all([
    findWorkspaceById(paseo, workspaceId, prefetchedWorkspace),
    paseo.projects.list(),
  ]);

  if (workspace?.id !== workspaceId) {
    throw new Error(`Workspace "${workspaceId}" is not registered.`);
  }

  let matchedProject: PaseoProject | null = null;
  let canonicalProjectRoot: string | null = null;

  if (workspace.projectId) {
    const byId = projects.find((project) => project.projectId === workspace.projectId);
    if (byId?.projectRootPath) {
      matchedProject = byId;
      canonicalProjectRoot = await canonicalizeCandidate(byId.projectRootPath);
    }
  } else if (workspace.projectRootPath) {
    // A supplied ID is authoritative. Only legacy workspaces without one can bind by path.
    const projectsWithRoot = projects.filter((p) => Boolean(p.projectRootPath));
    const [wsCanonicalRoot, ...projCanonicals] = await Promise.all([
      canonicalizeCandidate(workspace.projectRootPath),
      ...projectsWithRoot.map((p) => canonicalizeCandidate(p.projectRootPath)),
    ]);
    const matchIdx = projCanonicals.indexOf(wsCanonicalRoot);
    if (matchIdx !== -1) {
      matchedProject = projectsWithRoot[matchIdx]!;
      canonicalProjectRoot = wsCanonicalRoot;
    }
  }

  if (!matchedProject || !canonicalProjectRoot) {
    throw new Error(
      `Workspace "${workspaceId}" is not bound to a registered Paseo project.`,
    );
  }

  const [wsRootCheck, canonicalWorkspaceDir] = await Promise.all([
    workspace.projectId &&
    workspace.projectRootPath &&
    workspace.projectRootPath !== matchedProject.projectRootPath
      ? canonicalizeCandidate(workspace.projectRootPath)
      : Promise.resolve(null),
    workspace.workspaceDirectory
      ? canonicalizeExistingPath(workspace.workspaceDirectory)
      : Promise.resolve(null),
  ]);

  if (wsRootCheck !== null && wsRootCheck !== canonicalProjectRoot) {
    throw new Error(`Workspace "${workspaceId}" has a conflicting project root.`);
  }

  const targetPath = canonicalWorkspaceDir ?? canonicalProjectRoot;
  await assertSafeProjectLocations(targetPath, canonicalProjectRoot);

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

  if (workspaceId) return resolveBoundWorkspace(paseo, workspaceId);
  if (projectPath) return resolveBoundProjectPath(paseo, projectPath);
  throw new Error("Either workspaceId or projectPath is required.");
}
