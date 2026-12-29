import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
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

const require = createRequire(import.meta.url);
const ts = require("typescript");

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const FRAGMENT = Symbol("Fragment");
const HOST_TAG = Symbol("HostTag");

function hostTag(name) {
  return { [HOST_TAG]: true, name };
}

function isHostTag(value) {
  return Boolean(value && typeof value === "object" && value[HOST_TAG]);
}

function depsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function createReactHarness() {
  const fnIds = new WeakMap();
  let nextFnId = 1;
  let activeInstance = null;
  const activeRoots = new Set();

  function getFnId(fn) {
    let id = fnIds.get(fn);
    if (!id) {
      id = nextFnId++;
      fnIds.set(fn, id);
    }
    return id;
  }

  function createElement(type, rawProps, maybeKey) {
    const props = { ...(rawProps ?? {}) };
    let key = null;
    if (maybeKey !== undefined && maybeKey !== null) {
      key = String(maybeKey);
    } else if (props.key !== undefined && props.key !== null) {
      key = String(props.key);
    }
    delete props.key;
    delete props.ref;
    return { __isElement: true, type, key, props };
  }

  const jsxRuntime = { Fragment: FRAGMENT, jsx: createElement, jsxs: createElement };

  const react = {
    Fragment: FRAGMENT,
    memo(Component) {
      return Component;
    },
    createElement(type, props, ...children) {
      const nextProps = { ...(props ?? {}) };
      if (children.length === 1) nextProps.children = children[0];
      else if (children.length > 1) nextProps.children = children;
      return createElement(type, nextProps);
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps);
    },
    useState(initial) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      let slot = inst.hooks[idx];
      if (!slot) {
        const value = typeof initial === "function" ? initial() : initial;
        slot = { kind: "state", value, queue: [] };
        inst.hooks[idx] = slot;
      }
      const setState = (updater) => {
        if (!inst.root.mounted) return;
        if (slot.queue.length === 0 && typeof updater !== "function") {
          if (Object.is(updater, slot.value)) return;
        }
        slot.queue.push(updater);
        inst.root.dirty = true;
      };
      return [slot.value, setState];
    },
    useRef(initial) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      let slot = inst.hooks[idx];
      if (!slot) {
        slot = { kind: "ref", ref: { current: initial } };
        inst.hooks[idx] = slot;
      }
      return slot.ref;
    },
    useMemo(factory, deps) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      let slot = inst.hooks[idx];
      if (!slot || !depsEqual(slot.deps, deps)) {
        slot = { kind: "memo", value: factory(), deps };
        inst.hooks[idx] = slot;
      }
      return slot.value;
    },
    useEffect(effect, deps) {
      const inst = activeInstance;
      const idx = inst.hookIndex++;
      let slot = inst.hooks[idx];
      if (!slot) {
        slot = { kind: "effect", deps: undefined, cleanup: undefined };
        inst.hooks[idx] = slot;
        inst.pendingEffects.push({ slot, effect, deps });
      } else if (deps === undefined || !depsEqual(slot.deps, deps)) {
        inst.pendingEffects.push({ slot, effect, deps });
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, forceRender] = react.useState(0);
      react.useEffect(() => {
        return subscribe(() => {
          forceRender((n) => n + 1);
        });
      }, [subscribe]);
      return getSnapshot();
    },
  };

  function cleanupInstance(inst) {
    for (const slot of inst.hooks) {
      if (slot && slot.kind === "effect" && typeof slot.cleanup === "function") {
        const fn = slot.cleanup;
        slot.cleanup = undefined;
        fn();
      }
    }
  }

  function applyStateQueues(inst) {
    for (const slot of inst.hooks) {
      if (!slot || slot.kind !== "state" || slot.queue.length === 0) continue;
      let next = slot.value;
      const queue = slot.queue;
      slot.queue = [];
      for (const updater of queue) {
        next = typeof updater === "function" ? updater(next) : updater;
      }
      slot.value = next;
    }
  }

  function mount(Component, initialProps) {
    let currentProps = initialProps;
    let currentTree = null;
    let instances = new Map();
    const rootState = { mounted: true, dirty: false };

    function renderNode(node, parentPath, slotKey, nextInstances, pendingEffects) {
      if (node === null || node === undefined || typeof node === "boolean") return null;
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) {
        const out = [];
        for (let i = 0; i < node.length; i += 1) {
          const rendered = renderNode(
            node[i],
            `${parentPath}/${slotKey}`,
            `a:${i}`,
            nextInstances,
            pendingEffects,
          );
          if (rendered !== null) out.push(rendered);
        }
        return out;
      }
      if (!node.__isElement) return node;

      const effSlot = node.key !== null ? `k:${node.key}` : slotKey;
      const childPath = `${parentPath}/${effSlot}`;

      if (node.type === FRAGMENT) {
        const rawChildren = node.props.children;
        const childList = Array.isArray(rawChildren) ? rawChildren : [rawChildren];
        const renderedChildren = [];
        for (let i = 0; i < childList.length; i += 1) {
          const child = renderNode(
            childList[i],
            `${childPath}:frag`,
            `i:${i}`,
            nextInstances,
            pendingEffects,
          );
          if (Array.isArray(child)) renderedChildren.push(...child);
          else if (child !== null) renderedChildren.push(child);
        }
        return { type: "__fragment__", key: node.key, props: {}, children: renderedChildren };
      }

      if (typeof node.type === "function") {
        const instKey = `${childPath}:fn:${getFnId(node.type)}`;
        let inst = instances.get(instKey);
        if (!inst) {
          inst = { hooks: [], hookIndex: 0, pendingEffects: [], root: rootState };
        } else {
          applyStateQueues(inst);
        }
        inst.hookIndex = 0;
        inst.pendingEffects = [];
        nextInstances.set(instKey, inst);

        const prevActive = activeInstance;
        activeInstance = inst;
        let output;
        try {
          output = node.type(node.props);
        } finally {
          activeInstance = prevActive;
        }
        if (inst.pendingEffects.length > 0) {
          pendingEffects.push(...inst.pendingEffects);
        }
        return renderNode(output, instKey, "r", nextInstances, pendingEffects);
      }

      const hostName = isHostTag(node.type) ? node.type.name : String(node.type);
      const { children: rawChildren, ...restProps } = node.props;
      const childList =
        rawChildren === undefined ? [] : Array.isArray(rawChildren) ? rawChildren : [rawChildren];
      const renderedChildren = [];
      for (let i = 0; i < childList.length; i += 1) {
        const child = renderNode(
          childList[i],
          `${childPath}:${hostName}`,
          `i:${i}`,
          nextInstances,
          pendingEffects,
        );
        if (Array.isArray(child)) renderedChildren.push(...child);
        else if (child !== null) renderedChildren.push(child);
      }
      return { type: hostName, key: node.key, props: restProps, children: renderedChildren };
    }

    function commit() {
      const nextInstances = new Map();
      const pendingEffects = [];
      rootState.dirty = false;

      currentTree = renderNode(
        createElement(Component, currentProps),
        "root",
        "0",
        nextInstances,
        pendingEffects,
      );

      for (const [key, prevInst] of instances) {
        if (!nextInstances.has(key)) cleanupInstance(prevInst);
      }
      instances = nextInstances;

      for (const entry of pendingEffects) {
        if (typeof entry.slot.cleanup === "function") {
          const fn = entry.slot.cleanup;
          entry.slot.cleanup = undefined;
          fn();
        }
        entry.slot.deps = entry.deps;
        const cleanup = entry.effect();
        if (typeof cleanup === "function") {
          entry.slot.cleanup = cleanup;
        }
      }
    }

    function flush() {
      let passes = 0;
      do {
        if (!rootState.mounted) return currentTree;
        passes += 1;
        if (passes > 30) {
          throw new Error("React harness exceeded 30 render/effect flush passes");
        }
        commit();
      } while (rootState.dirty);
      return currentTree;
    }

    const handle = {
      tree() {
        return currentTree;
      },
      rerender(nextProps = currentProps) {
        currentProps = nextProps;
        return flush();
      },
      markDirty() {
        if (rootState.mounted) rootState.dirty = true;
      },
      isDirty() {
        return rootState.mounted && rootState.dirty;
      },
      flush,
      flushIfDirty() {
        if (rootState.mounted && rootState.dirty) {
          flush();
          return true;
        }
        return false;
      },
      unmount() {
        if (!rootState.mounted) return;
        rootState.mounted = false;
        activeRoots.delete(handle);
        for (const [, inst] of instances) cleanupInstance(inst);
        instances = new Map();
        currentTree = null;
      },
    };

    activeRoots.add(handle);
    flush();
    return handle;
  }

  function markAllDirty() {
    for (const root of activeRoots) root.markDirty();
  }

  function flushDirty() {
    for (let pass = 0; pass < 10; pass += 1) {
      let flushedAny = false;
      for (const root of Array.from(activeRoots)) {
        if (root.flushIfDirty()) flushedAny = true;
      }
      if (!flushedAny) break;
    }
  }

  async function settle(turns = 4) {
    for (let i = 0; i < turns; i += 1) {
      flushDirty();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushDirty();
    }
  }

  return { react, jsxRuntime, mount, markAllDirty, flushDirty, settle };
}

function findNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (predicate(tree)) out.push(tree);
  if (Array.isArray(tree.children)) {
    for (const child of tree.children) findNodes(child, predicate, out);
  }
  return out;
}

function findSelect(tree) {
  const matches = findNodes(tree, (node) => node.type === "Select");
  assert.equal(matches.length, 1, `Expected 1 Select, found ${matches.length}`);
  return matches[0].props;
}

function findAction(tree) {
  const matches = findNodes(tree, (node) => node.type === "Action");
  assert.equal(matches.length, 1, `Expected 1 Action, found ${matches.length}`);
  return matches[0].props;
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

/**
 * Faithful PluginComposer model matching Paseo's real `draftComposerAgent` semantics:
 * - Every mutation replaces the snapshot object (matching React `useComposer()`).
 * - `setProvider(p)` applies synchronously on invocation before resolving and resets
 *   model/mode/thinking/options to provider `p`'s defaults (`onSelectProviderAndModel(p, "")`).
 * - `setMode("")` and `setThinking("")` write `""` verbatim (matching Paseo's form state bug
 *   where empty strings persist and cause pickers to drop to their first entry).
 * - `setOptions(patch)` replaces keys and removes agent-owned overrides on `null`
 *   (falling back to provider defaults for known default keys).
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
  let state = {
    context,
    prompt,
    attachments: [],
    agent: {
      provider,
      model,
      mode,
      thinking,
      options: { ...options },
      metadata: { ...metadata },
    },
  };
  let setProviderHook = null;

  function buildSnapshot() {
    return {
      context: state.context,
      prompt: state.prompt,
      attachments: state.attachments,
      agent: {
        provider: state.agent.provider,
        model: state.agent.model,
        mode: state.agent.mode,
        thinking: state.agent.thinking,
        options: { ...state.agent.options },
        metadata: { ...state.agent.metadata },
      },
      setPrompt(text) {
        calls.push({ method: "setPrompt", value: text });
        state = { ...state, prompt: text };
        current = buildSnapshot();
        onChange();
      },
      insertText(text) {
        calls.push({ method: "insertText", value: text });
        state = { ...state, prompt: `${state.prompt}${text}` };
        current = buildSnapshot();
        onChange();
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
        // Paseo's draftComposerAgent applies provider state synchronously on invocation
        // before its returned Promise resolves.
        state = {
          ...state,
          agent: {
            ...state.agent,
            provider: nextProvider,
            model: spec.defaultModel,
            mode: spec.defaultMode,
            thinking: spec.defaultThinking,
            options: { ...spec.defaultOptions },
          },
        };
        current = buildSnapshot();
        onChange();
        if (setProviderHook) {
          await setProviderHook(nextProvider);
        }
      },
      async setModel(nextModel) {
        calls.push({ method: "setModel", value: nextModel });
        state = {
          ...state,
          agent: { ...state.agent, model: nextModel },
        };
        current = buildSnapshot();
        onChange();
      },
      async setMode(nextMode) {
        calls.push({ method: "setMode", value: nextMode });
        state = {
          ...state,
          agent: { ...state.agent, mode: nextMode },
        };
        current = buildSnapshot();
        onChange();
      },
      async setThinking(nextThinking) {
        calls.push({ method: "setThinking", value: nextThinking });
        state = {
          ...state,
          agent: { ...state.agent, thinking: nextThinking },
        };
        current = buildSnapshot();
        onChange();
      },
      async setOptions(patch) {
        calls.push({ method: "setOptions", value: { ...patch } });
        const spec = catalog[state.agent.provider] ?? { defaultOptions: {} };
        const nextOptions = { ...state.agent.options };
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) {
            if (Object.hasOwn(spec.defaultOptions, key)) {
              nextOptions[key] = spec.defaultOptions[key];
            } else {
              delete nextOptions[key];
            }
          } else {
            nextOptions[key] = value;
          }
        }
        state = {
          ...state,
          agent: { ...state.agent, options: nextOptions },
        };
        current = buildSnapshot();
        onChange();
      },
      async setMetadata(patch) {
        calls.push({ method: "setMetadata", value: { ...patch } });
        const nextMetadata = { ...state.agent.metadata };
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete nextMetadata[key];
          else nextMetadata[key] = value;
        }
        state = {
          ...state,
          agent: { ...state.agent, metadata: nextMetadata },
        };
        current = buildSnapshot();
        onChange();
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
    // Simulate Paseo hydrating defaults or the user manually editing Paseo's native controls.
    patchState(partialAgent, partialPrompt) {
      state = {
        ...state,
        ...(partialPrompt !== undefined ? { prompt: partialPrompt } : {}),
        agent: {
          ...state.agent,
          ...partialAgent,
          ...(partialAgent.options ? { options: { ...partialAgent.options } } : {}),
          ...(partialAgent.metadata ? { metadata: { ...partialAgent.metadata } } : {}),
        },
      };
      current = buildSnapshot();
      onChange();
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
    useProjectTeam: (projectPath) => {
      if (projectPath && loadingPaths.has(projectPath)) {
        return { data: undefined, isLoading: true };
      }
      return {
        data: projectPath ? projectTeamDataByPath[projectPath] : undefined,
        isLoading: false,
      };
    },
    useWorkspaceTeam: (workspaceId) => ({
      data: workspaceId ? workspaceTeams[workspaceId] : undefined,
      isLoading: false,
    }),
  };

  const i18nStub = {
    useTeamTranslation: () => ({ locale: "en", t: defaultEnglishT }),
  };

  const projectContextStore = transpileAndLoad("client/project-context-store.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": { useNewWorkspace: () => newWorkspace },
    "@getpaseo/plugin/client/ui": { Select: hostTag("Select") },
    "../shared/types": { getDefaultProjectEngineerSlug, INITIAL_ENGINEER_METADATA_KEY },
    "./host-data": hostDataStub,
    "./i18n": i18nStub,
  });

  const clientMock = {
    workspaceLayout(wsId) {
      const ws = workspaces.find((entry) => entry.id === wsId);
      return {
        get: () => ws?.layout ?? { focusedTabId: null, tabs: [] },
      };
    },
  };

  const { createComposerEngineerPicker } = transpileAndLoad("client/composer-engineer-picker.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": {
      useComposer: () => currentComposer,
      useRpc: () => async ({ engineerSlug }) => rolePreviewBySlug[engineerSlug] ?? null,
      useWorkspaces: () => workspaces,
    },
    "@getpaseo/plugin/client/ui": {
      Action: hostTag("Action"),
      Select: hostTag("Select"),
    },
    "@tanstack/react-query": {
      useQuery: ({ queryKey, enabled }) => {
        const slug = queryKey?.[2] ?? "";
        return {
          data: enabled ? (rolePreviewBySlug[slug] ?? null) : null,
          isLoading: false,
        };
      },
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

  const ComposerEngineerPicker = createComposerEngineerPicker(clientMock);

  return {
    harness,
    composerCtrl,
    newWorkspace,
    NewWorkspaceProjectTracker: projectContextStore.NewWorkspaceProjectTracker,
    ComposerEngineerPicker,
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

test("New workspace waits for Paseo default resolution, applies default Engineer, and restores exact pre-Engineer settings on None", async () => {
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
    projectTeams: {
      "/repo/a": { version: 1, engineers: { po: { default: true } } },
    },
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

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  try {
    await env.harness.settle();
    // Must wait until Paseo finishes resolving initial provider defaults.
    assert.equal(env.composerCtrl.calls.length, 0);
    assert.equal(env.composerCtrl.current.agent.provider, null);

    // Paseo finishes resolving initial defaults / last-used settings.
    env.composerCtrl.patchState({
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: true, sandbox: "workspace" },
    });
    await env.harness.settle();

    // Default Engineer is auto-applied cleanly without leaking mobile initial-engineer metadata.
    assert.equal(findSelect(picker.tree()).value, "po");
    assert.equal(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
    assert.equal(env.composerCtrl.current.agent.provider, "antigravity");
    assert.equal(env.composerCtrl.current.agent.model, "gemini-3-pro");
    assert.equal(env.composerCtrl.current.agent.mode, "auto");
    assert.equal(env.composerCtrl.current.agent.thinking, "low");
    assert.equal(env.composerCtrl.current.agent.options.web_search, true);
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "po");
    assert.equal(env.composerCtrl.current.agent.metadata.keepMe, "yes");

    // User switches dropdown to "None (standard session)".
    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();

    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: true,
      sandbox: "workspace",
    });
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);
    assert.equal(env.composerCtrl.current.agent.metadata.keepMe, "yes");
    env.composerCtrl.assertNoInvalidResetCalls();
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});

test("New workspace restores pre-Engineer defaults when default Engineer uses a profile and baseline model was null", async () => {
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
    projectTeams: {
      "/repo/p": { version: 1, engineers: { "prof-eng": { default: true } } },
    },
    engineers: [profEng],
    profiles: [],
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

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  try {
    await env.harness.settle();
    // Waits while profiles are still loading.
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
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4-mini");
    assert.equal(env.composerCtrl.current.agent.mode, "read-only");
    assert.equal(env.composerCtrl.current.agent.thinking, "low");
    assert.equal(env.composerCtrl.current.agent.options.fast_mode, true);

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();

    // Calling setProvider("codex") lets Paseo resolve its default model instead of keeping gpt-5.4-mini.
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4-default");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.equal(env.composerCtrl.current.agent.options.fast_mode, false);
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);
    env.composerCtrl.assertNoInvalidResetCalls();
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});

test("Switching between multiple Engineers (same-provider, cross-provider, blank fields, blank provider) then None restores original baseline", async () => {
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
    providerOptions: {},
  });
  const e3 = makeEngineer({
    slug: "e3",
    name: "Same Provider Blank Fields",
    provider: "codex",
    model: "",
    modeId: "",
    thinkingOptionId: "",
    providerOptions: {},
  });
  const e4 = makeEngineer({
    slug: "e4",
    name: "Default Provider Engineer",
    provider: "",
    model: "",
    modeId: "",
    thinkingOptionId: "",
    providerOptions: {},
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
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: false, sandbox: "workspace" },
    },
  });

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  try {
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e1");
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4-mini");
    assert.equal(env.composerCtrl.current.agent.mode, "read-only");
    assert.equal(env.composerCtrl.current.agent.thinking, "low");
    assert.equal(env.composerCtrl.current.agent.options.fast_mode, true);
    assert.equal(env.composerCtrl.current.agent.options.extra_flag, "yes");
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "e1");

    // 1. Direct same-provider e1 -> None restores options via setOptions (without relying on setProvider).
    const providerCallsBeforeSameNone = env.composerCtrl.calls.filter(
      (c) => c.method === "setProvider",
    ).length;
    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(
      env.composerCtrl.calls.filter((c) => c.method === "setProvider").length,
      providerCallsBeforeSameNone,
    );
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: false,
      sandbox: "workspace",
    });

    // 2. Re-select e1, then switch e1 -> e2 (cross-provider full config).
    await findSelect(picker.tree()).onValueChange({ value: "e1" });
    await env.harness.settle();
    await findSelect(picker.tree()).onValueChange({ value: "e2" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e2");
    assert.equal(env.composerCtrl.current.agent.provider, "antigravity");
    assert.equal(env.composerCtrl.current.agent.model, "gemini-3-pro");
    assert.equal(env.composerCtrl.current.agent.mode, "auto");
    assert.equal(env.composerCtrl.current.agent.thinking, "medium");
    assert.equal(env.composerCtrl.current.agent.options.web_search, true);
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "e2");

    // 3. Switch e2 -> e2-blank (cross-provider with blank mode/thinking: must use claude defaults, not codex/antigravity or "").
    await findSelect(picker.tree()).onValueChange({ value: "e2-blank" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e2-blank");
    assert.equal(env.composerCtrl.current.agent.provider, "claude");
    assert.equal(env.composerCtrl.current.agent.model, "claude-opus-4-6");
    assert.equal(env.composerCtrl.current.agent.mode, "default");
    assert.equal(env.composerCtrl.current.agent.thinking, "medium");
    assert.equal(
      env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug,
      "e2-blank",
    );

    // 4. Switch e2-blank -> e3 (back to baseline provider with blank fields: must restore baseline fields, not "" or e1's stale values).
    await findSelect(picker.tree()).onValueChange({ value: "e3" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e3");
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: false,
      sandbox: "workspace",
    });
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "e3");

    // 5. Switch e3 -> e2 -> e4 (blank provider "Default provider" after cross-provider e2).
    await findSelect(picker.tree()).onValueChange({ value: "e2" });
    await env.harness.settle();
    assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

    await findSelect(picker.tree()).onValueChange({ value: "e4" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e4");
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: false,
      sandbox: "workspace",
    });
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "e4");

    // 6. Switch back to e1, verify e1 applied, then select None: must restore original pre-Engineer baseline.
    await findSelect(picker.tree()).onValueChange({ value: "e1" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e1");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4-mini");
    assert.equal(env.composerCtrl.current.agent.mode, "read-only");
    assert.equal(env.composerCtrl.current.agent.options.extra_flag, "yes");

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();

    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: false,
      sandbox: "workspace",
    });
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);
    env.composerCtrl.assertNoInvalidResetCalls();
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});

test("Manual user edits while on None become the new baseline, while edits during an active Engineer do not overwrite baseline", async () => {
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
    projectTeams: {
      "/repo/edit": { version: 1, engineers: { e1: { default: true } } },
    },
    engineers: [e1],
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  try {
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e1");

    // Tweaking Paseo controls while an Engineer is active must not replace the pre-Engineer baseline.
    env.composerCtrl.patchState({ model: "gemini-custom", thinking: "high" });
    await env.harness.settle();

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");

    // User manually picks different Paseo controls while on None -> becomes new baseline.
    env.composerCtrl.patchState({
      provider: "claude",
      model: "claude-opus-4-6",
      mode: "plan",
      thinking: "max",
      options: { effort: "high" },
    });
    await env.harness.settle();

    await findSelect(picker.tree()).onValueChange({ value: "e1" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "e1");
    assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "claude");
    assert.equal(env.composerCtrl.current.agent.model, "claude-opus-4-6");
    assert.equal(env.composerCtrl.current.agent.mode, "plan");
    assert.equal(env.composerCtrl.current.agent.thinking, "max");
    assert.deepEqual(env.composerCtrl.current.agent.options, { effort: "high" });
    env.composerCtrl.assertNoInvalidResetCalls();
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});

test("Mid-flight async switch interrupted by None aborts stale Engineer apply and restores baseline", async () => {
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
    projectTeams: {
      "/repo/race": { version: 1, engineers: { e1: {} } },
    },
    engineers: [e1],
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: true, sandbox: "workspace" },
    },
  });

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  try {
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

    const selectE1Promise = findSelect(picker.tree()).onValueChange({ value: "e1" });
    assert.equal(firstBlocked, true);

    // User immediately clicks None while E1's setProvider is still in flight.
    const selectNonePromise = findSelect(picker.tree()).onValueChange({
      value: EMPTY_SELECT_VALUE,
    });
    await selectNonePromise;
    releaseFirstProvider();
    await selectE1Promise;
    await env.harness.settle();

    // Stale E1 continuation must abort cleanly after its deferred setProvider settles.
    assert.equal(
      env.composerCtrl.calls.some((c) => c.method === "setModel" && c.value === "gemini-3-pro"),
      false,
    );
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: true,
      sandbox: "workspace",
    });
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);
    env.composerCtrl.assertNoInvalidResetCalls();
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});

test("Switching projects on New workspace handles async team loading, survives tracker remounts, and clears unassigned Engineers cleanly", async () => {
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
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: true, sandbox: "workspace" },
    },
  });

  let tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  function switchProject(projectId) {
    // Paseo remounts addNewWorkspaceItem components when switching projects on New workspace.
    tracker.unmount();
    env.newWorkspace.project = { id: projectId, name: projectId };
    tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
    env.harness.flushDirty();
  }

  try {
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "eng-a");
    assert.equal(env.composerCtrl.current.agent.provider, "antigravity");
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "eng-a");

    // 1. Switch to Project B while its project team query is briefly loading.
    env.setProjectTeamLoading("/repo/b", true);
    switchProject("proj_b");
    await env.harness.settle();
    // While loading, picker waits cleanly instead of clobbering state prematurely.
    assert.equal(picker.tree(), null);

    env.setProjectTeamLoading("/repo/b", false);
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: true,
      sandbox: "workspace",
    });

    // 2. Switch to Project A (eng-a auto-applied) -> Project C (async team load, default eng-c) -> None.
    switchProject("proj_a");
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "eng-a");

    env.setProjectTeamLoading("/repo/c", true);
    switchProject("proj_c");
    await env.harness.settle();
    env.setProjectTeamLoading("/repo/c", false);
    await env.harness.settle();

    assert.equal(findSelect(picker.tree()).value, "eng-c");
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY]?.engineerSlug, "eng-c");
    assert.equal(env.composerCtrl.current.agent.provider, "claude");
    assert.equal(env.composerCtrl.current.agent.model, "claude-opus-4-6");

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");

    // 3. Switch to Project A (eng-a active) -> Project Empty (0 assigned Engineers; picker renders null).
    switchProject("proj_a");
    await env.harness.settle();
    assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

    switchProject("proj_empty");
    await env.harness.settle();
    assert.equal(picker.tree(), null);
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    env.composerCtrl.assertNoInvalidResetCalls();
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});

test("Dual-mounted inline and overflow sheet pickers avoid double-apply and reset cleanly when New workspace closes", async () => {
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
    projectTeams: {
      "/repo/dual": { version: 1, engineers: { po: { default: true } } },
    },
    engineers: [po],
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: false, sandbox: "default" },
    },
  });

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
  const inlinePicker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });
  const overflowPicker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: false },
  });

  try {
    await env.harness.settle();
    const providerCalls = env.composerCtrl.calls.filter((c) => c.method === "setProvider");
    assert.equal(providerCalls.length, 1, "Dual-mounted pickers must not double-apply default Engineer");
    assert.equal(findSelect(inlinePicker.tree()).value, "po");
    assert.equal(findSelect(overflowPicker.tree()).value, "po");

    // Closing the overflow sheet while inline stays mounted preserves baseline.
    overflowPicker.unmount();
    await env.harness.settle();

    await findSelect(inlinePicker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(findSelect(inlinePicker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");

    // Closing New workspace completely resets session state; re-opening captures fresh Paseo defaults.
    inlinePicker.unmount();
    tracker.unmount();
    await env.harness.settle();

    env.composerCtrl.patchState({
      provider: "claude",
      model: "claude-opus-4-6",
      mode: "plan",
      thinking: "max",
      options: { effort: "high" },
      metadata: {},
    });

    const tracker2 = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: false } });
    const inlinePicker2 = env.harness.mount(env.ComposerEngineerPicker, {
      host: { id: "host_1" },
      layout: { compact: false },
    });
    try {
      await env.harness.settle();
      assert.equal(findSelect(inlinePicker2.tree()).value, "po");
      assert.equal(env.composerCtrl.current.agent.provider, "antigravity");

      await findSelect(inlinePicker2.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
      await env.harness.settle();
      assert.equal(findSelect(inlinePicker2.tree()).value, EMPTY_SELECT_VALUE);
      assert.equal(env.composerCtrl.current.agent.provider, "claude");
      assert.equal(env.composerCtrl.current.agent.model, "claude-opus-4-6");
      assert.equal(env.composerCtrl.current.agent.mode, "plan");
      assert.equal(env.composerCtrl.current.agent.thinking, "max");
      env.composerCtrl.assertNoInvalidResetCalls();
    } finally {
      inlinePicker2.unmount();
      tracker2.unmount();
    }
  } finally {
    overflowPicker.unmount();
    inlinePicker.unmount();
    tracker.unmount();
  }
});

test("Draft chat tab restores pre-Engineer settings, strips owned inline role prefix (preserving manual edits), and resets on tab close", async () => {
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
    composerInit: {
      context: "draft",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: true, sandbox: "workspace" },
      prompt: "Investigate flaky build",
    },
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

  try {
    await env.harness.settle();
    // Draft tabs never auto-apply a default Engineer.
    assert.equal(env.composerCtrl.calls.length, 0);
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");

    // Select e1 and insert its inline role context block.
    await findSelect(picker.tree()).onValueChange({ value: "inline-eng" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "inline-eng");
    await findAction(picker.tree()).onPress();
    await env.harness.settle();
    assert.match(env.composerCtrl.current.prompt, /^\[Engineering Team Context\]/);
    assert.match(env.composerCtrl.current.prompt, /Investigate flaky build$/);

    // Switch e1 -> e2 -> None: owned prefix stripped, user text kept, pre-Engineer settings restored.
    await findSelect(picker.tree()).onValueChange({ value: "second-eng" });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, "second-eng");
    assert.equal(env.composerCtrl.current.prompt, "Investigate flaky build");

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(findSelect(picker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.composerCtrl.current.prompt, "Investigate flaky build");
    assert.equal(env.composerCtrl.current.agent.provider, "codex");
    assert.equal(env.composerCtrl.current.agent.model, "gpt-5.4");
    assert.equal(env.composerCtrl.current.agent.mode, "full-access");
    assert.equal(env.composerCtrl.current.agent.thinking, "high");
    assert.deepEqual(env.composerCtrl.current.agent.options, {
      fast_mode: true,
      sandbox: "workspace",
    });
    assert.equal(env.composerCtrl.current.agent.metadata[ENGINEER_METADATA_KEY], undefined);

    // Manually editing the inserted role block stops auto-stripping when switching to None.
    await findSelect(picker.tree()).onValueChange({ value: "inline-eng" });
    await env.harness.settle();
    await findAction(picker.tree()).onPress();
    await env.harness.settle();
    const editedPrompt = env.composerCtrl.current.prompt.replace("Role: Inline Eng", "Role: Custom");
    env.composerCtrl.patchState({}, editedPrompt);
    await env.harness.settle();

    await findSelect(picker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(env.composerCtrl.current.prompt, editedPrompt);
    assert.equal(env.composerCtrl.current.agent.provider, "codex");

    // Closing the draft tab cleans up its scope state so a new draft tab captures fresh defaults.
    picker.unmount();
    await env.harness.settle();

    env.composerCtrl.patchState(
      {
        provider: "claude",
        model: "claude-opus-4-6",
        mode: "plan",
        thinking: "max",
        options: { effort: "high" },
        metadata: {},
      },
      "Second draft prompt",
    );

    const picker2 = env.harness.mount(env.ComposerEngineerPicker, {
      host: { id: "host_1" },
      layout: { compact: false },
    });
    try {
      await env.harness.settle();
      await findSelect(picker2.tree()).onValueChange({ value: "inline-eng" });
      await env.harness.settle();
      await findSelect(picker2.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
      await env.harness.settle();

      assert.equal(findSelect(picker2.tree()).value, EMPTY_SELECT_VALUE);
      assert.equal(env.composerCtrl.current.agent.provider, "claude");
      assert.equal(env.composerCtrl.current.agent.model, "claude-opus-4-6");
      assert.equal(env.composerCtrl.current.agent.mode, "plan");
      assert.equal(env.composerCtrl.current.agent.thinking, "max");
      assert.deepEqual(env.composerCtrl.current.agent.options, { effort: "high" });
      env.composerCtrl.assertNoInvalidResetCalls();
    } finally {
      picker2.unmount();
    }
  } finally {
    picker.unmount();
  }
});

test("Compact New workspace never mutates composer settings and clears initial-engineer metadata on None", async () => {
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
    projectTeams: {
      "/repo/m": { version: 1, engineers: { po: { default: true } } },
    },
    engineers: [po],
    composerInit: {
      context: "new-workspace",
      provider: "codex",
      model: "gpt-5.4",
      mode: "full-access",
      thinking: "high",
      options: { fast_mode: true, sandbox: "workspace" },
    },
  });

  const tracker = env.harness.mount(env.NewWorkspaceProjectTracker, { layout: { compact: true } });
  const picker = env.harness.mount(env.ComposerEngineerPicker, {
    host: { id: "host_1" },
    layout: { compact: true },
  });

  try {
    await env.harness.settle();
    assert.equal(picker.tree(), null);
    assert.equal(env.composerCtrl.calls.length, 0);
    assert.equal(findSelect(tracker.tree()).value, "po");
    assert.deepEqual(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], {
      engineerSlug: "po",
      projectId: "proj_m",
    });

    await findSelect(tracker.tree()).onValueChange({ value: EMPTY_SELECT_VALUE });
    await env.harness.settle();
    assert.equal(findSelect(tracker.tree()).value, EMPTY_SELECT_VALUE);
    assert.equal(env.newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
    assert.equal(env.composerCtrl.calls.length, 0);
  } finally {
    picker.unmount();
    tracker.unmount();
  }
});
