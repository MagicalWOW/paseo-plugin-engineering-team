import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { defaultEnglishT, messages } from "../client/i18n.ts";
import { en } from "../client/locales/en.ts";
import { zhCN } from "../client/locales/zh-CN.ts";
import { registerTeamSlashCommands } from "../client/slash-commands.ts";
import {
  isPluginMessage,
  PluginTranslationRuntime,
} from "../node_modules/@getpaseo/plugin/dist/client/translations.js";
import {
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  ENGINEER_SLUG_REGEX,
  EngineerAgentMetadataSchema,
  engineerGuildSlugs,
  getDefaultProjectEngineerSlug,
  INITIAL_ENGINEER_METADATA_KEY,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
  normalizeGuilds,
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  RoutingTimelineDataSchema,
  slugify,
} from "../shared/types.ts";
import { makeEngineer } from "./helpers/mock-paseo.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const CJK_RE = /[\u4e00-\u9fff]/;

// Only syntax-literal CLI keyword hints may intentionally omit CJK in zh-CN.
const ZH_NON_CJK_ALLOWLIST = new Set(["slash.dream.hint"]);

// Technical/brand literals that legitimately remain identical across locales in rendered chrome.
const TECHNICAL_RENDER_ALLOWLIST = new Set([
  "Paseo",
  "Claude Sonnet",
  "SKILL.md",
  "memory.md",
  "decisions.md",
  "decisions-archive.md",
  ".paseo/engineers.json",
  "~/.paseo/paseo-engineers/engineers",
  "dev-1",
]);

function flattenResource(obj, prefix = "") {
  const out = new Map();
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out.set(full, value);
    } else {
      for (const entry of flattenResource(value, full)) {
        out.set(...entry);
      }
    }
  }
  return out;
}

function extractPlaceholders(template) {
  return [
    ...new Set([...template.matchAll(/\{\{-?\s*([^},\s]+)(?:[^}]*)\}\}/g)].map((m) => m[1])),
  ].sort();
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createLocaleRuntime(initialLocale = "en") {
  let locale = initialLocale;
  const listeners = new Set();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    runtime,
    setLocale(next) {
      locale = next;
      for (const listener of listeners) listener();
    },
    t(key, ...args) {
      return runtime.t(messages, key, ...args);
    },
    useTeamTranslation() {
      return {
        locale: runtime.locale,
        t: (key, ...args) => runtime.t(messages, key, ...args),
      };
    },
  };
}

function hostTag(name) {
  return { __tag: name };
}

function transpileAndLoad(relPath, stubs) {
  const fullPath = path.join(PLUGIN_ROOT, relPath);
  const source = readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (spec) => {
      if (spec in stubs) return stubs[spec];
      throw new Error(`Unexpected import in ${relPath}: ${spec}`);
    },
    mod.exports,
    mod,
  );
  return mod.exports;
}

function renderStaticTree(node) {
  if (node === null || node === undefined || typeof node === "boolean") return null;
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderStaticTree).filter((x) => x !== null);
  if (typeof node === "object" && typeof node.type === "function") {
    return renderStaticTree(node.type(node.props ?? {}));
  }
  if (typeof node === "object" && node.type) {
    const children =
      node.props?.children === undefined
        ? []
        : Array.isArray(node.props.children)
          ? node.props.children.map(renderStaticTree)
          : [renderStaticTree(node.props.children)];
    return { type: node.type.__tag ?? String(node.type), props: node.props ?? {}, children };
  }
  return node;
}

function collectTextSegments(tree, out = []) {
  if (tree === null || tree === undefined) return out;
  if (typeof tree === "string" || typeof tree === "number") {
    const s = String(tree).trim();
    if (s) out.push(s);
    return out;
  }
  if (Array.isArray(tree)) {
    for (const item of tree) collectTextSegments(item, out);
    return out;
  }
  if (typeof tree === "object") {
    for (const key of [
      "title",
      "label",
      "hint",
      "actionLabel",
      "placeholder",
      "accessibilityLabel",
      "emptyText",
      "value",
    ]) {
      if (typeof tree.props?.[key] === "string" && tree.props[key].trim()) {
        // Skip internal value keys like slugs/paths unless they are TextInput values.
        if (key === "value" && tree.type !== "TextInput") continue;
        out.push(tree.props[key].trim());
      }
    }
    if (Array.isArray(tree.props?.options)) {
      for (const opt of tree.props.options) {
        if (typeof opt?.label === "string" && opt.label.trim()) out.push(opt.label.trim());
        if (typeof opt?.description === "string" && opt.description.trim()) out.push(opt.description.trim());
      }
    }
    if (Array.isArray(tree.children)) {
      if (tree.type === "Text") {
        const joined = tree.children
          .map((c) => (typeof c === "string" || typeof c === "number" ? String(c) : collectText(c)))
          .join("")
          .trim();
        if (joined) out.push(joined);
      } else {
        for (const child of tree.children) collectTextSegments(child, out);
      }
    }
  }
  return out;
}

function collectText(tree) {
  return collectTextSegments(tree).join(" ");
}

function findNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (Array.isArray(tree.children)) {
    for (const child of tree.children) findNodes(child, predicate, out);
  }
  return out;
}

const simpleReact = {
  Fragment: Symbol("Fragment"),
  memo: (Comp) => Comp,
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), ...(children.length ? { children } : {}) },
  }),
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (v) => ({ current: v }),
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
};

const simpleJsxRuntime = {
  Fragment: simpleReact.Fragment,
  jsx: (type, props) => ({ type, props: props ?? {} }),
  jsxs: (type, props) => ({ type, props: props ?? {} }),
};

const simpleRN = {
  ActivityIndicator: hostTag("ActivityIndicator"),
  Platform: { OS: "web", select: (o) => o.web ?? o.default ?? o.ios },
  Pressable: hostTag("Pressable"),
  StyleSheet: { create: (o) => o, absoluteFillObject: {} },
  Switch: hostTag("Switch"),
  Text: hostTag("Text"),
  View: hostTag("View"),
};

const theme = {
  colors: {
    surface0: "#111",
    surface1: "#222",
    surface2: "#333",
    border: "#444",
    foreground: "#fff",
    foregroundMuted: "#aaa",
    accent: "#06f",
    accentForeground: "#fff",
    statusWarning: "#fa0",
    statusDanger: "#f33",
    statusSuccess: "#2c5",
  },
};

