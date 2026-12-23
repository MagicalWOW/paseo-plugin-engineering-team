import * as fs from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  getDefaultProjectEngineerSlug,
  type ProjectTeamSummary,
} from "../shared/types";
import { canonicalizeExistingPath, type PaseoProject } from "./project-binding";
import { readProjectTeam } from "./storage";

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
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;

  const safeLimit = Number.isFinite(limit)
    ? Math.floor(limit)
    : DEFAULT_SUMMARY_CONCURRENCY;
  const concurrency = Math.max(1, Math.min(safeLimit, items.length));
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

async function summarizeProject(project: PaseoProject): Promise<ProjectTeamSummary> {
  const rawProjectPath = project.projectRootPath ?? "";
  if (!rawProjectPath.trim()) {
    return {
      projectId: project.projectId,
      projectPath: rawProjectPath,
      assignedCount: null,
      defaultSlug: null,
      status: "unavailable",
    };
  }

  let canonicalRoot: string | null = null;
  try {
    canonicalRoot = await canonicalizeExistingPath(rawProjectPath);
    if (canonicalRoot) {
      const rootStat = await fs.stat(canonicalRoot);
      if (!rootStat.isDirectory()) {
        canonicalRoot = null;
      }
    }
  } catch {
    canonicalRoot = null;
  }

  if (!canonicalRoot) {
    return {
      projectId: project.projectId,
      projectPath: rawProjectPath,
      assignedCount: null,
      defaultSlug: null,
      status: "unavailable",
    };
  }

  try {
    const result = await readProjectTeam(canonicalRoot, undefined, { throwOnIoError: true });
    if (result.parseError) {
      return {
        projectId: project.projectId,
        projectPath: rawProjectPath,
        assignedCount: null,
        defaultSlug: null,
        status: "invalid",
      };
    }

    return {
      projectId: project.projectId,
      projectPath: rawProjectPath,
      assignedCount: Object.keys(result.config.engineers).length,
      defaultSlug: getDefaultProjectEngineerSlug(result.config),
      status: "ok",
    };
  } catch (error) {
    const code = getErrorCode(error);
    return {
      projectId: project.projectId,
      projectPath: rawProjectPath,
      assignedCount: null,
      defaultSlug: null,
      status: code && UNAVAILABLE_ERRNO_CODES.has(code) ? "unavailable" : "invalid",
    };
  }
}

/**
 * Summarize `.paseo/engineers.json` team assignments across all registered
 * Paseo projects with bounded parallelism and per-project error isolation.
 */
export async function listProjectSummaries(
  paseo: PaseoApi,
  options?: { concurrency?: number },
): Promise<ProjectTeamSummary[]> {
  const { projects } = await paseo.projects.list();
  const concurrency = options?.concurrency ?? DEFAULT_SUMMARY_CONCURRENCY;
  return mapWithConcurrency(projects, concurrency, (project) => summarizeProject(project));
}
