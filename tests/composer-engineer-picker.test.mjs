import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_SELECT_VALUE } from "../client/host-data.ts";
import { defaultEnglishT } from "../client/i18n.ts";
import {
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  getDefaultProjectEngineerSlug,
  INITIAL_ENGINEER_METADATA_KEY,
} from "../shared/types.ts";
import { makeEngineer } from "./helpers/mock-paseo.mjs";
import {
  createReactHarness,
  findNodes,
  hostTag,
  transpileAndLoad,
} from "./helpers/react-harness.mjs";

const DEFAULT_PROVIDER_CATALOG = {
  codex: {
    defaultModel: "gpt-5.4-default",
    defaultMode: "auto",
    defaultThinking: "medium",
    defaultOptions: { fast_mode: false, sandbox: "default" },
  },
  antigravity: {
    defaultModel: "gemini-default",
    defaultMode: "plan",
    defaultThinking: "medium",
    defaultOptions: { web_search: false },
  },
  claude: {
    defaultModel: "claude-sonnet-default",
    defaultMode: "default",
    defaultThinking: "medium",
    defaultOptions: { effort: "balanced" },
  },
};

const CODEX_BASELINE = {
  provider: "codex",
  model: "gpt-5.4",
  mode: "full-access",
  thinking: "high",
  options: { fast_mode: true, sandbox: "workspace" },
};

const CLAUDE_BASELINE = {
  provider: "claude",
  model: "claude-opus-4-6",
  mode: "plan",
  thinking: "max",
  options: { effort: "high" },
};

function findSingle(tree, type) {
  const matches = findNodes(tree, (node) => node.type === type);
  assert.equal(matches.length, 1, `Expected 1 ${type}, found ${matches.length}`);
  return matches[0].props;
}

const findSelect = (tree) => findSingle(tree, "Select");
const findAction = (tree) => findSingle(tree, "Action");

function expectAgent(env, expected) {
  const { agent } = env.composerCtrl.current;
  for (const field of ["provider", "model", "mode", "thinking"]) {
    if (field in expected) assert.equal(agent[field], expected[field], `agent.${field}`);
  }
  if ("options" in expected) assert.deepEqual(agent.options, expected.options, "agent.options");
  if ("slug" in expected) {
    assert.equal(agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, expected.slug, "engineerSlug");
  }
}

async function selectValue(env, mounted, value) {
  await findSelect(mounted.tree()).onValueChange({ value });
  await env.harness.settle();
}

/**
 * Faithful PluginComposer model matching Paseo's real `draftComposerAgent`:
 * - Every mutation replaces the snapshot object (matching React `useComposer()`).
 * - `setProvider(p)` applies synchronously on invocation before resolving and resets
 *   model/mode/thinking/options to provider `p`'s defaults.
 * - `setMode("")` and `setThinking("")` write `""` verbatim so regressions fail tests.
 * - `setOptions(patch)` replaces keys and falls back to provider defaults on `null`.
 */
