import {
  WorkerConfigSchema,
  type WorkerConfig,
} from "../shared/types";
import {
  parseWorkerMarkdown as parseCanonicalWorkerMarkdown,
  serializeWorkerMarkdown as serializeCanonicalWorkerMarkdown,
} from "./worker-format.mjs";

export function serializeWorkerMarkdown(worker: WorkerConfig): string {
  const validated = WorkerConfigSchema.parse(worker);
  return serializeCanonicalWorkerMarkdown(validated);
}

export function parseWorkerMarkdown(content: string, fallbackSlug?: string): WorkerConfig {
  const parsed = parseCanonicalWorkerMarkdown(content, fallbackSlug);
  return WorkerConfigSchema.parse(parsed);
}
