import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_SELECT_VALUE } from "../client/host-data.ts";
import { defaultEnglishT } from "../client/i18n.ts";
import {
  WORKER_METADATA_KEY,
  WorkerAgentMetadataSchema,
  getDefaultProjectWorkerSlug,
  INITIAL_WORKER_METADATA_KEY,
} from "../shared/types.ts";
import { makeWorker } from "./helpers/mock-paseo.mjs";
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
    assert.equal(agent.metadata[WORKER_METADATA_KEY]?.workerSlug, expected.slug, "workerSlug");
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
  projectWorkforces = {},
  loadingProjectPaths = [],
  workers = [],
  profiles = [],
  profilesLoading = false,
  workspaces = [],
  workspaceWorkforces = {},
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
  const workersData = { workers };
  const projectWorkforceDataByPath = Object.fromEntries(
    Object.entries(projectWorkforces).map(([projectPath, config]) => [projectPath, { config }]),
  );

  const hostDataStub = {
    EMPTY_SELECT_VALUE,
    resolveWorkerModelSummary: () => ({ label: "", provider: "" }),
    FACTORY_ROLE_PREVIEW_ROOT: ["role-preview"],
    useAgentProfiles: () => ({ data: currentProfiles, isLoading: profilesIsLoading }),
    useWorkersQuery: () => ({ data: workersData, isLoading: false }),
    useProjectsList: () => ({ data: projects, isLoading: false }),
    useProjectWorkforceQuery: (projectPath) =>
      projectPath && loadingPaths.has(projectPath)
        ? { data: undefined, isLoading: true }
        : { data: projectPath ? projectWorkforceDataByPath[projectPath] : undefined, isLoading: false },
    useWorkspaceWorkforceQuery: (workspaceId) => ({
      data: workspaceId ? workspaceWorkforces[workspaceId] : undefined,
      isLoading: false,
    }),
  };

  const i18nStub = { useFactoryTranslation: () => ({ locale: "en", t: defaultEnglishT }) };

  const projectContextStore = transpileAndLoad("client/project-context-store.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": { useNewWorkspace: () => newWorkspace },
    "@getpaseo/plugin/client/ui": { Select: hostTag("Select") },
    "../shared/types": { getDefaultProjectWorkerSlug, INITIAL_WORKER_METADATA_KEY },
    "./host-data": hostDataStub,
    "./i18n": i18nStub,
  });

  const { createComposerWorkerPicker } = transpileAndLoad("client/composer-worker-picker.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": {
      useComposer: () => currentComposer,
      useRpc: () => async ({ workerSlug }) => rolePreviewBySlug[workerSlug] ?? null,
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
      WORKER_METADATA_KEY,
      WorkerAgentMetadataSchema,
      getDefaultProjectWorkerSlug,
    },
    "./host-data": hostDataStub,
    "./i18n": i18nStub,
    "./project-context-store": projectContextStore,
  });

  const ComposerWorkerPicker = createComposerWorkerPicker({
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
    ComposerWorkerPicker,
    mountNewWorkspace(t, compact = false) {
      const tracker = harness.mount(projectContextStore.NewWorkspaceProjectTracker, { layout: { compact } });
      const picker = harness.mount(ComposerWorkerPicker, { host: { id: hostId }, layout: { compact } });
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
    setProjectWorkforceLoading(projectPath, isLoading) {
      if (isLoading) loadingPaths.add(projectPath);
      else loadingPaths.delete(projectPath);
      harness.markAllDirty();
      harness.flushDirty();
    },
  };
}

test("New workspace waits for Paseo default resolution, applies default Worker, and restores exact pre-Worker settings on None", async (t) => {
  const po = makeWorker({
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
    projectWorkforces: { "/repo/a": { version: 1, workers: { po: { default: true } } } },
    workers: [po],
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
  assert.equal(env.newWorkspace.metadata[INITIAL_WORKER_METADATA_KEY], undefined);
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
  assert.equal(env.newWorkspace.metadata[INITIAL_WORKER_METADATA_KEY], undefined);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });
  assert.equal(env.composerCtrl.current.agent.metadata.keepMe, "yes");
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("New workspace restores pre-Worker defaults when default Worker uses a profile and baseline model was null", async (t) => {
  const profWorker = makeWorker({
    slug: "prof-worker",
    name: "Profile Worker",
    modelConfigMode: "profile",
    agentProfileId: "prof_1",
    provider: "",
    model: "",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_p", path: "/repo/p" }],
    projectWorkforces: { "/repo/p": { version: 1, workers: { "prof-worker": { default: true } } } },
    workers: [profWorker],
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

  assert.equal(findSelect(picker.tree()).value, "prof-worker");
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

test("Switching between multiple Workers (same-provider, cross-provider, blank fields, blank provider) then None restores original baseline", async (t) => {
  const baseline = { ...CODEX_BASELINE, options: { fast_mode: false, sandbox: "workspace" } };
  const w1 = makeWorker({
    slug: "w1",
    name: "Same Provider Custom",
    provider: "codex",
    model: "gpt-5.4-mini",
    modeId: "read-only",
    thinkingOptionId: "low",
    providerOptions: { fast_mode: true, extra_flag: "yes" },
  });
  const w2 = makeWorker({
    slug: "w2",
    name: "Cross Provider Full",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "medium",
    providerOptions: { web_search: true },
  });
  const w2Blank = makeWorker({
    slug: "w2-blank",
    name: "Cross Provider Blank Mode/Thinking",
    provider: "claude",
    model: "claude-opus-4-6",
    modeId: "",
    thinkingOptionId: "",
  });
  const w3 = makeWorker({
    slug: "w3",
    name: "Same Provider Blank Fields",
    provider: "codex",
    model: "",
  });
  const w4 = makeWorker({
    slug: "w4",
    name: "Default Provider Worker",
    provider: "",
    model: "",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_m", path: "/repo/m" }],
    projectWorkforces: {
      "/repo/m": {
        version: 1,
        workers: { w1: { default: true }, w2: {}, "w2-blank": {}, w3: {}, w4: {} },
      },
    },
    workers: [w1, w2, w2Blank, w3, w4],
    composerInit: { context: "new-workspace", ...baseline },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "w1");
  expectAgent(env, {
    provider: "codex",
    model: "gpt-5.4-mini",
    mode: "read-only",
    thinking: "low",
    slug: "w1",
  });
  assert.equal(env.composerCtrl.current.agent.options.fast_mode, true);
  assert.equal(env.composerCtrl.current.agent.options.extra_flag, "yes");

  // 1. Direct same-provider w1 -> None restores options without calling setProvider.
  const providerCallsBefore = env.composerCtrl.calls.filter((c) => c.method === "setProvider").length;
  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(
    env.composerCtrl.calls.filter((c) => c.method === "setProvider").length,
    providerCallsBefore,
  );
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...baseline, slug: undefined });

  // 2. w1 -> w2 (cross-provider full config).
  await selectValue(env, picker, "w1");
  await selectValue(env, picker, "w2");
  assert.equal(findSelect(picker.tree()).value, "w2");
  expectAgent(env, {
    provider: "antigravity",
    model: "gemini-3-pro",
    mode: "auto",
    thinking: "medium",
    slug: "w2",
  });
  assert.equal(env.composerCtrl.current.agent.options.web_search, true);

  // 3. w2 -> w2-blank (cross-provider blank mode/thinking keeps claude defaults).
  await selectValue(env, picker, "w2-blank");
  assert.equal(findSelect(picker.tree()).value, "w2-blank");
  expectAgent(env, {
    provider: "claude",
    model: "claude-opus-4-6",
    mode: "default",
    thinking: "medium",
    slug: "w2-blank",
  });

  // 4. w2-blank -> w3 (back to baseline provider with blank fields restores baseline fields).
  await selectValue(env, picker, "w3");
  assert.equal(findSelect(picker.tree()).value, "w3");
  expectAgent(env, { ...baseline, slug: "w3" });

  // 5. w3 -> w2 -> w4 (blank provider returns to baseline provider + settings).
  await selectValue(env, picker, "w2");
  assert.equal(env.composerCtrl.current.agent.provider, "antigravity");
  await selectValue(env, picker, "w4");
  assert.equal(findSelect(picker.tree()).value, "w4");
  expectAgent(env, { ...baseline, slug: "w4" });

  // 6. w4 -> w1 -> None restores original baseline.
  await selectValue(env, picker, "w1");
  expectAgent(env, { model: "gpt-5.4-mini", mode: "read-only", slug: "w1" });
  assert.equal(env.composerCtrl.current.agent.options.extra_flag, "yes");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...baseline, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Manual user edits while on None become the new baseline, while edits during an active Worker do not overwrite baseline", async (t) => {
  const w1 = makeWorker({
    slug: "w1",
    name: "W1",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_edit", path: "/repo/edit" }],
    projectWorkforces: { "/repo/edit": { version: 1, workers: { w1: { default: true } } } },
    workers: [w1],
    composerInit: {
      context: "new-workspace",
      ...CODEX_BASELINE,
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const { picker } = env.mountNewWorkspace(t);
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "w1");

  // Edits while a Worker is active must not overwrite the pre-Worker baseline.
  env.composerCtrl.patchState({ model: "gemini-custom", thinking: "high" });
  await env.harness.settle();
  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  expectAgent(env, { provider: "codex", model: "gpt-5.4", mode: "full-access", thinking: "high" });

  // Edits while on None become the new baseline.
  env.composerCtrl.patchState(CLAUDE_BASELINE);
  await env.harness.settle();
  await selectValue(env, picker, "w1");
  assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CLAUDE_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Mid-flight async switch interrupted by None aborts stale Worker apply and restores baseline", async (t) => {
  const w1 = makeWorker({
    slug: "w1",
    name: "Slow Worker",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_race", path: "/repo/race" }],
    projectWorkforces: { "/repo/race": { version: 1, workers: { w1: {} } } },
    workers: [w1],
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

  const selectW1 = findSelect(picker.tree()).onValueChange({ value: "w1" });
  assert.equal(firstBlocked, true);

  await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
  releaseFirstProvider();
  await selectW1;
  await env.harness.settle();

  assert.equal(
    env.composerCtrl.calls.some((c) => c.method === "setModel" && c.value === "gemini-3-pro"),
    false,
  );
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Switching projects on New workspace handles async workforce loading, survives tracker remounts, and clears unassigned Workers cleanly", async (t) => {
  const wA = makeWorker({
    slug: "worker-a",
    name: "Project A Worker",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
    providerOptions: { web_search: true },
  });
  const wC = makeWorker({
    slug: "worker-c",
    name: "Project C Worker",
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
    projectWorkforces: {
      "/repo/a": { version: 1, workers: { "worker-a": { default: true } } },
      "/repo/b": { version: 1, workers: { "worker-c": {} } },
      "/repo/c": { version: 1, workers: { "worker-c": { default: true } } },
      "/repo/empty": { version: 1, workers: {} },
    },
    workers: [wA, wC],
    composerInit: { context: "new-workspace", ...CODEX_BASELINE },
  });

  let tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerWorkerPicker, {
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
  assert.equal(findSelect(picker.tree()).value, "worker-a");
  expectAgent(env, { provider: "antigravity", slug: "worker-a" });

  // 1. Switch to Project B while workforce query is loading, then settle.
  env.setProjectWorkforceLoading("/repo/b", true);
  switchProject("proj_b");
  await env.harness.settle();
  assert.equal(picker.tree(), null);

  env.setProjectWorkforceLoading("/repo/b", false);
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });

  // 2. Project A -> Project C (async workforce load, default worker-c) -> None.
  switchProject("proj_a");
  await env.harness.settle();
  assert.equal(findSelect(picker.tree()).value, "worker-a");

  env.setProjectWorkforceLoading("/repo/c", true);
  switchProject("proj_c");
  await env.harness.settle();
  env.setProjectWorkforceLoading("/repo/c", false);
  await env.harness.settle();

  assert.equal(findSelect(picker.tree()).value, "worker-c");
  expectAgent(env, { provider: "claude", model: "claude-opus-4-6", slug: "worker-c" });

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });

  // 3. Project A -> Project Empty (0 assigned Workers; picker renders null).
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
  const po = makeWorker({
    slug: "po",
    name: "PO",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_dual", path: "/repo/dual" }],
    projectWorkforces: { "/repo/dual": { version: 1, workers: { po: { default: true } } } },
    workers: [po],
    composerInit: {
      context: "new-workspace",
      ...CODEX_BASELINE,
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const { tracker, picker: inlinePicker } = env.mountNewWorkspace(t);
  const overflowPicker = env.harness.mount(env.ComposerWorkerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => overflowPicker.unmount());

  await env.harness.settle();
  assert.equal(
    env.composerCtrl.calls.filter((c) => c.method === "setProvider").length,
    1,
    "Dual-mounted pickers must not double-apply default Worker",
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

test("Draft chat tab restores pre-Worker settings, strips owned inline role prefix (preserving manual edits), and resets on tab close", async (t) => {
  const w1 = makeWorker({
    slug: "inline-worker",
    name: "Inline Worker",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
    providerOptions: { web_search: true },
  });
  const w2 = makeWorker({
    slug: "second-worker",
    name: "Second Worker",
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
    workspaceWorkforces: {
      ws_1: {
        workspaceId: "ws_1",
        projectPath: "/repo/ws",
        assigned: [
          { worker: w1, isDefault: true, activeInstances: [] },
          { worker: w2, isDefault: false, activeInstances: [] },
        ],
        teams: [],
      },
    },
    composerInit: { context: "draft", ...CODEX_BASELINE, prompt: "Investigate flaky build" },
    rolePreviewBySlug: {
      "inline-worker": {
        workerSlug: "inline-worker",
        needsInlineContext: true,
        contextBlock: "[Factory Workforce Context]\nRole: Inline Worker\n[/Factory Workforce Context]",
        contextFingerprint: "fp_123",
      },
      "second-worker": {
        workerSlug: "second-worker",
        needsInlineContext: false,
        contextBlock: "",
        contextFingerprint: "fp_456",
      },
    },
  });

  const picker = env.harness.mount(env.ComposerWorkerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => picker.unmount());

  await env.harness.settle();
  assert.equal(env.composerCtrl.calls.length, 0);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.composerCtrl.current.agent.provider, "codex");

  await selectValue(env, picker, "inline-worker");
  assert.equal(findSelect(picker.tree()).value, "inline-worker");
  await findAction(picker.tree()).onPress();
  await env.harness.settle();
  assert.match(env.composerCtrl.current.prompt, /^\[Factory Workforce Context\]/);
  assert.match(env.composerCtrl.current.prompt, /Investigate flaky build$/);

  await selectValue(env, picker, "second-worker");
  assert.equal(findSelect(picker.tree()).value, "second-worker");
  assert.equal(env.composerCtrl.current.prompt, "Investigate flaky build");

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.composerCtrl.current.prompt, "Investigate flaky build");
  expectAgent(env, { ...CODEX_BASELINE, slug: undefined });

  // Manually editing the inserted role block stops auto-stripping when switching to None.
  await selectValue(env, picker, "inline-worker");
  await findAction(picker.tree()).onPress();
  await env.harness.settle();
  const editedPrompt = env.composerCtrl.current.prompt.replace("Role: Inline Worker", "Role: Custom");
  env.composerCtrl.patchState({}, editedPrompt);
  await env.harness.settle();

  await selectValue(env, picker, EMPTY_SELECT_VALUE);
  assert.equal(env.composerCtrl.current.prompt, editedPrompt);
  assert.equal(env.composerCtrl.current.agent.provider, "codex");

  // Closing the draft tab cleans up its scope state so a new draft captures fresh defaults.
  picker.unmount();
  await env.harness.settle();
  env.composerCtrl.patchState({ ...CLAUDE_BASELINE, metadata: {} }, "Second draft prompt");

  const picker2 = env.harness.mount(env.ComposerWorkerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  t.after(() => picker2.unmount());
  await env.harness.settle();
  await selectValue(env, picker2, "inline-worker");
  await selectValue(env, picker2, EMPTY_SELECT_VALUE);

  assert.equal(findSelect(picker2.tree()).value, EMPTY_SELECT_VALUE);
  expectAgent(env, { ...CLAUDE_BASELINE, slug: undefined });
  env.composerCtrl.assertNoInvalidResetCalls();
});

test("Compact New workspace never mutates composer settings and clears initial-worker metadata on None", async (t) => {
  const po = makeWorker({
    slug: "po",
    name: "PO",
    provider: "antigravity",
    model: "gemini-3-pro",
    modeId: "auto",
    thinkingOptionId: "low",
  });

  const env = setupPickerEnv({
    projects: [{ id: "proj_m", path: "/repo/m" }],
    projectWorkforces: { "/repo/m": { version: 1, workers: { po: { default: true } } } },
    workers: [po],
    composerInit: { context: "new-workspace", ...CODEX_BASELINE },
  });

  const { tracker, picker } = env.mountNewWorkspace(t, true);
  await env.harness.settle();
  assert.equal(picker.tree(), null);
  assert.equal(env.composerCtrl.calls.length, 0);
  assert.equal(findSelect(tracker.tree()).value, "po");
  assert.deepEqual(env.newWorkspace.metadata[INITIAL_WORKER_METADATA_KEY], {
    workerSlug: "po",
    projectId: "proj_m",
  });

  await selectValue(env, tracker, EMPTY_SELECT_VALUE);
  assert.equal(findSelect(tracker.tree()).value, EMPTY_SELECT_VALUE);
  assert.equal(env.newWorkspace.metadata[INITIAL_WORKER_METADATA_KEY], undefined);
  assert.equal(env.composerCtrl.calls.length, 0);
});