function createMockComposer({
  context = "new-workspace",
  provider = "codex",
  model = "gpt-5.4",
  mode = "full-access",
  thinking = "high",
  options = { fast_mode: true, sandbox: "workspace" },
  metadata = {},
  prompt = "",
  catalog = DEFAULT_PROVIDER_CATALOG,
  onChange = () => {},
} = {}) {
  const calls = [];
  let setProviderHook = null;
  let state = {
    context,
    prompt,
    attachments: [],
    agent: { provider, model, mode, thinking, options: { ...options }, metadata: { ...metadata } },
  };

  function update(nextState) {
    state = nextState;
    current = buildSnapshot();
    onChange();
  }

  function updateAgent(patch) {
    update({ ...state, agent: { ...state.agent, ...patch } });
  }

  function buildSnapshot() {
    return {
      context: state.context,
      prompt: state.prompt,
      attachments: state.attachments,
      agent: {
        ...state.agent,
        options: { ...state.agent.options },
        metadata: { ...state.agent.metadata },
      },
      setPrompt(text) {
        calls.push({ method: "setPrompt", value: text });
        update({ ...state, prompt: text });
      },
      insertText(text) {
        calls.push({ method: "insertText", value: text });
        update({ ...state, prompt: `${state.prompt}${text}` });
      },
      async focus() {},
      addAttachment() {},
      removeAttachment() {},
      async setProvider(nextProvider) {
        calls.push({ method: "setProvider", value: nextProvider });
        const spec = catalog[nextProvider] ?? {
          defaultModel: null,
          defaultMode: null,
          defaultThinking: null,
          defaultOptions: {},
        };
        updateAgent({
          provider: nextProvider,
          model: spec.defaultModel,
          mode: spec.defaultMode,
          thinking: spec.defaultThinking,
          options: { ...spec.defaultOptions },
        });
        if (setProviderHook) await setProviderHook(nextProvider);
      },
      async setModel(value) {
        calls.push({ method: "setModel", value });
        updateAgent({ model: value });
      },
      async setMode(value) {
        calls.push({ method: "setMode", value });
        updateAgent({ mode: value });
      },
      async setThinking(value) {
        calls.push({ method: "setThinking", value });
        updateAgent({ thinking: value });
      },
      async setOptions(patch) {
        calls.push({ method: "setOptions", value: { ...patch } });
        const defaults = catalog[state.agent.provider]?.defaultOptions ?? {};
        const nextOptions = { ...state.agent.options };
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) {
            if (Object.hasOwn(defaults, key)) nextOptions[key] = defaults[key];
            else delete nextOptions[key];
          } else {
            nextOptions[key] = value;
          }
        }
        updateAgent({ options: nextOptions });
      },
      async setMetadata(patch) {
        calls.push({ method: "setMetadata", value: { ...patch } });
        const nextMetadata = { ...state.agent.metadata };
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete nextMetadata[key];
          else nextMetadata[key] = value;
        }
        updateAgent({ metadata: nextMetadata });
      },
    };
  }

  let current = buildSnapshot();

  return {
    get current() {
      return current;
    },
    get calls() {
      return calls;
    },
    setProviderHook(fn) {
      setProviderHook = fn;
    },
    patchState(partialAgent, partialPrompt) {
      update({
        ...state,
        ...(partialPrompt !== undefined ? { prompt: partialPrompt } : {}),
        agent: {
          ...state.agent,
          ...partialAgent,
          ...(partialAgent.options ? { options: { ...partialAgent.options } } : {}),
          ...(partialAgent.metadata ? { metadata: { ...partialAgent.metadata } } : {}),
        },
      });
    },
    assertNoInvalidResetCalls() {
      const badCalls = calls.filter(
        (c) =>
          (c.method === "setModel" || c.method === "setMode" || c.method === "setThinking") &&
          (c.value === "" || c.value === null || c.value === undefined),
      );
      assert.deepEqual(
        badCalls,
        [],
        `Must never pass empty/null/undefined to setModel/setMode/setThinking, got: ${JSON.stringify(badCalls)}`,
      );
    },
  };
}