test("en and zh-CN catalogs have bidirectional key and placeholder parity, CJK translations, zero leaks, and clean fallbacks", () => {
  const enFlat = flattenResource(en);
  const zhFlat = flattenResource(zhCN);

  assert.ok(enFlat.size > 200, "Expected comprehensive English catalog");

  // Forward parity: every en key has a zh-CN translation (except en-only _one plural forms, which must have _other).
  for (const [key, value] of enFlat.entries()) {
    assert.ok(value.trim().length > 0, `Empty English value for "${key}"`);
    if (key.endsWith("_one")) {
      const otherKey = key.replace(/_one$/, "_other");
      assert.equal(enFlat.has(otherKey), true, `English plural "${key}" is missing matching "${otherKey}"`);
      continue;
    }
    assert.equal(zhFlat.has(key), true, `Missing zh-CN translation for "${key}"`);
    const zhValue = zhFlat.get(key);
    assert.ok(zhValue.trim().length > 0, `Empty zh-CN value for "${key}"`);
    assert.deepEqual(
      extractPlaceholders(zhValue),
      extractPlaceholders(value),
      `Placeholder mismatch between en and zh-CN for "${key}"`,
    );
    if (!ZH_NON_CJK_ALLOWLIST.has(key)) {
      assert.match(
        zhValue,
        CJK_RE,
        `zh-CN key "${key}" appears untranslated (no CJK characters): ${JSON.stringify(zhValue)}`,
      );
    }
  }

  // Reverse parity: no extra/stale keys in zh-CN that do not exist in en.
  for (const zhKey of zhFlat.keys()) {
    const pluralOther = zhKey.replace(/_(zero|one|two|few|many|other)$/, "_other");
    assert.equal(
      enFlat.has(zhKey) || enFlat.has(pluralOther),
      true,
      `Extra/stale zh-CN key "${zhKey}" has no corresponding English key`,
    );
  }

  // Group leaf keys by logical base key (stripping _one/_other plural suffixes).
  const baseKeys = new Map();
  for (const [key, template] of enFlat.entries()) {
    const isPlural = /_(zero|one|two|few|many|other)$/.test(key);
    const base = isPlural ? key.replace(/_(zero|one|two|few|many|other)$/, "") : key;
    const entry = baseKeys.get(base) ?? { isPlural: false, placeholders: new Set() };
    if (isPlural) entry.isPlural = true;
    for (const ph of extractPlaceholders(template)) entry.placeholders.add(ph);
    baseKeys.set(base, entry);
  }

  const i18n = createLocaleRuntime("en");
  try {
    // Exhaustively resolve every key across en, zh-CN, and fallback fr-FR, confirming placeholders actually render.
    for (const [baseKey, meta] of baseKeys.entries()) {
      const counts = meta.isPlural ? [1, 3] : [undefined];
      for (const count of counts) {
        const opts = {};
        for (const ph of meta.placeholders) {
          opts[ph] = ph === "count" ? (count ?? 2) : `SAMPLE_${ph}`;
        }
        if (count !== undefined) opts.count = count;
        const hasOpts = Object.keys(opts).length > 0;

        const results = {};
        for (const loc of ["en", "zh-CN", "fr-FR"]) {
          i18n.setLocale(loc);
          const resolved = hasOpts ? i18n.t(baseKey, opts) : i18n.t(baseKey);
          results[loc] = resolved;
          assert.equal(typeof resolved, "string", `Expected string for ${baseKey} (${loc})`);
          assert.ok(resolved.trim().length > 0, `Empty resolution for ${baseKey} (${loc})`);
          assert.notEqual(resolved, baseKey, `Raw key leaked for ${baseKey} (${loc})`);
          assert.doesNotMatch(resolved, /\{\{[^}]+\}\}/, `Unresolved interpolation in ${baseKey} (${loc}): ${resolved}`);
          assert.doesNotMatch(
            resolved,
            /\bundefined\b|\bNaN\b|\[object Object\]/,
            `Invalid interpolated value in ${baseKey} (${loc}): ${resolved}`,
          );
          for (const [ph, sampleVal] of Object.entries(opts)) {
            if (ph === "count" && !enFlat.get(`${baseKey}_other`)?.includes("{{count}}")) continue;
            assert.equal(
              resolved.includes(String(sampleVal)),
              true,
              `Interpolated value for "{{${ph}}}" missing from ${baseKey} (${loc}): ${resolved}`,
            );
          }
        }

        assert.equal(results["fr-FR"], results.en, `Fallback locale fr-FR should match en for "${baseKey}"`);
        if (!ZH_NON_CJK_ALLOWLIST.has(baseKey)) {
          assert.notEqual(results["zh-CN"], results.en, `zh-CN should localize "${baseKey}" rather than matching en`);
          assert.match(results["zh-CN"], CJK_RE, `zh-CN output for "${baseKey}" should contain CJK`);
        }
      }
    }

    // Verify locale variants resolve consistently.
    const enNav = (i18n.setLocale("en"), i18n.t("nav.engineeringTeam"));
    const zhNav = (i18n.setLocale("zh-CN"), i18n.t("nav.engineeringTeam"));
    assert.notEqual(zhNav, enNav);

    for (const enLocale of ["en", "en-US", "en-GB"]) {
      i18n.setLocale(enLocale);
      assert.equal(i18n.t("nav.engineeringTeam"), enNav, `Expected English for ${enLocale}`);
    }
    for (const zhLocale of ["zh", "zh-CN", "zh-Hans", "zh-Hans-CN"]) {
      i18n.setLocale(zhLocale);
      assert.equal(i18n.t("nav.engineeringTeam"), zhNav, `Expected Simplified Chinese for ${zhLocale}`);
      const toast = i18n.t("workspacePanel.notifiedGuildToast", { count: 2, guild: "Platform Ops" });
      assert.match(toast, /Platform Ops/);
      assert.match(toast, CJK_RE);
    }
    for (const fallbackLocale of ["de-DE", "fr-FR", "ja-JP", ""]) {
      i18n.setLocale(fallbackLocale);
      assert.equal(i18n.t("nav.engineeringTeam"), enNav, `Expected English fallback for "${fallbackLocale}"`);
    }
  } finally {
    i18n.runtime.dispose();
  }
});

