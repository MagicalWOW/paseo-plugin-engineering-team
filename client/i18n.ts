import {
  defineTranslations,
  type PluginI18n,
  useTranslation,
} from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { en } from "./locales/en";
import { zhCN } from "./locales/zh-CN";

// i18next resolves zh-CN, zh-Hans, and zh-Hans-CN to "zh" automatically;
// registering only "zh" avoids 4x validation and duplicate catalog copies.
export const messages = defineTranslations({
  resources: {
    en,
    zh: zhCN,
  },
});

export type FactoryTranslator = ReturnType<typeof useTranslation<typeof en>>["t"];

const zeroArgCacheByLocale = new Map<string, Map<string, string>>();

function getLocaleZeroArgCache(locale: string): Map<string, string> {
  let cache = zeroArgCacheByLocale.get(locale);
  if (!cache) {
    if (zeroArgCacheByLocale.size >= 8) zeroArgCacheByLocale.clear();
    cache = new Map<string, string>();
    zeroArgCacheByLocale.set(locale, cache);
  }
  return cache;
}

export function useFactoryTranslation() {
  const { locale, t } = useTranslation(messages);
  const cachedT = useMemo<FactoryTranslator>(() => {
    const cache = getLocaleZeroArgCache(locale);
    return ((key: Parameters<FactoryTranslator>[0], ...args: unknown[]) => {
      if (args.length === 0) {
        const hit = cache.get(key);
        if (hit !== undefined) return hit;
        const value = (t as (k: string) => string)(key);
        cache.set(key, value);
        return value;
      }
      return (t as (k: string, ...a: unknown[]) => string)(key, ...args);
    }) as FactoryTranslator;
  }, [locale, t]);
  return { locale, t: cachedT };
}

let englishFlatCache: Map<string, string> | null = null;

function getEnglishFlat(): Map<string, string> {
  if (englishFlatCache) return englishFlatCache;
  const flat = new Map<string, string>();
  const walk = (obj: Record<string, unknown>, prefix: string) => {
    for (const [key, value] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${key}` : key;
      if (typeof value === "string") flat.set(full, value);
      else walk(value as Record<string, unknown>, full);
    }
  };
  walk(en, "");
  englishFlatCache = flat;
  return flat;
}

/**
 * Fallback English translator for pure helper functions called outside React
 * (e.g. unit tests) or mock client contexts without `client.i18n`.
 */
export const defaultEnglishT: FactoryTranslator = ((
  key: string,
  options?: Record<string, unknown>,
) => {
  const flat = getEnglishFlat();
  const count = typeof options?.count === "number" ? options.count : undefined;
  const template =
    (count !== undefined
      ? flat.get(count === 1 ? `${key}_one` : `${key}_other`)
      : undefined) ??
    flat.get(key) ??
    flat.get(`${key}_other`) ??
    key;
  if (!options) return template;
  return template.replace(
    /\{\{\s*([^},\s]+)(?:[^}]*)\}\}/g,
    (_match, name: string) =>
      options[name] === undefined ? "" : String(options[name]),
  );
}) as FactoryTranslator;

export function translateWithI18n(
  i18n: PluginI18n | undefined,
): FactoryTranslator {
  if (!i18n) return defaultEnglishT;
  return ((key: Parameters<FactoryTranslator>[0], ...args: unknown[]) =>
    (i18n.t as (m: typeof messages, k: string, ...a: unknown[]) => string)(
      messages,
      key,
      ...args,
    )) as FactoryTranslator;
}
