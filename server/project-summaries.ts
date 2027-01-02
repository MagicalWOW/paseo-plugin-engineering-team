import * as fs from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  getDefaultProjectWorkerSlug,
  type ProjectWorkforceSummary,
} from "../shared/types";
import { canonicalizeExistingPath, type PaseoProject } from "./project-binding";
import { readProjectWorkforce } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];

const DEFAULT_SUMMARY_CONCURRENCY = 4;

const UNAVAILABLE_ERRNO_CODES = new Set([
  "EACCES",
  "EPERM",
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "EIO",
]);

function getErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;

  const safeLimit = Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_SUMMARY_CONCURRENCY;
  const concurrency = Math.max(1, Math.min(safeLimit, items.length));
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await run(items[currentIndex]!, currentIndex);
      }
    }),
  );
  return results;
}

async function summarizeProject(project: PaseoProject): Promise<ProjectWorkforceSummary> {
  const projectPath = project.projectRootPath ?? "";
  const make = (
    status: ProjectWorkforceSummary["status"],
    assignedCount: number | null = null,
    defaultSlug: string | null = null,
  ): ProjectWorkforceSummary => ({
    projectId: project.projectId,
    projectPath,
    assignedCount,
    defaultSlug,
    status,
  });

  if (!projectPath.trim()) return make("unavailable");

  let canonicalRoot: string | null = null;
  try {
    canonicalRoot = await canonicalizeExistingPath(projectPath);
    if (canonicalRoot && !(await fs.stat(canonicalRoot)).isDirectory()) {
      canonicalRoot = null;
    }
  } catch {
    canonicalRoot = null;
  }
  if (!canonicalRoot) return make("unavailable");

  try {
    const result = await readProjectWorkforce(canonicalRoot, undefined, { throwOnIoError: true });
    if (result.parseError) return make("invalid");
    return make(
      "ok",
      Object.keys(result.config.workers).length,
      getDefaultProjectWorkerSlug(result.config),
    );
  } catch (error) {
    const code = getErrorCode(error);
    return make(code && UNAVAILABLE_ERRNO_CODES.has(code) ? "unavailable" : "invalid");
  }
}

/**
 * Summarize `.paseo-factory/config.json` workforce assignments across all registered
 * Paseo projects with bounded parallelism and per-project error isolation.
 */
export async function listProjectSummaries(
  paseo: PaseoApi,
  options?: { concurrency?: number },
): Promise<ProjectWorkforceSummary[]> {
  const { projects } = await paseo.projects.list();
  return mapWithConcurrency(
    projects,
    options?.concurrency ?? DEFAULT_SUMMARY_CONCURRENCY,
    summarizeProject,
  );
}