test("index.client.tsx, real workspace-header-team.tsx, and slash commands register PluginMessage labels that switch live", async () => {
  const i18n = createLocaleRuntime("en");
  // Keep defaultEnglishT strictly English (matching production) so accidental defaultEnglishT usage in UI fails zh-CN assertions.
  const i18nStub = {
    messages,
    defaultEnglishT,
    useTeamTranslation: () => i18n.useTeamTranslation(),
  };
  const recorded = {
    screens: [],
    settings: [],
    sidebar: [],
    panels: [],
    pills: [],
    commands: [],
    headerButtons: [],
    slashCommands: [],
  };
  const toasts = [];

  try {
    const teamUi = transpileAndLoad("client/team-ui.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": { Icon: hostTag("Icon"), TextInput: hostTag("TextInput") },
      "./i18n": i18nStub,
    });

    const { registerWorkspaceTeamHeaderButtons } = transpileAndLoad("client/workspace-header-team.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client": {
        useWorkspaceLayout: () => ({ open: () => {}, get: () => ({ panes: [], tabs: [] }) }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        ScrollView: hostTag("ScrollView"),
        useToast: () => ({
          show: (msg, opts) => toasts.push({ level: "show", msg, opts }),
          error: (msg) => toasts.push({ level: "error", msg }),
        }),
      },
      "./host-data": {
        getErrorMessage: (e) => (e instanceof Error ? e.message : String(e)),
        useMessageGuild: () => ({
          isPending: false,
          mutateAsync: async () => ({ deliveries: [{ agentId: "a1" }, { agentId: "a2" }], warnings: [] }),
        }),
        useStartOrMessageEngineer: () => ({
          isPending: false,
          mutateAsync: async () => ({ action: "started", engineerName: "Aria Vance", agentId: "a1" }),
        }),
        useWorkspaceTeam: () => ({
          data: {
            workspaceId: "ws_1",
            projectPath: "/repo",
            projectName: "Field Notes",
            assigned: [
              {
                engineer: makeEngineer({ slug: "aria", name: "Aria Vance", guilds: ["Platform Ops"] }),
                projectInstructions: "Check public API changes against docs/.",
                activeInstances: [],
              },
            ],
            guilds: [{ name: "Platform Ops", slug: "platform-ops", engineerSlugs: ["aria"], activeCount: 1 }],
          },
          isLoading: false,
          error: null,
        }),
        withTeamSyncHub: (_hub, Comp) => Comp,
      },
      "./i18n": i18nStub,
      "./team-ui": teamUi,
    });

    const client = {
      i18n: i18n.runtime,
      paseo: {
        workspaces: {
          subscribe: () => () => {},
          list: async () => ({
            entries: [{ id: "ws_1", archivingAt: null, background: false }],
            pageInfo: { hasMore: false },
          }),
        },
      },
      async rpc() {
        return {
          engineers: [
            makeEngineer({ slug: "dev", name: "Principal Dev", goal: "Keep latency under 50ms", guilds: ["Platform Ops"] }),
            makeEngineer({ slug: "qa", name: "QA Lead", goal: "", guilds: [] }),
          ],
          storageDir: "/tmp/engineers",
        };
      },
      addScreen: (spec) => { recorded.screens.push(spec); return () => {}; },
      addSettingsScreen: (spec) => { recorded.settings.push(spec); return () => {}; },
      addSidebarHeaderItem: (spec) => { recorded.sidebar.push(spec); return () => {}; },
      addWorkspacePanel: (spec) => { recorded.panels.push(spec); return () => {}; },
      addNewWorkspaceItem: () => () => {},
      addComposerItem: () => () => {},
      addComposerPillItem: (spec) => { recorded.pills.push(spec); return () => {}; },
      addTimelineRenderer: () => () => {},
      addCommandCenterItem: (spec) => { recorded.commands.push(spec); return () => {}; },
      addHeaderButton: (spec) => {
        recorded.headerButtons.push(spec);
        return { update: () => {}, remove: () => {} };
      },
      addSlashCommand: (spec) => {
        recorded.slashCommands.push(spec);
        return () => {};
      },
      openScreen: () => {},
    };

    const { default: contribute } = transpileAndLoad("index.client.tsx", {
      "react/jsx-runtime": simpleJsxRuntime,
      "@getpaseo/plugin/client/ui": {
        SettingsAction: hostTag("SettingsAction"),
        SettingsCard: hostTag("SettingsCard"),
        SettingsSection: hostTag("SettingsSection"),
        SidebarRow: hostTag("SidebarRow"),
      },
      "./client/composer-engineer-picker": { createComposerEngineerPicker: () => () => null },
      "./client/context-drift-notice": { createContextDriftPill: () => () => null },
      "./client/host-data": {
        createTeamSyncHub: () => ({ subscribe: () => () => {}, dispose: () => {} }),
        withTeamSyncHub: (_hub, Comp) => Comp,
      },
      "./client/i18n": i18nStub,
      "./client/project-context-store": { NewWorkspaceProjectTracker: () => null },
      "./client/routing-timeline-item": { createRoutingTimelineItem: () => () => null },
      "./client/slash-commands": { registerTeamSlashCommands },
      "./client/team-composer-pill": { createTeamComposerPill: () => () => null },
      "./client/team-screen": { TeamScreen: () => null },
      "./client/team-workspace-panel": { TeamWorkspacePanel: () => null },
      "./client/workspace-header-team": { registerWorkspaceTeamHeaderButtons },
      "./shared/types": {
        ROUTING_TIMELINE_KIND,
        ROUTING_TIMELINE_VERSION,
        RoutingTimelineDataSchema,
      },
    });

    const dispose = contribute(client);
    await flushAsync();

    assert.equal(recorded.headerButtons.length, 1, "Real workspace-header-team.tsx should register header button");

    // Every static host-rendered label must be a live PluginMessage, not a frozen string.
    const staticPluginMessages = [
      ["screen.title", recorded.screens[0].title],
      ["settings.title", recorded.settings[0].title],
      ["sidebar.title", recorded.sidebar[0].title],
      ["panel.title", recorded.panels[0].title],
      ["pill.team.title", recorded.pills[0].title],
      ["pill.drift.title", recorded.pills[1].title],
      ["command.openTeam.title", recorded.commands[0].title],
      ["command.openWorkspaceTeam.title", recorded.commands[1].title],
      ["headerButton.title", recorded.headerButtons[0].button.title],
      ["headerButton.label", recorded.headerButtons[0].button.label],
    ];
    for (const cmdName of ["engineer", "guild", "dream", "learn"]) {
      const cmd = recorded.slashCommands.find((c) => c.name === cmdName);
      assert.ok(cmd, `Expected static slash command /${cmdName}`);
      staticPluginMessages.push([`slash.${cmdName}.description`, cmd.description]);
      staticPluginMessages.push([`slash.${cmdName}.argumentHint`, cmd.argumentHint]);
    }

    for (const [labelName, msg] of staticPluginMessages) {
      assert.equal(
        isPluginMessage(msg),
        true,
        `${labelName} must be a PluginMessage so Paseo updates it live on language change`,
      );
      const enVal = i18n.runtime.resolve(msg, "en");
      const frVal = i18n.runtime.resolve(msg, "fr-FR");
      const zhVal = i18n.runtime.resolve(msg, "zh-CN");
      const zhHansVal = i18n.runtime.resolve(msg, "zh-Hans-CN");
      assert.ok(enVal.trim().length > 0, `Empty en resolution for ${labelName}`);
      assert.equal(frVal, enVal, `Fallback fr-FR should match en for ${labelName}`);
      assert.equal(zhHansVal, zhVal, `zh-Hans-CN should match zh-CN for ${labelName}`);
      if (labelName !== "slash.dream.argumentHint") {
        assert.notEqual(zhVal, enVal, `${labelName} should translate in zh-CN`);
        assert.match(zhVal, CJK_RE, `${labelName} should contain CJK in zh-CN`);
      }
    }

    // Real SettingsScreen switches live between en, zh-CN, and fr-FR.
    const SettingsScreen = recorded.settings[0].Component;
    i18n.setLocale("en");
    const settingsEn = collectText(renderStaticTree({ type: SettingsScreen, props: {} }));
    i18n.setLocale("zh-CN");
    const settingsZh = collectText(renderStaticTree({ type: SettingsScreen, props: {} }));
    i18n.setLocale("fr-FR");
    const settingsFr = collectText(renderStaticTree({ type: SettingsScreen, props: {} }));
    assert.notEqual(settingsZh, settingsEn);
    assert.match(settingsZh, CJK_RE);
    assert.equal(settingsFr, settingsEn);

    // Real WorkspaceTeamHeaderPopover switches live, preserves user-authored names, and emits localized toasts.
    const HeaderPopover = recorded.headerButtons[0].button.behavior.Content;
    i18n.setLocale("en");
    const headerPopEn = renderStaticTree({
      type: HeaderPopover,
      props: { theme, layout: { compact: false, platform: "web" }, workspaceId: "ws_1", close: () => {} },
    });
    const headerTextEn = collectText(headerPopEn);
    assert.match(headerTextEn, /Aria Vance/);
    assert.match(headerTextEn, /Platform Ops/);
    assert.match(headerTextEn, /Field Notes/);

    i18n.setLocale("zh-CN");
    const headerPopZh = renderStaticTree({
      type: HeaderPopover,
      props: { theme, layout: { compact: false, platform: "web" }, workspaceId: "ws_1", close: () => {} },
    });
    const headerTextZh = collectText(headerPopZh);
    assert.notEqual(headerTextZh, headerTextEn);
    assert.match(headerTextZh, CJK_RE);
    assert.match(headerTextZh, /Aria Vance/, "User-authored Engineer name must stay verbatim in zh-CN");
    assert.match(headerTextZh, /Platform Ops/, "User-authored guild name must stay verbatim in zh-CN");
    assert.match(headerTextZh, /Field Notes/, "Project name must stay verbatim in zh-CN");

    // Trigger start button inside header popover to verify localized toast keeps Engineer name verbatim.
    const startBtn = findNodes(
      headerPopZh,
      (n) =>
        n.type === "Pressable" &&
        typeof n.props?.onPress === "function" &&
        collectText(n).includes(i18n.t("common.start")),
    )[0];
    assert.ok(startBtn, "Expected localized Start button in header popover");
    await startBtn.props.onPress();
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].msg, CJK_RE, "Toast chrome should be localized in zh-CN");
    assert.match(toasts[0].msg, /Aria Vance/, "Toast should preserve Engineer name verbatim");

    await dispose();
  } finally {
    i18n.runtime.dispose();
  }
});

