import type {
  ProjectWorkforceConfig,
  ProviderOptionValue,
  WorkerConfig,
} from "../shared/types";

export declare const WORKER_SLUG_REGEX: RegExp;

export declare function slugify(input: string): string;
export declare function normalizeTeams(teams: readonly string[]): string[];
export declare function validateProviderOptions(
  input: Record<string, unknown>,
): Record<string, ProviderOptionValue>;
export declare function parseProviderOptionScalar(raw: string): ProviderOptionValue;
export declare function parseWorkerMarkdown(
  text: string,
  fallbackSlug?: string,
): WorkerConfig;
export declare function serializeWorkerMarkdown(value: WorkerConfig): string;
export declare function normalizeProjectWorkforceConfig(
  value: unknown,
): ProjectWorkforceConfig;
export declare function parseProjectWorkforce(text: string): ProjectWorkforceConfig;
export declare function serializeProjectWorkforce(value: ProjectWorkforceConfig): string;
