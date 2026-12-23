import {
  EngineerConfigSchema,
  type EngineerConfig,
} from "../shared/types";
import {
  parseEngineerMarkdown as parseCanonicalEngineerMarkdown,
  serializeEngineerMarkdown as serializeCanonicalEngineerMarkdown,
} from "./engineer-format.mjs";

export function serializeEngineerMarkdown(engineer: EngineerConfig): string {
  const validated = EngineerConfigSchema.parse(engineer);
  return serializeCanonicalEngineerMarkdown(validated);
}

export function parseEngineerMarkdown(content: string, fallbackSlug?: string): EngineerConfig {
  const parsed = parseCanonicalEngineerMarkdown(content, fallbackSlug);
  return EngineerConfigSchema.parse(parsed);
}