test("all core UI surfaces and slash commands switch live across en, zh-CN, and fallback without English chrome leaks while preserving user-authored text", async () => {
  const i18n = createLocaleRuntime("zh-CN");
  // Strictly English fallback matching production client/i18n.ts.
  const i18nStub = {
    messages,
    defaultEnglishT,
    useTeamTranslation: () => i18n.useTeamTranslation(),
  };

  const USER_ENGINEER_NAME = "Aria Vance";
  const USER_ENGINEER_HANDLE = "@aria-vance";
  const USER_ENGINEER_GOAL = "Keep API latency under 50ms";
  const USER_GUILD_NAME = "Platform Ops";
  const USER_PROJECT_NAME = "Field Notes";
  const USER_PROJECT_PATH = "/repos/field-notes";
  const USER_PROJECT_INSTRUCTIONS = "Check public API changes against docs/.";
  const USER_SKILL_ID = "offline-search-checklist";
  const USER_SKILL_DESC = "Verify offline cache fallback before shipping";

  try {
    const teamUi = transpileAndLoad("client/team-ui.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": { Icon: hostTag("Icon"), TextInput: hostTag("TextInput") },
      "./i18n": i18nStub,
    });

    const teamDialog = transpileAndLoad("client/team-dialog.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        Modal: hostTag("Modal"),
        ScrollView: hostTag("ScrollView"),
      },
      "./i18n": i18nStub,
    });

    // Helper: render a surface in en, zh-CN, and fr-FR; assert live switch, fallback, no untranslated English chrome leaks, and verbatim user data.
    function assertLiveSurfaceSwitch(label, renderFn, verbatimUserStrings, options = {}) {
      i18n.setLocale("en");
      const enSegs = collectTextSegments(renderFn());
      i18n.setLocale("zh-CN");
      const zhSegs = collectTextSegments(renderFn());
      i18n.setLocale("fr-FR");
      const frSegs = collectTextSegments(renderFn());

      const enText = enSegs.join(" ");
      const zhText = zhSegs.join(" ");
      const frText = frSegs.join(" ");

      assert.ok(enText.trim().length > 0, `${label}: empty en render`);
      assert.notEqual(zhText, enText, `${label}: zh-CN render must differ from en`);
      assert.match(zhText, CJK_RE, `${label}: zh-CN render must contain CJK chrome`);
      if (options.normalizeDateSegments) {
        const stripDates = (segs) => segs.filter((s) => !/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(s)).join(" ");
        assert.equal(stripDates(frSegs), stripDates(enSegs), `${label}: unsupported locale fr-FR must fall back to en`);
      } else {
        assert.equal(frText, enText, `${label}: unsupported locale fr-FR must fall back to en`);
      }

      // Catch untranslated English chrome leaking verbatim into zh-CN (multi-word English phrases not belonging to user fixtures or technical literals).
      const zhSet = new Set(zhSegs);
      const leakedEnglishChrome = enSegs.filter((seg) => {
        if (!zhSet.has(seg)) return false;
        if (CJK_RE.test(seg)) return false;
        if (!/[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(seg)) return false;
        if (TECHNICAL_RENDER_ALLOWLIST.has(seg)) return false;
        if (verbatimUserStrings.some((u) => seg.includes(u) || u.includes(seg))) return false;
        return true;
      });
      assert.deepEqual(
        leakedEnglishChrome,
        [],
        `${label}: found untranslated English chrome segments in zh-CN: ${JSON.stringify(leakedEnglishChrome)}`,
      );

      for (const userText of verbatimUserStrings) {
        assert.equal(enText.includes(userText), true, `${label} (en): missing user text "${userText}"`);
        assert.equal(zhText.includes(userText), true, `${label} (zh-CN): user text "${userText}" was altered or dropped`);
      }
      return { enText, zhText };
    }

    // 1. Routing timeline card.
    const { createRoutingTimelineItem } = transpileAndLoad("client/routing-timeline-item.tsx", {
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client": { useAgent: () => "ws_1" },
      "@getpaseo/plugin/client/ui": { Icon: hostTag("Icon"), useToast: () => ({ error: () => {} }) },
      "./i18n": i18nStub,
    });
    const RoutingItem = createRoutingTimelineItem({ workspaceLayout: () => ({ open: () => {} }) });
    assertLiveSurfaceSwitch(
      "RoutingTimelineItem",
      () =>
        renderStaticTree({
          type: RoutingItem,
          props: {
            agentId: "a1",
            theme,
            layout: { compact: false, platform: "web" },
            item: {
              type: "plugin",
              kind: ROUTING_TIMELINE_KIND,
              version: ROUTING_TIMELINE_VERSION,
              data: {
                source: "mention",
                summary: `Started ${USER_ENGINEER_NAME} (${USER_ENGINEER_HANDLE})`,
                deliveries: [
                  {
                    targetType: "engineer",
                    targetHandle: USER_ENGINEER_HANDLE,
                    engineerSlug: "aria-vance",
                    engineerName: USER_ENGINEER_NAME,
                    agentId: "a_aria",
                    action: "started",
                  },
                ],
                warnings: [],
              },
            },
          },
        }),
      [USER_ENGINEER_NAME, USER_ENGINEER_HANDLE],
    );

    // 2. Context drift pill.
    const { createContextDriftPill } = transpileAndLoad("client/context-drift-notice.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "@getpaseo/plugin/client": {
        useAgent: () => ({ status: "idle", lastActivityAt: "2026-01-01", engineerSlug: "aria-vance" }),
        useWorkspaceLayout: () => ({ open: () => {} }),
      },
      "@getpaseo/plugin/client/ui": {
        ComposerPill: hostTag("ComposerPill"),
        useToast: () => ({ error: () => {} }),
      },
      "../shared/types": { ENGINEER_LABEL_KEY, ENGINEER_METADATA_KEY, EngineerAgentMetadataSchema },
      "./host-data": {
        useStartOrMessageEngineer: () => ({ isPending: false, mutateAsync: async () => ({ agentId: "a2" }) }),
        withTeamSyncHub: (_hub, Comp) => Comp,
      },
      "./i18n": i18nStub,
      "./knowledge-data": {
        getErrorMessage: String,
        useContextDrift: () => ({ data: { engineerSlug: "aria-vance", stale: true }, refetch: async () => {} }),
      },
    });
    const DriftPill = createContextDriftPill({});
    assertLiveSurfaceSwitch(
      "ContextDriftPill",
      () =>
        renderStaticTree({
          type: DriftPill,
          props: { host: { id: "h1" }, workspaceId: "ws_1", agentId: "a1" },
        }),
      [],
    );

    // 3. Mobile New Workspace Engineer picker.
    const { NewWorkspaceProjectTracker } = transpileAndLoad("client/project-context-store.tsx", {
      react: { ...simpleReact, useSyncExternalStore: () => ({ hostId: null, projectId: null, mountToken: 0 }) },
      "react/jsx-runtime": simpleJsxRuntime,
      "@getpaseo/plugin/client": {
        useNewWorkspace: () => ({
          host: { id: "h1" },
          project: { id: "p1" },
          metadata: {},
          setMetadata: async () => {},
        }),
      },
      "@getpaseo/plugin/client/ui": { Select: hostTag("Select") },
      "../shared/types": { getDefaultProjectEngineerSlug, INITIAL_ENGINEER_METADATA_KEY },
      "./host-data": {
        useProjectsList: () => ({ data: [{ id: "p1", path: USER_PROJECT_PATH }] }),
        useProjectTeam: () => ({ data: { config: { version: 1, engineers: { "aria-vance": { default: true } } } } }),
        useEngineersList: () => ({
          data: { engineers: [makeEngineer({ slug: "aria-vance", name: USER_ENGINEER_NAME })] },
        }),
      },
      "./i18n": i18nStub,
    });
    assertLiveSurfaceSwitch(
      "NewWorkspaceProjectTracker",
      () => renderStaticTree({ type: NewWorkspaceProjectTracker, props: { layout: { compact: true } } }),
      [USER_ENGINEER_NAME, USER_ENGINEER_HANDLE],
    );

    // 4. Composer pill + popover.
    const { createTeamComposerPill } = transpileAndLoad("client/team-composer-pill.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client": { useWorkspaceLayout: () => ({ get: () => ({ panes: [], tabs: [] }) }) },
      "@getpaseo/plugin/client/ui": {
        ComposerPill: hostTag("ComposerPill"),
        Icon: hostTag("Icon"),
        ScrollView: hostTag("ScrollView"),
        useToast: () => ({ error: () => {} }),
      },
      "../shared/types": { engineerGuildSlugs },
      "./host-data": {
        getErrorMessage: (e) => (e instanceof Error ? e.message : String(e)),
        useStartOrMessageEngineer: () => ({ isPending: false, mutateAsync: async () => ({ agentId: "a1" }) }),
        useWorkspaceTeam: () => ({
          data: {
            workspaceId: "ws_1",
            projectPath: USER_PROJECT_PATH,
            assigned: [
              {
                engineer: makeEngineer({ slug: "aria-vance", name: USER_ENGINEER_NAME, guilds: [USER_GUILD_NAME] }),
                projectInstructions: USER_PROJECT_INSTRUCTIONS,
                activeInstances: [],
              },
            ],
            guilds: [{ name: USER_GUILD_NAME, slug: "platform-ops", engineerSlugs: ["aria-vance"], activeCount: 0 }],
          },
          isLoading: false,
          error: null,
        }),
        withTeamSyncHub: (_hub, Comp) => Comp,
      },
      "./i18n": i18nStub,
      "./team-ui": teamUi,
    });
    const PillComp = createTeamComposerPill({}, {});
    assertLiveSurfaceSwitch(
      "TeamComposerPill + Popover",
      () => {
        let PopoverComp = null;
        const pillTree = renderStaticTree({
          type: PillComp,
          props: { workspaceId: "ws_1", openPopover: (Comp) => { PopoverComp = Comp; } },
        });
        pillTree.props.onPress();
        return [
          pillTree,
          renderStaticTree({
            type: PopoverComp,
            props: {
              theme,
              layout: { compact: false, platform: "web" },
              workspaceId: "ws_1",
              agentId: "a1",
              close: () => {},
              openScreen: () => {},
            },
          }),
        ];
      },
      [USER_ENGINEER_NAME, USER_GUILD_NAME],
    );

    // 5. TeamScreen main view.
    const { TeamScreen } = transpileAndLoad("client/team-screen.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        Modal: hostTag("Modal"),
        ProviderIcon: hostTag("ProviderIcon"),
        ScrollView: hostTag("ScrollView"),
        SettingsSection: hostTag("SettingsSection"),
        TextInput: hostTag("TextInput"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "../shared/types": { buildDuplicateEngineer: (e) => e, normalizeGuilds, slugify },
      "./dream-settings": { DreamSettingsCard: hostTag("DreamSettingsCard") },
      "./engineer-editor": { EngineerEditorModal: hostTag("EngineerEditorModal") },
      "./host-data": {
        getErrorMessage: String,
        resolveEngineerModelSummary: () => ({ label: "Claude Sonnet", provider: "claude" }),
        useAgentProfiles: () => ({ data: [] }),
        useDeleteEngineer: () => ({ isPending: false, mutateAsync: async () => {} }),
        useEngineersList: () => ({
          data: {
            engineers: [
              makeEngineer({
                slug: "aria-vance",
                name: USER_ENGINEER_NAME,
                goal: USER_ENGINEER_GOAL,
                guilds: [USER_GUILD_NAME],
              }),
            ],
            storageDir: "~/.paseo/paseo-engineers/engineers",
          },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useProjectsList: () => ({ data: [] }),
      },
      "./i18n": i18nStub,
      "./knowledge-manager": { KnowledgeManager: hostTag("KnowledgeManager") },
      "./project-assignments": {
        ProjectAssignmentEditor: hostTag("ProjectAssignmentEditor"),
        ProjectAssignmentsList: hostTag("ProjectAssignmentsList"),
      },
      "./team-dialog": { shouldUseWideTeamDialog: () => true },
      "./team-ui": teamUi,
    });
    assertLiveSurfaceSwitch(
      "TeamScreen",
      () =>
        renderStaticTree({
          type: TeamScreen,
          props: {
            theme,
            host: { id: "h1", label: "dev-1" },
            layout: { compact: false, platform: "web" },
            params: {},
            openScreen: () => {},
          },
        }),
      [USER_ENGINEER_NAME, USER_ENGINEER_HANDLE, USER_ENGINEER_GOAL, USER_GUILD_NAME],
    );

    // 6. EngineerEditorModal (real editor form).
    const { EngineerEditorModal } = transpileAndLoad("client/engineer-editor.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        SettingsAction: hostTag("SettingsAction"),
        SettingsCard: hostTag("SettingsCard"),
        SettingsRow: hostTag("SettingsRow"),
        SettingsSection: hostTag("SettingsSection"),
        SettingsSelect: hostTag("SettingsSelect"),
        SettingsSwitch: hostTag("SettingsSwitch"),
        TextInput: hostTag("TextInput"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "../shared/types": {
        ENGINEER_SLUG_REGEX,
        isGlobalMemoryEnabled,
        isGlobalSkillsEnabled,
        normalizeGuilds,
        slugify,
      },
      "./host-data": {
        EMPTY_SELECT_VALUE: "__none__",
        ensureOptionPresent: (opts) => opts,
        formatAgentProfileOptionLabel: (p) => p.name,
        getErrorMessage: String,
        useAgentProfiles: () => ({ data: [], isLoading: false }),
        useAvailableProviders: () => ({ data: ["claude"], isLoading: false }),
        useProviderControls: () => ({ data: { controls: [] }, isLoading: false }),
        useProviderModels: () => ({ data: [], isLoading: false }),
        useProviderModes: () => ({ data: [], isLoading: false }),
        useSaveEngineer: () => ({ isPending: false, mutateAsync: async () => {} }),
      },
      "./i18n": i18nStub,
      "./knowledge-manager": { KnowledgeManagerDialog: hostTag("KnowledgeManagerDialog") },
      "./team-dialog": teamDialog,
      "./team-ui": teamUi,
    });
    const USER_JOB_DESC = "Own backend reliability and latency budgets.";
    const USER_WHEN_TO_CALL = "When debugging regressions or reviewing APIs.";
    const USER_WHAT_NOT = "Never bypass tests or commit secrets.";
    assertLiveSurfaceSwitch(
      "EngineerEditorModal",
      () =>
        renderStaticTree({
          type: EngineerEditorModal,
          props: {
            open: true,
            onOpenChange: () => {},
            engineer: makeEngineer({
              slug: "aria-vance",
              name: USER_ENGINEER_NAME,
              goal: USER_ENGINEER_GOAL,
              jobDescription: USER_JOB_DESC,
              whenToCall: USER_WHEN_TO_CALL,
              whatNotToDo: USER_WHAT_NOT,
              guilds: [USER_GUILD_NAME],
            }),
            existingGuilds: [USER_GUILD_NAME],
            existingSlugs: ["aria-vance"],
            hostId: "h1",
            theme,
            compact: false,
            platform: "web",
          },
        }),
      [USER_ENGINEER_NAME, USER_ENGINEER_GOAL, USER_JOB_DESC, USER_WHEN_TO_CALL, USER_WHAT_NOT, USER_GUILD_NAME],
    );

    // 7. ProjectAssignmentsList & ProjectAssignmentEditor.
    const projectAssignments = transpileAndLoad("client/project-assignments.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client": {
        useProjects: () => [{ id: "p1", name: USER_PROJECT_NAME, path: USER_PROJECT_PATH }],
      },
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        ProjectIcon: hostTag("ProjectIcon"),
        SettingsCard: hostTag("SettingsCard"),
        ScrollView: hostTag("ScrollView"),
        SettingsSwitch: hostTag("SettingsSwitch"),
        TextInput: hostTag("TextInput"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "../shared/types": {
        isGlobalMemoryIncluded,
        isProjectMemoryEnabled,
        isProjectSkillsEnabled,
      },
      "./host-data": {
        getErrorMessage: String,
        useEngineersList: () => ({
          data: {
            engineers: [
              makeEngineer({
                slug: "aria-vance",
                name: USER_ENGINEER_NAME,
                goal: USER_ENGINEER_GOAL,
                guilds: [USER_GUILD_NAME],
              }),
            ],
          },
          isLoading: false,
          error: null,
        }),
        useProjectsList: () => ({
          data: [{ id: "p1", name: USER_PROJECT_NAME, path: USER_PROJECT_PATH }],
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useProjectSummaries: () => ({
          data: {
            summaries: [
              {
                projectPath: USER_PROJECT_PATH,
                assignedSlugs: ["aria-vance"],
                defaultSlug: "aria-vance",
                parseError: null,
              },
            ],
          },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useProjectTeam: () => ({
          data: {
            projectPath: USER_PROJECT_PATH,
            config: {
              version: 1,
              engineers: {
                "aria-vance": {
                  default: true,
                  instructions: USER_PROJECT_INSTRUCTIONS,
                },
              },
            },
            parseError: null,
          },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useSaveProjectTeam: () => ({ isPending: false, mutateAsync: async () => {} }),
      },
      "./i18n": i18nStub,
      "./knowledge-manager": { KnowledgeManagerDialog: hostTag("KnowledgeManagerDialog") },
      "./team-dialog": teamDialog,
      "./team-ui": teamUi,
    });
    assertLiveSurfaceSwitch(
      "ProjectAssignmentsList",
      () =>
        renderStaticTree({
          type: projectAssignments.ProjectAssignmentsList,
          props: {
            host: { id: "h1", label: "dev-1" },
            theme,
            layout: { compact: false, platform: "web" },
            onSelectProject: () => {},
          },
        }),
      [USER_PROJECT_NAME, USER_PROJECT_PATH, USER_ENGINEER_NAME],
    );
    assertLiveSurfaceSwitch(
      "ProjectAssignmentEditor",
      () =>
        renderStaticTree({
          type: projectAssignments.ProjectAssignmentEditor,
          props: {
            host: { id: "h1", label: "dev-1" },
            projectPath: USER_PROJECT_PATH,
            theme,
            layout: { compact: false, platform: "web" },
            onClose: () => {},
            onCreateEngineer: () => {},
          },
        }),
      [USER_PROJECT_NAME, USER_ENGINEER_NAME, USER_ENGINEER_HANDLE],
    );

    // 8. KnowledgeManager & JournalView.
    const { JournalView } = transpileAndLoad("client/journal-view.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client": { useRpc: () => async () => ({ entries: [] }) },
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "../shared/rpc": { journalListRpc: {} },
      "./i18n": i18nStub,
      "./knowledge-data": {
        formatKnowledgeFileLabel: (f) => f.id ?? f.kind ?? "memory.md",
        getErrorMessage: String,
        knowledgeTargetSignature: () => "shared",
        normalizeKnowledgeTarget: (target) => target,
        useJournalEntry: () => ({ data: null, isLoading: false, error: null }),
        useJournalList: () => ({
          data: {
            entries: [
              {
                id: "j_1",
                at: "2026-12-27T09:00:00Z",
                source: "dream",
                actor: "aria-vance",
                agentId: "agent_12345678",
                undoneAt: null,
                canUndo: true,
                files: [{ kind: "skill", id: USER_SKILL_ID }],
              },
            ],
            nextCursor: null,
          },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useJournalUndo: () => ({ isPending: false, mutateAsync: async () => {} }),
      },
      "./team-ui": teamUi,
    });
    assertLiveSurfaceSwitch(
      "JournalView",
      () =>
        renderStaticTree({
          type: JournalView,
          props: {
            hostId: "h1",
            target: { scope: "shared" },
            theme,
            compact: false,
            active: true,
          },
        }),
      [USER_SKILL_ID, "agent_12"],
      { normalizeDateSegments: true },
    );

    const { KnowledgeManager } = transpileAndLoad("client/knowledge-manager.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        Markdown: hostTag("Markdown"),
        TextInput: hostTag("TextInput"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "./i18n": i18nStub,
      "./journal-view": { JournalView },
      "./knowledge-data": {
        formatBytes: (n) => `${n} B`,
        formatKnowledgeFileLabel: (f) => f.id ?? f.kind ?? "memory.md",
        getErrorMessage: String,
        isConflictError: () => false,
        knowledgeFileKey: (f) => `${f.kind}:${f.id ?? ""}`,
        knowledgeFilesEqual: () => false,
        knowledgeTargetSignature: () => "shared",
        normalizeKnowledgeTarget: (target) => target,
        useDreamStart: () => ({ isPending: false, mutateAsync: async () => {} }),
        useKnowledgeDelete: () => ({ isPending: false, mutateAsync: async () => {} }),
        useKnowledgeList: () => ({
          data: {
            items: [
              {
                file: { kind: "skill", id: USER_SKILL_ID, path: "SKILL.md" },
                name: USER_SKILL_ID,
                description: USER_SKILL_DESC,
                bytes: 512,
                lines: 18,
                enabled: true,
                origin: "agent",
              },
            ],
          },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useKnowledgeRead: () => ({ data: null, isLoading: false, error: null, refetch: () => {} }),
        useKnowledgeWrite: () => ({ isPending: false, mutateAsync: async () => {} }),
        useSharedSkillSetEnabled: () => ({ isPending: false, mutateAsync: async () => {} }),
      },
      "./team-dialog": teamDialog,
      "./team-ui": teamUi,
    });
    assertLiveSurfaceSwitch(
      "KnowledgeManager",
      () =>
        renderStaticTree({
          type: KnowledgeManager,
          props: {
            hostId: "h1",
            target: { scope: "shared" },
            theme,
            compact: false,
            platform: "web",
          },
        }),
      [USER_SKILL_ID, USER_SKILL_DESC],
    );

    // 9. DreamSettingsCard.
    const { DreamSettingsCard } = transpileAndLoad("client/dream-settings.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        SettingsCard: hostTag("SettingsCard"),
        SettingsSection: hostTag("SettingsSection"),
        SettingsSelect: hostTag("SettingsSelect"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "./host-data": {
        EMPTY_SELECT_VALUE: "__none__",
        ensureOptionPresent: (opts) => opts,
        formatAgentProfileOptionLabel: (p) => p.name,
        useAgentProfiles: () => ({ data: [], isLoading: false }),
        useAvailableProviders: () => ({ data: ["claude"], isLoading: false }),
        useProviderModels: () => ({ data: [], isLoading: false }),
      },
      "./i18n": i18nStub,
      "./knowledge-data": {
        getErrorMessage: String,
        isConflictError: () => false,
        useDreamSettings: () => ({
          data: { config: { mode: "inherit" }, revision: "r1" },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
        useSaveDreamSettings: () => ({ isPending: false, mutateAsync: async () => {} }),
      },
      "./team-ui": teamUi,
    });
    assertLiveSurfaceSwitch(
      "DreamSettingsCard",
      () =>
        renderStaticTree({
          type: DreamSettingsCard,
          props: { hostId: "h1", theme, compact: false },
        }),
      [],
    );

    // 10. TeamWorkspacePanel.
    const { TeamWorkspacePanel } = transpileAndLoad("client/team-workspace-panel.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "react-native": simpleRN,
      "@getpaseo/plugin/client": {
        useWorkspaceLayout: () => ({ open: () => {}, get: () => ({ panes: [], tabs: [] }) }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: hostTag("Icon"),
        ProviderIcon: hostTag("ProviderIcon"),
        ScrollView: hostTag("ScrollView"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "./host-data": {
        getErrorMessage: String,
        resolveEngineerModelSummary: () => ({ label: "Claude Sonnet", provider: "claude" }),
        useAgentProfiles: () => ({ data: [] }),
        useMessageGuild: () => ({ isPending: false, mutateAsync: async () => ({ deliveries: [], warnings: [] }) }),
        useStartOrMessageEngineer: () => ({ isPending: false, mutateAsync: async () => ({ agentId: "a1" }) }),
        useWorkspaceTeam: () => ({
          data: {
            workspaceId: "ws_1",
            projectPath: USER_PROJECT_PATH,
            projectName: USER_PROJECT_NAME,
            assigned: [
              {
                engineer: makeEngineer({
                  slug: "aria-vance",
                  name: USER_ENGINEER_NAME,
                  goal: USER_ENGINEER_GOAL,
                  guilds: [USER_GUILD_NAME],
                }),
                projectInstructions: USER_PROJECT_INSTRUCTIONS,
                activeInstances: [],
              },
            ],
            guilds: [{ name: USER_GUILD_NAME, slug: "platform-ops", engineerSlugs: ["aria-vance"], activeCount: 0 }],
          },
          isLoading: false,
          error: null,
          refetch: () => {},
        }),
      },
      "./i18n": i18nStub,
      "./team-ui": teamUi,
    });
    assertLiveSurfaceSwitch(
      "TeamWorkspacePanel",
      () =>
        renderStaticTree({
          type: TeamWorkspacePanel,
          props: {
            theme,
            host: { id: "h1", label: "dev-1" },
            layout: { compact: false, platform: "web" },
            workspaceId: "ws_1",
            params: {},
            revision: 1,
            tab: { id: "t1", setModified: () => {}, setTitle: () => {}, state: undefined, setState: () => {} },
            openScreen: () => {},
          },
        }),
      [USER_ENGINEER_NAME, USER_ENGINEER_HANDLE, USER_ENGINEER_GOAL, USER_GUILD_NAME, USER_PROJECT_NAME, USER_PROJECT_INSTRUCTIONS],
    );

    // 11. DiscardConfirmation dialog.
    assertLiveSurfaceSwitch(
      "DiscardConfirmation",
      () =>
        renderStaticTree({
          type: teamDialog.DiscardConfirmation,
          props: {
            visible: true,
            theme,
            saving: false,
            onKeepEditing: () => {},
            onDiscard: () => {},
            onSaveAndClose: () => {},
          },
        }),
      [],
    );

    // 12. ComposerEngineerPicker.
    const { createComposerEngineerPicker } = transpileAndLoad("client/composer-engineer-picker.tsx", {
      react: simpleReact,
      "react/jsx-runtime": simpleJsxRuntime,
      "@getpaseo/plugin/client": {
        useComposer: () => ({
          context: "draft",
          agent: { metadata: {}, provider: "claude" },
          prompt: "",
          setMetadata: async () => {},
          setProvider: async () => {},
          setModel: async () => {},
          setMode: async () => {},
          setProviderOptions: async () => {},
          setPrompt: () => {},
          insertText: () => {},
        }),
        useRpc: () => async () => ({ prompt: "" }),
        useWorkspaces: () => [{ id: "ws_1", hostId: "h1" }],
      },
      "@getpaseo/plugin/client/ui": {
        Action: hostTag("Action"),
        Select: hostTag("Select"),
      },
      "@tanstack/react-query": { useQuery: () => ({ data: null }) },
      "../shared/rpc": { previewRoleContextRpc: {} },
      "../shared/types": {
        ENGINEER_METADATA_KEY,
        EngineerAgentMetadataSchema,
        getDefaultProjectEngineerSlug,
      },
      "./host-data": {
        EMPTY_SELECT_VALUE: "__none__",
        resolveEngineerModelSummary: () => ({ label: "Claude Sonnet", provider: "claude" }),
        TEAM_ROLE_PREVIEW_ROOT: ["preview"],
        useAgentProfiles: () => ({ data: [] }),
        useEngineersList: () => ({
          data: { engineers: [makeEngineer({ slug: "aria-vance", name: USER_ENGINEER_NAME })] },
        }),
        useProjectsList: () => ({ data: [{ id: "p1", path: USER_PROJECT_PATH }] }),
        useProjectTeam: () => ({ data: { config: { version: 1, engineers: { "aria-vance": { default: true } } } } }),
        useWorkspaceTeam: () => ({
          data: {
            workspaceId: "ws_1",
            projectPath: USER_PROJECT_PATH,
            assigned: [
              {
                engineer: makeEngineer({ slug: "aria-vance", name: USER_ENGINEER_NAME, guilds: [USER_GUILD_NAME] }),
                projectInstructions: USER_PROJECT_INSTRUCTIONS,
                activeInstances: [],
              },
            ],
            guilds: [],
          },
        }),
      },
      "./i18n": i18nStub,
      "./project-context-store": {
        useTrackedNewWorkspaceProject: () => ({ hostId: null, projectId: null, mountToken: 0 }),
      },
    });
    const ComposerPicker = createComposerEngineerPicker({
      workspaceLayout: () => ({
        get: () => ({
          focusedTabId: "tab_draft",
          tabs: [{ id: "tab_draft", panelId: "paseo/draft", params: {} }],
        }),
      }),
    });
    assertLiveSurfaceSwitch(
      "ComposerEngineerPicker",
      () =>
        renderStaticTree({
          type: ComposerPicker,
          props: { host: { id: "h1" }, theme, layout: { compact: false, platform: "web" } },
        }),
      [USER_ENGINEER_NAME, USER_ENGINEER_HANDLE],
    );

    // 13. Slash commands: user-authored goal stays verbatim, dynamic template messages & runtime errors switch live.
    const registered = new Map();
    const slashClient = {
      i18n: i18n.runtime,
      addSlashCommand(spec) {
        registered.set(spec.name, spec);
        return () => {};
      },
      async rpc() {
        return {
          engineers: [
            makeEngineer({
              slug: "aria-vance",
              name: USER_ENGINEER_NAME,
              goal: USER_ENGINEER_GOAL,
              guilds: [USER_GUILD_NAME],
            }),
            makeEngineer({ slug: "qa", name: "QA Lead", goal: "", guilds: [] }),
          ],
          storageDir: "/tmp/engineers",
        };
      },
    };
    const disposeSlash = registerTeamSlashCommands(slashClient, { subscribe: () => () => {} });
    await flushAsync();
    try {
      assert.equal(
        registered.get("aria-vance").description,
        `${USER_ENGINEER_NAME} - ${USER_ENGINEER_GOAL}`,
        "User-authored Engineer name and goal must remain untouched",
      );
      assert.equal(isPluginMessage(registered.get("qa").description), true);
      assert.equal(isPluginMessage(registered.get("platform-ops").description), true);
      assert.match(i18n.runtime.resolve(registered.get("qa").description, "zh-CN"), /QA Lead/);
      assert.match(i18n.runtime.resolve(registered.get("qa").description, "zh-CN"), CJK_RE);
      assert.match(i18n.runtime.resolve(registered.get("platform-ops").description, "zh-CN"), /Platform Ops/);
      assert.match(i18n.runtime.resolve(registered.get("platform-ops").description, "zh-CN"), CJK_RE);

      i18n.setLocale("en");
      let enErr = "";
      await assert.rejects(
        () =>
          registered.get("guild").onSubmit({
            workspace: { id: "ws_1" },
            workspaceLayout: { get: () => ({ tabs: [], focusedTabId: null }) },
            args: "",
          }),
        (err) => {
          enErr = err.message;
          return true;
        },
      );
      i18n.setLocale("zh-Hans-CN");
      let zhErr = "";
      await assert.rejects(
        () =>
          registered.get("guild").onSubmit({
            workspace: { id: "ws_1" },
            workspaceLayout: { get: () => ({ tabs: [], focusedTabId: null }) },
            args: "",
          }),
        (err) => {
          zhErr = err.message;
          return true;
        },
      );
      assert.notEqual(zhErr, enErr);
      assert.match(zhErr, CJK_RE);
      assert.match(zhErr, /\/guild/);

      await assert.rejects(
        () =>
          registered.get("dream").onSubmit({
            workspace: { id: "ws_1" },
            agent: { id: "a_plain", metadata: {} },
            args: "",
          }),
        (err) => CJK_RE.test(err.message) && err.message.includes("/dream"),
      );
    } finally {
      disposeSlash();
    }
  } finally {
    i18n.runtime.dispose();
  }
});

test("useTeamTranslation binds messages to useTranslation and updates memoized translator when locale changes", () => {
  const i18n = createLocaleRuntime("en");
  let memoDeps = null;
  let memoValue = null;
  let seenMessagesArg = null;

  const reactWithRealUseMemo = {
    useMemo(fn, deps) {
      const same =
        Array.isArray(memoDeps) &&
        Array.isArray(deps) &&
        memoDeps.length === deps.length &&
        deps.every((d, i) => Object.is(d, memoDeps[i]));
      if (!same) {
        memoValue = fn();
        memoDeps = deps;
      }
      return memoValue;
    },
  };

  try {
    const { useTeamTranslation, messages: loadedMessages } = transpileAndLoad("client/i18n.ts", {
      react: reactWithRealUseMemo,
      "@getpaseo/plugin/client": {
        defineTranslations: () => messages,
        useTranslation: (arg) => {
          seenMessagesArg = arg;
          return {
            locale: i18n.runtime.locale,
            t: (key, ...args) => i18n.runtime.t(arg, key, ...args),
          };
        },
      },
      "./locales/en": { en },
      "./locales/zh-CN": { zhCN },
    });

    const enHook = useTeamTranslation();
    assert.equal(seenMessagesArg, loadedMessages, "useTeamTranslation must pass messages to useTranslation");
    const enNav = enHook.t("nav.engineeringTeam");
    const enCount1 = enHook.t("common.engineerCount", { count: 1 });
    const enCount3 = enHook.t("common.engineerCount", { count: 3 });
    assert.notEqual(enCount1, enCount3);

    // Switching locale invalidates useMemo dependencies and produces live Simplified Chinese output.
    i18n.setLocale("zh-CN");
    const zhHook = useTeamTranslation();
    const zhNav = zhHook.t("nav.engineeringTeam");
    assert.notEqual(zhNav, enNav);
    assert.match(zhNav, CJK_RE);
    assert.match(zhHook.t("common.engineerCount", { count: 2 }), /2/);
    assert.match(zhHook.t("common.engineerCount", { count: 2 }), CJK_RE);

    // Switching to an unsupported locale falls back cleanly to English.
    i18n.setLocale("de-DE");
    const deHook = useTeamTranslation();
    assert.equal(deHook.t("nav.engineeringTeam"), enNav);
  } finally {
    i18n.runtime.dispose();
  }
});