function setupPickerEnv({
  hostId = "host_1",
  projects = [],
  projectTeams = {},
  loadingProjectPaths = [],
  engineers = [],
  profiles = [],
  profilesLoading = false,
  workspaces = [],
  workspaceTeams = {},
  composerInit = {},
  rolePreviewBySlug = {},
} = {}) {
  const harness = createReactHarness();
  let flushScheduled = false;
  function scheduleFlush() {
    harness.markAllDirty();
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      harness.flushDirty();
    });
  }

  let currentComposer;
  const composerCtrl = createMockComposer({
    ...composerInit,
    onChange: () => {
      currentComposer = composerCtrl.current;
      scheduleFlush();
    },
  });
  currentComposer = composerCtrl.current;

  const newWorkspace = {
    host: { id: hostId },
    project: projects[0] ? { id: projects[0].id, name: projects[0].name ?? projects[0].id } : null,
    metadata: {},
    async setMetadata(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete this.metadata[key];
        else this.metadata[key] = value;
      }
      scheduleFlush();
    },
  };

  let profilesIsLoading = profilesLoading;
  let currentProfiles = profiles;
  const loadingPaths = new Set(loadingProjectPaths);
  const engineersData = { engineers };
  const projectTeamDataByPath = Object.fromEntries(
    Object.entries(projectTeams).map(([projectPath, config]) => [projectPath, { config }]),
  );

  const hostDataStub = {
    EMPTY_SELECT_VALUE,
    resolveEngineerModelSummary: () => ({ label: "", provider: "" }),
    TEAM_ROLE_PREVIEW_ROOT: ["role-preview"],
    useAgentProfiles: () => ({ data: currentProfiles, isLoading: profilesIsLoading }),
    useEngineersList: () => ({ data: engineersData, isLoading: false }),
    useProjectsList: () => ({ data: projects, isLoading: false }),
    useProjectTeam: (projectPath) =>
      projectPath && loadingPaths.has(projectPath)
        ? { data: undefined, isLoading: true }
        : { data: projectPath ? projectTeamDataByPath[projectPath] : undefined, isLoading: false },
    useWorkspaceTeam: (workspaceId) => ({
      data: workspaceId ? workspaceTeams[workspaceId] : undefined,
      isLoading: false,
    }),
  };

  const i18nStub = { useTeamTranslation: () => ({ locale: "en", t: defaultEnglishT }) };

  const projectContextStore = transpileAndLoad("client/project-context-store.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": { useNewWorkspace: () => newWorkspace },
    "@getpaseo/plugin/client/ui": { Select: hostTag("Select") },
    "../shared/types": { getDefaultProjectEngineerSlug, INITIAL_ENGINEER_METADATA_KEY },
    "./host-data": hostDataStub,
    "./i18n": i18nStub,
  });

  const { createComposerEngineerPicker } = transpileAndLoad("client/composer-engineer-picker.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": {
      useComposer: () => currentComposer,
      useRpc: () => async ({ engineerSlug }) => rolePreviewBySlug[engineerSlug] ?? null,
      useWorkspaces: () => workspaces,
    },
    "@getpaseo/plugin/client/ui": { Action: hostTag("Action"), Select: hostTag("Select") },
    "@tanstack/react-query": {
      useQuery: ({ queryKey, enabled }) => ({
        data: enabled ? (rolePreviewBySlug[queryKey?.[2] ?? ""] ?? null) : null,
        isLoading: false,
      }),
    },
    "../shared/rpc": { previewRoleContextRpc: {} },
    "../shared/types": {
      ENGINEER_METADATA_KEY,
      EngineerAgentMetadataSchema,
      getDefaultProjectEngineerSlug,
    },
    "./host-data": hostDataStub,
    "./i18n": i18nStub,
    "./project-context-store": projectContextStore,
  });

  const ComposerEngineerPicker = createComposerEngineerPicker({
    workspaceLayout(wsId) {
      const ws = workspaces.find((entry) => entry.id === wsId);
      return { get: () => ws?.layout ?? { focusedTabId: null, tabs: [] } };
    },
  });

  return {
    harness,
    composerCtrl,
    newWorkspace,
    NewWorkspaceProjectTracker: projectContextStore.NewWorkspaceProjectTracker,
    ComposerEngineerPicker,
    mountNewWorkspace(t, compact = false) {
      const tracker = harness.mount(projectContextStore.NewWorkspaceProjectTracker, { layout: { compact } });
      const picker = harness.mount(ComposerEngineerPicker, { host: { id: hostId }, layout: { compact } });
      t.after(() => {
        picker.unmount();
        tracker.unmount();
      });
      return { tracker, picker };
    },
    setProfilesState(nextProfiles, isLoading = false) {
      currentProfiles = nextProfiles;
      profilesIsLoading = isLoading;
      harness.markAllDirty();
      harness.flushDirty();
    },
    setProjectTeamLoading(projectPath, isLoading) {
      if (isLoading) loadingPaths.add(projectPath);
      else loadingPaths.delete(projectPath);
      harness.markAllDirty();
      harness.flushDirty();
    },
  };
}

