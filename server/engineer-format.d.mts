import type {
  EngineerConfig,
  ProjectTeamConfig,
  ProviderOptionValue,
} from "../shared/types";

export declare const ENGINEER_SLUG_REGEX: RegExp;

export declare function slugify(input: string): string;
export declare function normalizeGuilds(guilds: readonly string[]): string[];
export declare function validateProviderOptions(
  input: Record<string, unknown>,
): Record<string, ProviderOptionValue>;
export declare function parseProviderOptionScalar(raw: string): ProviderOptionValue;
export declare function parseEngineerMarkdown(
  text: string,
  fallbackSlug?: string,
): EngineerConfig;
export declare function serializeEngineerMarkdown(value: EngineerConfig): string;
export declare function normalizeProjectTeamConfig(
  value: unknown,
): ProjectTeamConfig;
export declare function parseProjectTeam(text: string): ProjectTeamConfig;
export declare function serializeProjectTeam(value: ProjectTeamConfig): string;