test("New workspace waits for Paseo default resolution, applies default Engineer, and restores exact pre-Engineer settings on None", async (t) => {
  const po = makeEngineer({
    slug: "po",
    name: "Product Owner",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
    providerOptions: { web_search: true },
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_a", path: "/repo/a" }],
    projectTeams: { "/repo/a": { version: 1, engineers: { po: { default: true } } } },
    engineers: [po],
    composerInit: {
      context: "new-workspace",
      provider: null,
      model: null,
      mode: null,
      thinking: null,
      options: {},
      metadata: { keepMe: "yes" },
    },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(env.composerCtrl.calls.length, 0);
  assert.equal(env.composerCtrl.current.agent.provider, null);

  env.composerCtrl.patchState(CODEX_BASELINE);
  await env.harness.settle();

  assert.equal(findSelect(picker.tree()).value, "po");
  assert.equal(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
  expectAgent(env, {
    provider: "antigravity",
    model: "gemini-3-pro",
    mode: "auto",
    thinking: "low",
    slug: "po",
  });
  assert.equal(env.composerCtrl.current.agent.options.web_search, true);
  assert.equal(env.composerCtrl.current.agent.metadata.keepMe, "yes");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });
  assert.equal(env.composerCtrl.current.agent.metadata.keepMe, "yes");
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("New workspace restores pre-Engineer defaults when default Engineer uses a profile and baseline model was null", async (t) => {
  const profEng = makeEngineer({
    slug: "prof-eng",
    name: "Profile Engineer",
    modelConfigMode: "profile",
    agentProfileId: "prof_1",
    provider: "",
    model: "",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_p", path: "/repo/p" }],
    projectTeams: { "/repo/p": { version: 1, engineers: { "prof-eng": { default: true } } } },
    engineers: [profEng],
    profilesLoading: true,
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: null,
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(env.composerCtrl.calls.length, 0);

  env.setProfilesState(
    [
      {
        id: "prof_1",
        name: "Codex Fast",
        provider: "codex",
        model: "gpt-5.4-mini",
        modeId: "read-only",
        thinkingOptionId: "low",
        options: { fast_mode: true },
      },
    ],
    false,
  );
  await env.harness.settle();

  assert.equal(findSelect(picker.tree()).value, "prof-eng");
  expectAgent(env, { model: "gpt-5.4-mini", mode: "read-only", thinking: "low" });
  assert.equal(env.composerCtrl.current.agent.options.fast_mode, true);

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, {
    provider: "codex",
    model: "gpt-5.4-default",
    mode: "full-access",
    thinking: "high",
    slug: undefined,
  });
  assert.equal(env.composerCtrl.current.agent.options.fast_mode, false);
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Switching between multiple Engineers (same-provider, cross-provider, blank fields, blank provider) then None restores original baseline", async (t) => {
  const baseline = { ...CODEX_BASELINE, options: { fast_mode: false, sandbox: "workspace" } };
  const e1 = makeEngineer({
    slug: "e1",
    name: "Same Provider Custom",
    provider: "codex",
    model: "gpt-5.4-mini",
    modeId: "read-only",
    thinkingOptionId: "low",
    providerOptions: { fast_mode: true, extra_flag: "yes" },
  });
  const e2 = makeEngineer({
    slug: "e2",
    name: "Cross Provider Full",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "medium",
    providerOptions: { web_search: true },
  });
  const e2Blank = makeEngineer({
    slug: "e2-blank",
    name: "Cross Provider Blank Mode/Thinking",
    provider: "claude",
    model: "claude-opus-4-6",
    modeId: "",
    thinkingOptionId: "",
  });
  const e3 = makeEngineer({
    slug: "e3",
    name: "Same Provider Blank Fields",
    provider: "codex",
    model: "",
  });
  const e4 = makeEngineer({
    slug: "e4",
    name: "Default Provider Engineer",
    provider: "",
    model: "",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_m", path: "/repo/m" }],
    projectTeams: {
      "/repo/m": {
        version: 1,
        engineers: { e1: { default: true }, e2: {}, "e2-blank": {}, e3: {}, e4: {} },
      },
    },
    engineers: [e1, e2, e2Blank, e3, e4],
    composerInit: { context: "new-workspace", ...baseline },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "e1");
  expectAgent(env, {
    provider: "codex",
    model: "gpt-5.4-mini",
    mode: "read-only",
    thinking: "low",
    slug: "e1",
  });
  assert.equal(env.composerCtrl.current.agent.options.fast_mode, true);
  assert.equal(env.composerCtrl.current.agent.options.extra_flag, "yes");

  // 1. Direct same-provider e1 -> None restores options without calling setProvider.
  const providerCallsBefore = env.composerCtrl.calls.filter((c) => c.method === "setProvider").length;
  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(
    env.composerCtrl.calls.filter((c) => c.method === "setProvider").length,
    providerCallsBefore,
  );
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...baseline, slug: undefined });

  // 2. e1 -> e2 (cross-provider full config).
  await selectValue(env, picker, "e1");
  await selectValue(env, picker, "e2");
  assert.equal(findSelect(picker.tree()).value, "e2");
  expectAgent(env, {
    provider: "antigravity",
    model: "gemini-3-pro",
    mode: "auto",
    thinking: "medium",
    slug: "e2",
  });
  assert.equal(env.composerCtrl.current.agent.options.web_search, true);

  // 3. e2 -> e2-blank (cross-provider blank mode/thinking keeps claude defaults).
  await selectValue(env, picker, "e2-blank");
  assert.equal(findSelect(picker.tree()).value, "e2-blank");
  expectAgent(env, {
    provider: "claude",
    model: "claude-opus-4-6",
    mode: "default",
    thinking: "medium",
    slug: "e2-blank",
  });

  // 4. e2-blank -> e3 (back to baseline provider with blank fields restores baseline fields).
  await selectValue(env, picker, "e3");
  assert.equal(findSelect(picker.tree()).value, "e3");
  expectAgent(env, { ...baseline, slug: "e3" });

  // 5. e3 -> e2 -> e4 (blank provider returns to baseline provider + settings).
  await selectValue(env, picker, "e2");
  assert.equal(env.composerCtrl.current.agent.provider, "antigravity");
  await selectValue(env, picker, "e4");
  assert.equal(findSelect(picker.tree()).value, "e4");
  expectAgent(env, { ...baseline, slug: "e4" });

  // 6. e4 -> e1 -> None restores original baseline.
  await selectValue(env, picker, "e1");
  expectAgent(env, { model: "gpt-5.4-mini", mode: "read-only", slug: "e1" });
  assert.equal(env.composerCtrl.current.agent.options.extra_flag, "yes");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...baseline, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Manual user edits while on None become the new baseline, while edits during an active Engineer do not overwrite baseline", async (t) => {
  const e1 = makeEngineer({
    slug: "e1",
    name: "E1",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_edit", path: "/repo/edit" }],
    projectTeams: { "/repo/edit": { version: 1, engineers: { e1: { default: true } } } },
    engineers: [e1],
    composerInit: {
      context: "new-workspace",
      ...CODEX_BASELINE,
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "e1");

  // Edits while an Engineer is active must not overwrite the pre-Engineer baseline.
  env.composerCtrl.patchState({ model: "gemini-custom", thinking: "high" });
  await env.harness.settle();
  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  expectAgent(env, { provider: "codex", model: "gpt-5.4", mode: "full-access", thinking: "high" });

  // Edits while on None become the new baseline.
  env.composerCtrl.patchState(CLAUDE_BASELINE);
  await env.harness.settle();
  await selectValue(env, picker, "e1");
  assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CLAUDE_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Mid-flight async switch interrupted by None aborts stale Engineer apply and restores baseline", async (t) => {
  const e1 = makeEngineer({
    slug: "e1",
    name: "Slow Engineer",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_race", path: "/repo/race" }],
    projectTeams: { "/repo/race": { version: 1, engineers: { e1: {} } } },
    engineers: [e1],
    composerInit: { context: "new-workspace", ...CODEX_BASELINE },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();

  let releaseFirstProvider;
  let firstBlocked = false;
  env.composerCtrl.setProviderHook((nextProvider) => {
    if (nextProvider === "antigravity" && !firstBlocked) {
      firstBlocked = true;
      return new Promise((resolve) => {
        releaseFirstProvider = resolve;
      });
    }
    return undefined;
  });

  const selectE1 = findSelect(picker.tree()).onValueChange({ value: "e1" });
  assert.equal(firstBlocked, true);

  await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
  releaseFirstProvider();
  await selectE1;
  await env.harness.settle();

  assert.equal(
    env.composerCtrl.calls.some((c) => c.method === "setModel" && c.value === "gemini-3-pro"),
    false,
  );
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Switching projects on New workspace handles async team loading, survives tracker remounts, and clears unassigned Engineers cleanly", async (t) => {
  const eA = makeEngineer({
    slug: "eng-a",
    name: "Project A Engineer",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
    providerOptions: { web_search: true },
  });
  const eC = makeEngineer({
    slug: "eng-c",
    name: "Project C Engineer",
    provider: "claude",
    model: "claude-opus-4-6",
    modeId: "plan",
    thinkingOptionId: "max",
  });

  const env = setupPickerEnv({
    projects: [
      { id: "proj_a", path: "/repo/a" },
      { id: "proj_b", path: "/repo/b" },
      { id: "proj_c", path: "/repo/c" },
      { id: "proj_empty", path: "/repo/empty" },
    ],
    projectTeams: {
      "/repo/a": { version: 1, engineers: { "eng-a": { default: true } } },
      "/repo/b": { version: 1, engineers: { "eng-c": {} } },
      "/repo/c": { version: 1, engineers: { "eng-c": { default: true } } },
      "/repo/empty": { version: 1, engineers: {} },
    },
    engineers: [eA, eC],
    composerInit: { context: "new-workspace", ...CODEX_BASELINE },
  });

  let tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => {
    picker.unmount();
    tracker.unmount();
  });

  function switchProject(projectId) {
    tracker.unmount();
    env.newWorkspace.project = { id: projectId, name: projectId };
    tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
    env.harness.flushDirty();
  }

  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "eng-a");
  expectAgent(env, { provider: "antigravity", slug: "eng-a" });

  // 1. Switch to Project B while team query is loading, then settle.
  env.setProjectTeamLoading("/repo/b", true);
  switchProject("proj_b");
  await env.harness.settle();
  assert.equal(picker.tree(), null);

  env.setProjectTeamLoading("/repo/b", false);
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });

  // 2. Project A -> Project C (async team load, default eng-c) -> None.
  switchProject("proj_a");
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "eng-a");

  env.setProjectTeamLoading("/repo/c", true);
  switchProject("proj_c");
  await env.harness.settle();
  env.setProjectTeamLoading("/repo/c", false);
  await env.harness.settle();

  assert.equal(findSelect(picker.tree()).value, "eng-c");
  expectAgent(env, { provider: "claude", model: "claude-opus-4-6", slug: "eng-c" });

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });

  // 3. Project A -> Project Empty (0 assigned Engineers; picker renders null).
  switchProject("proj_a");
  await env.harness.settle();
  assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

  switchProject("proj_empty");
  await env.harness.settle();
  assert.equal(picker.tree(), null);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Dual-mounted inline and overflow sheet pickers avoid double-apply and reset cleanly when New workspace closes", async (t) => {
  const po = makeEngineer({
    slug: "po",
    name: "PO",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_dual", path: "/repo/dual" }],
    projectTeams: { "/repo/dual": { version: 1, engineers: { po: { default: true } } } },
    engineers: [po],
    composerInit: {
      context: "new-workspace",
      ...CODEX_BASELINE,
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const { tracker, picker: inlinePicker } = env.mountNewWorkspace(t);
  const overflowPicker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => overflowPicker.unmount());

  await env.harness.settle();
  assert.equal(
    env.composerCtrl.calls.filter((c) => c.method === "setProvider").length,
    1,
    "Dual-mounted pickers must not double-apply default Engineer",
  );
  assert.equal(findSelect(inlinePicker.tree()).value, "po");
  assert.equal(findSelect(overflowPicker.tree()).value, "po");

  overflowPicker.unmount();
  await env.harness.settle();
  await selectValue(env, inlinePicker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(inlinePicker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { provider: "codex", model: "gpt-5.4", mode: "full-access", thinking: "high" });

  // Closing New workspace resets scope state; re-opening captures fresh Paseo defaults.
  inlinePicker.unmount();
  tracker.unmount();
  await env.harness.settle();

  env.composerCtrl.patchState({ ...CLAUDE_BASELINE, metadata: {} });
  const { picker: inlinePicker2 } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(findSelect(inlinePicker2.tree()).value, "po");
  assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

  await selectValue(env, inlinePicker2, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(inlinePicker2.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CLAUDE_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Draft chat tab restores pre-Engineer settings, strips owned inline role prefix (preserving manual edits), and resets on tab close", async (t) => {
  const e1 = makeEngineer({
    slug: "inline-eng",
    name: "Inline Eng",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
    providerOptions: { web_search: true },
  });
  const e2 = makeEngineer({
    slug: "second-eng",
    name: "Second Eng",
    provider: "claude",
    model: "claude-opus-4-6",
    modeId: "plan",
    thinkingOptionId: "max",
  });

  const env = setupPickerEnv({
    workspaces: [
      {
        id: "ws_1",
        hostId: "host_1",
        layout: {
          focusedTabId: "tab_draft",
          tabs: [{ id: "tab_draft", panelId: "paseo/draft" }],
        },
      },
    ],
    workspaceTeams: {
      ws_1: {
        workspaceId: "ws_1",
        projectPath: "/repo/ws",
        assigned: [
          { engineer: e1, projectInstructions: "", isDefault: true, activeInstances: [] },
          { engineer: e2, projectInstructions: "", isDefault: false, activeInstances: [] },
        ],
        guilds: [],
      },
    },
    composerInit: { context: "draft", ...CODEX_BASELINE, prompt: "Investigate flaky build" },
    rolePreviewBySlug: {
      "inline-eng": {
        engineerSlug: "inline-eng",
        needsInlineContext: true,
        contextBlock: "[Engineering Team Context]\nRole: Inline Eng\n[/Engineering Team Context]",
        contextFingerprint: "fp_123",
      },
      "second-eng": {
        engineerSlug: "second-eng",
        needsInlineContext: false,
        contextBlock: "",
        contextFingerprint: "fp_456",
      },
    },
  });

  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => picker.unmount());

  await env.harness.settle();
  assert.equal(env.composerCtrl.calls.length, 0);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.composerCtrl.current.agent.provider, "codex");

  await selectValue(env, picker, "inline-eng");
  assert.equal(findSelect(picker.tree()).value, "inline-eng");
  await findAction(picker.tree()).onPress();
  await env.harness.settle();
  assert.match(env.composerCtrl.current.prompt, /^\[Engineering Team Context\]/);
  assert.match(env.composerCtrl.current.prompt, /Investigate flaky build$/);

  await selectValue(env, picker, "second-eng");
  assert.equal(findSelect(picker.tree()).value, "second-eng");
  assert.equal(env.composerCtrl.current.prompt, "Investigate flaky build");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.composerCtrl.current.prompt, "Investigate flaky build");
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });

  // Manually editing the inserted role block stops auto-stripping when switching to None.
  await selectValue(env, picker, "inline-eng");
  await findAction(picker.tree()).onPress();
  await env.harness.settle();
  const editedPrompt = env.composerCtrl.current.prompt.replace("Role: Inline Eng", "Role: Custom");
  env.composerCtrl.patchState({}, editedPrompt);
  await env.harness.settle();

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(env.composerCtrl.current.prompt, editedPrompt);
  assert.equal(env.composerCtrl.current.agent.provider, "codex");

  // Closing the draft tab cleans up its scope state so a new draft captures fresh defaults.
  picker.unmount();
  await env.harness.settle();
  env.composerCtrl.patchState({ ...CLAUDE_BASELINE, metadata: {} }, "Second draft prompt");

  const picker2 = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => picker2.unmount());
  await env.harness.settle();
  await selectValue(env, picker2, "inline-eng");
  await selectValue(env, picker2, EMPTY_SELECT_VALUE);

  assert.equal(findSelect(picker2.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CLAUDE_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Compact New workspace never mutates composer settings and clears initial-engineer metadata on None", async (t) => {
  const po = makeEngineer({
    slug: "po",
    name: "PO",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_m", path: "/repo/m" }],
    projectTeams: { "/repo/m": { version: 1, engineers: { po: { default: true } } } },
    engineers: [po],
    composerInit: { context: "new-workspace", ...CODEX_BASELINE },
  });

  const { tracker, picker } = env.mountNewWorkspace(t, true);
  await env.harness.settle();
  assert.equal(picker.tree(), null);
  assert.equal(env.composerCtrl.calls.length, 0);
  assert.equal(findSelect(tracker.tree()).value, "po");
  assert.deepEqual(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], {
    engineerSlug: "po",
    projectId: "proj_m",
  });

  await selectValue(env, tracker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(tracker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
  assert.equal(env.composerCtrl.calls.length, 0);
});
