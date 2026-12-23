import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import {
  formatBytes,
  formatKnowledgeFileLabel,
  getErrorMessage,
  isConflictError,
  knowledgeFileKey,
  knowledgeFilesEqual,
  knowledgeTargetSignature,
  normalizeKnowledgeTarget,
} from "../client/knowledge-data.ts";
import {
  ENGINEER_SLUG_REGEX,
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

const FRAGMENT = Symbol("Fragment");
const HOST_TAG = Symbol("HostTag");

function hostTag(name) {
  return { [HOST_TAG]: true, name };
}

function isHostTag(value) {
  return Boolean(value && typeof value === "object" && value[HOST_TAG]);
}

function createTestTheme() {
  return {
    colors: {
      surface0: "#111111",
      surface1: "#1a1a1a",
      surface2: "#242424",
      border: "#333333",
      foreground: "#f5f5f5",
      foregroundMuted: "#9ca3af",
      accent: "#3b82f6",
      accentForeground: "#ffffff",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
      statusSuccess: "#22c55e",
    },
  };
}

function depsEqual(prev, next) {
  if (!prev || !next) return false;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

function createReactHarness() {
  const fnIds = new WeakMap();
  let nextFnId = 1;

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
    const ref = props.ref ?? null;
    delete props.ref;
    return {
      __isElement: true,
      type,
      key,
      ref,
      props,
    };
  }

  const jsxRuntime = {
    Fragment: FRAGMENT,
    jsx: createElement,
    jsxs: createElement,
  };

  let activeInstance = null;
  let dirty = false;
  let mounted = true;

  const react = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const nextProps = { ...(props ?? {}) };
      if (children.length === 1) {
        nextProps.children = children[0];
      } else if (children.length > 1) {
        nextProps.children = children;
      }
      return createElement(type, nextProps);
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
        if (!mounted) return;
        if (slot.queue.length === 0 && typeof updater !== "function") {
          if (Object.is(updater, slot.value)) return;
        }
        slot.queue.push(updater);
        dirty = true;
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
    let hostRefs = new Map();
    mounted = true;

    function renderNode(node, parentPath, slotKey, nextInstances, nextHostRefs, pendingEffects) {
      if (node === null || node === undefined || typeof node === "boolean") {
        return null;
      }
      if (typeof node === "string" || typeof node === "number") {
        return String(node);
      }
      if (Array.isArray(node)) {
        const out = [];
        for (let i = 0; i < node.length; i += 1) {
          const rendered = renderNode(
            node[i],
            `${parentPath}/${slotKey}`,
            `a:${i}`,
            nextInstances,
            nextHostRefs,
            pendingEffects,
          );
          if (rendered !== null) {
            out.push(rendered);
          }
        }
        return out;
      }
      if (!node.__isElement) {
        return node;
      }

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
            nextHostRefs,
            pendingEffects,
          );
          if (Array.isArray(child)) {
            renderedChildren.push(...child);
          } else if (child !== null) {
            renderedChildren.push(child);
          }
        }
        return {
          type: "__fragment__",
          key: node.key,
          props: {},
          children: renderedChildren,
        };
      }

      if (typeof node.type === "function") {
        const instKey = `${childPath}:fn:${getFnId(node.type)}`;
        let inst = instances.get(instKey);
        if (!inst) {
          inst = { hooks: [], hookIndex: 0, pendingEffects: [] };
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
        return renderNode(output, instKey, "r", nextInstances, nextHostRefs, pendingEffects);
      }

      const hostName = isHostTag(node.type) ? node.type.name : String(node.type);
      const { children: rawChildren, ...restProps } = node.props;
      const childList =
        rawChildren === undefined
          ? []
          : Array.isArray(rawChildren)
            ? rawChildren
            : [rawChildren];
      const renderedChildren = [];
      for (let i = 0; i < childList.length; i += 1) {
        const child = renderNode(
          childList[i],
          `${childPath}:${hostName}`,
          `i:${i}`,
          nextInstances,
          nextHostRefs,
          pendingEffects,
        );
        if (Array.isArray(child)) {
          renderedChildren.push(...child);
        } else if (child !== null) {
          renderedChildren.push(child);
        }
      }

      let refHandle = null;
      if (node.ref) {
        const refKey = `${childPath}:${hostName}`;
        const prevRefEntry = hostRefs.get(refKey);
        refHandle = prevRefEntry?.handle ?? {
          focusCount: 0,
          focus() {
            this.focusCount += 1;
          },
        };
        node.ref.current = refHandle;
        nextHostRefs.set(refKey, { ref: node.ref, handle: refHandle });
      }

      return {
        type: hostName,
        key: node.key,
        props: restProps,
        children: renderedChildren,
        ...(refHandle ? { __refHandle: refHandle } : {}),
      };
    }

    function commit() {
      const nextInstances = new Map();
      const nextHostRefs = new Map();
      const pendingEffects = [];
      dirty = false;

      currentTree = renderNode(
        createElement(Component, currentProps),
        "root",
        "0",
        nextInstances,
        nextHostRefs,
        pendingEffects,
      );

      for (const [key, prevRefEntry] of hostRefs) {
        if (!nextHostRefs.has(key) && prevRefEntry.ref) {
          prevRefEntry.ref.current = null;
        }
      }
      for (const [key, prevInst] of instances) {
        if (!nextInstances.has(key)) {
          cleanupInstance(prevInst);
        }
      }

      instances = nextInstances;
      hostRefs = nextHostRefs;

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
        if (!mounted) return currentTree;
        passes += 1;
        if (passes > 30) {
          throw new Error("React harness exceeded 30 render/effect flush passes");
        }
        commit();
      } while (dirty);
      return currentTree;
    }

    flush();

    return {
      tree() {
        return currentTree;
      },
      rerender(nextProps) {
        currentProps = nextProps;
        return flush();
      },
      act(fn) {
        const result = fn();
        flush();
        return result;
      },
      async actAsync(fn) {
        const result = await fn();
        flush();
        return result;
      },
      flush,
      unmount() {
        if (!mounted) return;
        mounted = false;
        for (const [, refEntry] of hostRefs) {
          if (refEntry.ref) refEntry.ref.current = null;
        }
        for (const [, inst] of instances) {
          cleanupInstance(inst);
        }
        instances = new Map();
        hostRefs = new Map();
        currentTree = null;
      },
    };
  }

  return { react, jsxRuntime, mount };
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

function createBaseReactNativeStub() {
  const Modal = hostTag("Modal");
  Modal.Content = hostTag("Modal.Content");
  return {
    reactNative: {
      ActivityIndicator: hostTag("ActivityIndicator"),
      Platform: { select: (obj) => obj.default ?? obj.ios },
      Pressable: hostTag("Pressable"),
      StyleSheet: {
        create: (obj) => obj,
        absoluteFillObject: {},
      },
      Text: hostTag("Text"),
      View: hostTag("View"),
    },
    ui: {
      Icon: hostTag("Icon"),
      Markdown: hostTag("Markdown"),
      Modal,
      ProjectIcon: hostTag("ProjectIcon"),
      ScrollView: hostTag("ScrollView"),
      SettingsAction: hostTag("SettingsAction"),
      SettingsCard: hostTag("SettingsCard"),
      SettingsRow: hostTag("SettingsRow"),
      SettingsSection: hostTag("SettingsSection"),
      SettingsSelect: hostTag("SettingsSelect"),
      SettingsSwitch: hostTag("SettingsSwitch"),
      SidebarRow: hostTag("SidebarRow"),
      TextInput: hostTag("TextInput"),
    },
  };
}

function loadRealTeamDialog(harness) {
  const { reactNative, ui } = createBaseReactNativeStub();
  return transpileAndLoad("client/team-dialog.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client/ui": {
      Icon: ui.Icon,
      Modal: ui.Modal,
      ScrollView: ui.ScrollView,
    },
  });
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && Array.isArray(node.children)) {
    return node.children.map(textOf).join("");
  }
  return "";
}

function findAll(root, predicate, out = []) {
  if (!root) return out;
  if (Array.isArray(root)) {
    for (const item of root) findAll(item, predicate, out);
    return out;
  }
  if (typeof root !== "object") return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) findAll(child, predicate, out);
  }
  return out;
}

function findOne(root, predicate, description = "node") {
  const matches = findAll(root, predicate);
  assert.ok(matches.length > 0, `Expected to find ${description}`);
  return matches[0];
}

function findPressableByText(root, label) {
  return findOne(
    root,
    (node) => node.type === "Pressable" && textOf(node).trim() === label,
    `Pressable with text "${label}"`,
  );
}

function maybeFindPressableByText(root, label) {
  return findAll(root, (node) => node.type === "Pressable" && textOf(node).trim() === label)[0] ?? null;
}

function findPressableByA11yLabel(root, label) {
  return findOne(
    root,
    (node) => node.type === "Pressable" && node.props?.accessibilityLabel === label,
    `Pressable with accessibilityLabel "${label}"`,
  );
}

function findTextInputByPlaceholder(root, placeholder) {
  return findOne(
    root,
    (node) => node.type === "TextInput" && node.props?.placeholder === placeholder,
    `TextInput with placeholder "${placeholder}"`,
  );
}

function findSettingsSwitchByLabel(root, label) {
  return findOne(
    root,
    (node) => node.type === "SettingsSwitch" && node.props?.label === label,
    `SettingsSwitch with label "${label}"`,
  );
}

function findBackdrop(root) {
  return findOne(
    root,
    (node) =>
      node.type === "Pressable" &&
      node.props?.accessible === false &&
      node.props?.["aria-hidden"] === true,
    "TeamDialog backdrop Pressable",
  );
}

function findOverlayRoot(root) {
  return findOne(
    root,
    (node) => node.type === "View" && typeof node.props?.onKeyDown === "function",
    "TeamDialog overlayRoot View with onKeyDown",
  );
}

function findDialogCard(root) {
  return findOne(
    root,
    (node) => node.type === "View" && node.props?.role === "dialog",
    "TeamDialog dialogCard View",
  );
}

function makeEscapeEvent(overrides = {}) {
  let prevented = false;
  let stopped = false;
  const event = {
    key: "Escape",
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    ...overrides,
  };
  return {
    event,
    wasPrevented: () => prevented,
    wasStopped: () => stopped,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 1. Settings screen registration (index.client.tsx)
// ---------------------------------------------------------------------------

test("index.client.tsx registers General settings screen that opens engineering-team on press only and cleans up", async () => {
  const harness = createReactHarness();
  const { ui } = createBaseReactNativeStub();
  const registrations = [];
  const openScreenCalls = [];
  let settingsCleanupCalls = 0;
  let syncHubDisposed = false;

  const client = {
    addScreen: () => () => {},
    addSettingsScreen(spec) {
      registrations.push(spec);
      return () => {
        settingsCleanupCalls += 1;
      };
    },
    addSidebarHeaderItem: () => () => {},
    addWorkspacePanel: () => () => {},
    addNewWorkspaceItem: () => () => {},
    addComposerItem: () => () => {},
    addComposerPillItem: () => () => {},
    addTimelineRenderer: () => () => {},
    addCommandCenterItem: () => () => {},
    openScreen(args) {
      openScreenCalls.push(args);
    },
  };

  const { default: contribute } = transpileAndLoad("index.client.tsx", {
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client/ui": {
      SettingsAction: ui.SettingsAction,
      SettingsCard: ui.SettingsCard,
      SettingsSection: ui.SettingsSection,
      SidebarRow: ui.SidebarRow,
    },
    "./client/composer-engineer-picker": { createComposerEngineerPicker: () => () => null },
    "./client/context-drift-notice": { createContextDriftPill: () => () => null },
    "./client/host-data": {
      createTeamSyncHub: () => ({
        dispose() {
          syncHubDisposed = true;
        },
      }),
      withTeamSyncHub: (_hub, Comp) => Comp,
    },
    "./client/project-context-store": { NewWorkspaceProjectTracker: () => null },
    "./client/routing-timeline-item": { createRoutingTimelineItem: () => () => null },
    "./client/slash-commands": { registerTeamSlashCommands: () => () => {} },
    "./client/team-composer-pill": { createTeamComposerPill: () => () => null },
    "./client/team-screen": { TeamScreen: () => null },
    "./client/team-workspace-panel": { TeamWorkspacePanel: () => null },
    "./client/workspace-header-team": { registerWorkspaceTeamHeaderButtons: () => () => {} },
    "./shared/types": {
      ROUTING_TIMELINE_KIND,
      ROUTING_TIMELINE_VERSION,
      RoutingTimelineDataSchema,
    },
  });

  const dispose = contribute(client);
  assert.equal(registrations.length, 1);
  const settingsSpec = registrations[0];
  assert.equal(settingsSpec.id, "general");
  assert.equal(settingsSpec.title, "General");
  assert.equal(settingsSpec.icon, "Users");
  assert.equal(typeof settingsSpec.Component, "function");

  const mounted = harness.mount(settingsSpec.Component, {});
  try {
    // Mounting must NOT auto-redirect.
    assert.deepEqual(openScreenCalls, []);

    const section = findOne(mounted.tree(), (n) => n.type === "SettingsSection", "SettingsSection");
    assert.equal(section.props.title, "Engineering Team");
    const card = findOne(section, (n) => n.type === "SettingsCard", "SettingsCard");
    const action = findOne(card, (n) => n.type === "SettingsAction", "SettingsAction");
    assert.equal(action.props.actionLabel, "Open Engineering Team");

    mounted.act(() => action.props.onPress());
    assert.deepEqual(openScreenCalls, [{ screenId: "engineering-team" }]);
  } finally {
    mounted.unmount();
  }

  await dispose();
  assert.equal(settingsCleanupCalls, 1);
  assert.equal(syncHubDisposed, true);
});

// ---------------------------------------------------------------------------
// 2. TeamDialog & DiscardConfirmation (client/team-dialog.tsx)
// ---------------------------------------------------------------------------

test("TeamDialog wide overlay handles visibility, dismissal events, Escape guards, and focus re-run", async () => {
  const harness = createReactHarness();
  const { TeamDialog, DiscardConfirmation } = loadRealTeamDialog(harness);
  const theme = createTestTheme();
  let closeCalls = 0;

  const baseProps = {
    title: "Edit Engineer",
    subtitle: "@frontend",
    open: false,
    suspended: false,
    onRequestClose: () => {
      closeCalls += 1;
    },
    theme,
    compact: false,
    platform: "web",
    children: harness.jsxRuntime.jsx(hostTag("Text"), { children: "Body content" }),
    footer: harness.jsxRuntime.jsx(hostTag("Text"), { children: "Footer content" }),
  };

  const mounted = harness.mount(TeamDialog, baseProps);
  try {
    assert.equal(mounted.tree(), null);

    mounted.rerender({ ...baseProps, open: true, suspended: true });
    assert.equal(mounted.tree(), null);

    mounted.rerender({ ...baseProps, open: true, suspended: false });
    const overlay = findOverlayRoot(mounted.tree());
    const backdrop = findBackdrop(mounted.tree());
    assert.equal(backdrop.props.tabIndex, -1);
    const dialogCard = findDialogCard(mounted.tree());
    assert.equal(dialogCard.props["aria-modal"], true);
    assert.equal(dialogCard.props["aria-label"], "Edit Engineer");
    const contentScroll = findOne(mounted.tree(), (n) => n.type === "ScrollView", "ScrollView");
    assert.equal(contentScroll.key, "content");
    assert.match(textOf(mounted.tree()), /Body content/);
    assert.match(textOf(mounted.tree()), /Footer content/);

    // Backdrop & X close
    mounted.act(() => backdrop.props.onPress());
    assert.equal(closeCalls, 1);
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Close").props.onPress());
    assert.equal(closeCalls, 2);

    // Unhandled Escape
    const esc = makeEscapeEvent();
    mounted.act(() => overlay.props.onKeyDown(esc.event));
    assert.equal(closeCalls, 3);
    assert.equal(esc.wasPrevented(), true);
    assert.equal(esc.wasStopped(), true);

    // nativeEvent-only Escape
    const nativeEsc = makeEscapeEvent({ key: undefined, nativeEvent: { key: "Escape" } });
    mounted.act(() => overlay.props.onKeyDown(nativeEsc.event));
    assert.equal(closeCalls, 4);

    // Non-Escape & already-handled Escape ignored
    mounted.act(() => overlay.props.onKeyDown({ key: "Enter" }));
    mounted.act(() =>
      overlay.props.onKeyDown({ key: "Escape", defaultPrevented: true }),
    );
    mounted.act(() =>
      overlay.props.onKeyDown({ key: "Escape", nativeEvent: { defaultPrevented: true } }),
    );
    assert.equal(closeCalls, 4);

    // Focus timer fires once on open
    await sleep(20);
    assert.equal(dialogCard.__refHandle.focusCount, 1);

    // Switching to confirmation replaces body+footer and re-runs focus
    const confirmNode = harness.jsxRuntime.jsx(DiscardConfirmation, {
      message: "Discard changes?",
      theme,
      compact: false,
      onKeepEditing: () => {},
      onDiscard: () => {},
    });
    mounted.rerender({ ...baseProps, open: true, confirmation: confirmNode });
    const confirmScroll = findOne(mounted.tree(), (n) => n.type === "ScrollView", "ScrollView");
    assert.equal(confirmScroll.key, "confirm");
    assert.equal(textOf(mounted.tree()).includes("Body content"), false);
    assert.equal(textOf(mounted.tree()).includes("Footer content"), false);
    assert.match(textOf(mounted.tree()), /Discard unsaved changes\?/);
    await sleep(20);
    assert.equal(dialogCard.__refHandle.focusCount, 2);

    // Clearing confirmation restores content+footer and re-runs focus
    mounted.rerender({ ...baseProps, open: true, confirmation: undefined });
    const restoredScroll = findOne(mounted.tree(), (n) => n.type === "ScrollView", "ScrollView");
    assert.equal(restoredScroll.key, "content");
    assert.match(textOf(mounted.tree()), /Body content/);
    assert.match(textOf(mounted.tree()), /Footer content/);
    await sleep(20);
    assert.equal(dialogCard.__refHandle.focusCount, 3);

    // Unmounting before the next timer fires cancels the pending focus call
    mounted.rerender({ ...baseProps, open: true, confirmation: confirmNode });
    const refHandle = dialogCard.__refHandle;
    mounted.unmount();
    await sleep(20);
    assert.equal(refHandle.focusCount, 3);
  } finally {
    mounted.unmount();
  }
});

test("TeamDialog compact/native modal routes onOpenChange(false) and keys Modal.Content on confirmation", () => {
  for (const hostLayout of [
    { compact: true, platform: "web" },
    { compact: false, platform: "ios" },
  ]) {
    const harness = createReactHarness();
    const { TeamDialog, DiscardConfirmation } = loadRealTeamDialog(harness);
    const theme = createTestTheme();
    let closeCalls = 0;

    const baseProps = {
      title: "Project Team",
      subtitle: "/repo/app",
      open: true,
      suspended: false,
      onRequestClose: () => {
        closeCalls += 1;
      },
      theme,
      compact: hostLayout.compact,
      platform: hostLayout.platform,
      children: harness.jsxRuntime.jsx(hostTag("Text"), { children: "Form body" }),
      footer: harness.jsxRuntime.jsx(hostTag("Text"), { children: "Form footer" }),
    };

    const mounted = harness.mount(TeamDialog, baseProps);
    try {
      const modal = findOne(mounted.tree(), (n) => n.type === "Modal", "Modal");
      const content = findOne(modal, (n) => n.type === "Modal.Content", "Modal.Content");
      assert.equal(modal.props.open, true);
      assert.equal(content.key, "content");
      assert.match(textOf(content), /\/repo\/app/);
      assert.match(textOf(content), /Form body/);
      assert.match(textOf(content), /Form footer/);

      // onOpenChange(true) ignored; onOpenChange(false) invokes onRequestClose
      mounted.act(() => modal.props.onOpenChange(true));
      assert.equal(closeCalls, 0);
      mounted.act(() => modal.props.onOpenChange(false));
      assert.equal(closeCalls, 1);

      // Suspended / hidden ignores onOpenChange(false)
      mounted.rerender({ ...baseProps, suspended: true });
      const suspendedModal = findOne(mounted.tree(), (n) => n.type === "Modal", "Modal");
      assert.equal(suspendedModal.props.open, false);
      mounted.act(() => suspendedModal.props.onOpenChange(false));
      assert.equal(closeCalls, 1);

      mounted.rerender({ ...baseProps, open: false, suspended: false });
      const closedModal = findOne(mounted.tree(), (n) => n.type === "Modal", "Modal");
      assert.equal(closedModal.props.open, false);
      mounted.act(() => closedModal.props.onOpenChange(false));
      assert.equal(closeCalls, 1);

      // Confirmation swaps keyed Modal.Content and hides subtitle/body/footer
      mounted.rerender({
        ...baseProps,
        open: true,
        confirmation: harness.jsxRuntime.jsx(DiscardConfirmation, {
          message: "Unsaved changes exist.",
          theme,
          compact: hostLayout.compact,
          onKeepEditing: () => {},
          onDiscard: () => {},
        }),
      });
      const confirmContent = findOne(
        mounted.tree(),
        (n) => n.type === "Modal.Content",
        "Modal.Content",
      );
      assert.equal(confirmContent.key, "confirm");
      assert.match(textOf(confirmContent), /Unsaved changes exist\./);
      assert.equal(textOf(confirmContent).includes("/repo/app"), false);
      assert.equal(textOf(confirmContent).includes("Form body"), false);
      assert.equal(textOf(confirmContent).includes("Form footer"), false);
    } finally {
      mounted.unmount();
    }
  }
});

test("DiscardConfirmation renders optional Save button and honors saveDisabled and busy guards", () => {
  const harness = createReactHarness();
  const { DiscardConfirmation } = loadRealTeamDialog(harness);
  const theme = createTestTheme();
  let keeps = 0;
  let discards = 0;
  let saves = 0;

  const baseProps = {
    message: "You have unsaved changes.",
    theme,
    compact: false,
    onKeepEditing: () => {
      keeps += 1;
    },
    onDiscard: () => {
      discards += 1;
    },
  };

  const mounted = harness.mount(DiscardConfirmation, baseProps);
  try {
    assert.match(textOf(mounted.tree()), /Discard unsaved changes\?/);
    assert.ok(findPressableByText(mounted.tree(), "Keep editing"));
    assert.ok(findPressableByText(mounted.tree(), "Discard"));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);

    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.equal(keeps, 1);
    assert.equal(discards, 1);

    // With onSave enabled
    mounted.rerender({
      ...baseProps,
      saveLabel: "Save & close",
      onSave: () => {
        saves += 1;
      },
    });
    const saveBtn = findPressableByText(mounted.tree(), "Save & close");
    assert.equal(saveBtn.props.disabled, false);
    assert.ok(findOne(saveBtn, (n) => n.type === "Icon" && n.props.name === "Check", "Check icon"));
    mounted.act(() => saveBtn.props.onPress());
    assert.equal(saves, 1);

    // saveDisabled blocks only Save
    mounted.rerender({
      ...baseProps,
      saveLabel: "Save & close",
      saveDisabled: true,
      onSave: () => {
        saves += 1;
      },
    });
    assert.equal(findPressableByText(mounted.tree(), "Keep editing").props.disabled, false);
    assert.equal(findPressableByText(mounted.tree(), "Discard").props.disabled, false);
    const disabledSave = findPressableByText(mounted.tree(), "Save & close");
    assert.equal(disabledSave.props.disabled, true);
    assert.deepEqual(disabledSave.props.accessibilityState, { disabled: true, busy: false });
    mounted.act(() => disabledSave.props.onPress());
    assert.equal(saves, 1);

    // busy disables all three actions and renders ActivityIndicator
    mounted.rerender({
      ...baseProps,
      saveLabel: "Save & close",
      busy: true,
      onSave: () => {
        saves += 1;
      },
    });
    assert.equal(findPressableByText(mounted.tree(), "Keep editing").props.disabled, true);
    assert.equal(findPressableByText(mounted.tree(), "Discard").props.disabled, true);
    const busySave = findPressableByText(mounted.tree(), "Save & close");
    assert.equal(busySave.props.disabled, true);
    assert.deepEqual(busySave.props.accessibilityState, { disabled: true, busy: true });
    assert.ok(findOne(busySave, (n) => n.type === "ActivityIndicator", "ActivityIndicator"));
    mounted.act(() => busySave.props.onPress());
    assert.equal(saves, 1);
  } finally {
    mounted.unmount();
  }
});

// ---------------------------------------------------------------------------
// 3. EngineerEditorModal & isEngineerDraftDirty (client/engineer-editor.tsx)
// ---------------------------------------------------------------------------

function setupEngineerEditorHarness() {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const teamDialog = loadRealTeamDialog(harness);
  const toasts = { show: [], error: [] };
  const saveState = {
    isPending: false,
    async mutateAsync() {
      return {};
    },
  };
  const emptyQuery = { data: [], isLoading: false, isFetching: false, error: null };
  const controlsQuery = { data: { controls: [], effectiveOptions: {} }, isLoading: false };
  const knowledgeDialogProps = [];

  const mod = transpileAndLoad("client/engineer-editor.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client/ui": {
      Icon: ui.Icon,
      SettingsAction: ui.SettingsAction,
      SettingsCard: ui.SettingsCard,
      SettingsRow: ui.SettingsRow,
      SettingsSection: ui.SettingsSection,
      SettingsSelect: ui.SettingsSelect,
      SettingsSwitch: ui.SettingsSwitch,
      TextInput: ui.TextInput,
      useToast: () => ({
        show: (msg, opts) => toasts.show.push({ msg, opts }),
        error: (msg) => toasts.error.push(msg),
      }),
    },
    "../shared/types": {
      ENGINEER_SLUG_REGEX,
      isGlobalMemoryEnabled,
      isGlobalSkillsEnabled,
      normalizeGuilds,
      slugify,
    },
    "./host-data": {
      useAgentProfiles: () => emptyQuery,
      useAvailableProviders: () => emptyQuery,
      useProviderControls: () => controlsQuery,
      useProviderModels: () => emptyQuery,
      useProviderModes: () => emptyQuery,
      useSaveEngineer: () => saveState,
    },
    "./knowledge-manager": {
      KnowledgeManagerDialog: (props) => {
        knowledgeDialogProps.push(props);
        return harness.jsxRuntime.jsx(hostTag("KnowledgeManagerDialogStub"), props);
      },
    },
    "./team-dialog": teamDialog,
    "./team-ui": {
      CollapsibleSectionHeader: hostTag("CollapsibleSectionHeader"),
    },
  });

  return {
    harness,
    mod,
    toasts,
    saveState,
    knowledgeDialogProps,
    theme: createTestTheme(),
  };
}

test("isEngineerDraftDirty checks all fields, normalized guilds, providerOptions order, effective global flags, and guildInput", () => {
  const { mod } = setupEngineerEditorHarness();
  const { isEngineerDraftDirty } = mod;

  const base = makeEngineer({
    guilds: ["UX", "QA"],
    providerOptions: { alpha: 1, beta: "fast", flag: true, empty: null },
  });

  assert.equal(isEngineerDraftDirty(base, { ...base, guilds: [...base.guilds], providerOptions: { ...base.providerOptions } }), false);
  assert.equal(isEngineerDraftDirty(base, base, "   "), false);
  assert.equal(isEngineerDraftDirty(base, base, "dev"), true);

  // Every persisted scalar field in custom mode triggers dirty and reverts cleanly
  const customFieldChanges = [
    ["name", "Renamed"],
    ["slug", "renamed"],
    ["goal", "New goal"],
    ["jobDescription", "New desc"],
    ["successCriteria", "All green"],
    ["whenToCall", "Always"],
    ["whatNotToDo", "Never guess"],
    ["modelConfigMode", "profile"],
    ["provider", "claude"],
    ["model", "sonnet-4"],
    ["modeId", "plan"],
    ["thinkingOptionId", "high"],
  ];
  for (const [field, value] of customFieldChanges) {
    assert.equal(isEngineerDraftDirty({ ...base, [field]: value }, base), true, `Expected dirty for ${field}`);
    assert.equal(isEngineerDraftDirty({ ...base, [field]: base[field] }, base), false, `Expected clean after reverting ${field}`);
  }

  // Inactive model-mode fields are ignored; active profile agentProfileId is checked
  assert.equal(isEngineerDraftDirty({ ...base, agentProfileId: "prof_1" }, base), false);
  const profileBase = { ...base, modelConfigMode: "profile", agentProfileId: "prof_0" };
  assert.equal(isEngineerDraftDirty({ ...profileBase, agentProfileId: "prof_1" }, profileBase), true);
  assert.equal(isEngineerDraftDirty({ ...profileBase, agentProfileId: "prof_0" }, profileBase), false);
  assert.equal(isEngineerDraftDirty({ ...profileBase, provider: "claude" }, profileBase), false);
  assert.equal(isEngineerDraftDirty({ ...profileBase, model: "sonnet-4" }, profileBase), false);
  assert.equal(isEngineerDraftDirty({ ...profileBase, modeId: "plan" }, profileBase), false);
  assert.equal(isEngineerDraftDirty({ ...profileBase, thinkingOptionId: "high" }, profileBase), false);
  assert.equal(
    isEngineerDraftDirty({ ...profileBase, providerOptions: { alpha: 999 } }, profileBase),
    false,
  );

  // successCriteria undefined === ""
  assert.equal(
    isEngineerDraftDirty({ ...base, successCriteria: undefined }, { ...base, successCriteria: "" }),
    false,
  );

  // Guild normalization preserves first-seen display casing (re-cased duplicate is clean, casing change is dirty)
  assert.equal(isEngineerDraftDirty({ ...base, guilds: [" UX ", "ux", "QA"] }, base), false);
  assert.equal(isEngineerDraftDirty({ ...base, guilds: [" ux ", "UX", "qa"] }, base), true);
  assert.equal(isEngineerDraftDirty({ ...base, guilds: ["QA", "UX"] }, base), true);
  assert.equal(isEngineerDraftDirty({ ...base, guilds: ["UX"] }, base), true);

  // providerOptions key-order independence and explicit undefined ignored
  assert.equal(
    isEngineerDraftDirty(
      { ...base, providerOptions: { flag: true, empty: null, beta: "fast", alpha: 1, ignored: undefined } },
      base,
    ),
    false,
  );
  assert.equal(
    isEngineerDraftDirty(
      { ...base, providerOptions: { ...base.providerOptions, alpha: 2 } },
      base,
    ),
    true,
  );
  assert.equal(
    isEngineerDraftDirty(
      { ...base, providerOptions: { ...base.providerOptions, extra: false } },
      base,
    ),
    true,
  );

  // Effective global memory/skills flags: undefined === true, false !== true
  assert.equal(isEngineerDraftDirty({ ...base, globalMemoryEnabled: true }, { ...base, globalMemoryEnabled: undefined }), false);
  assert.equal(isEngineerDraftDirty({ ...base, globalMemoryEnabled: false }, { ...base, globalMemoryEnabled: undefined }), true);
  assert.equal(isEngineerDraftDirty({ ...base, globalSkillsEnabled: true }, { ...base, globalSkillsEnabled: undefined }), false);
  assert.equal(isEngineerDraftDirty({ ...base, globalSkillsEnabled: false }, { ...base, globalSkillsEnabled: true }), true);
});

test("EngineerEditorModal create and duplicate modes guard dirty drafts, guildInput, and global flags without flagging UI-only state", () => {
  const ctx = setupEngineerEditorHarness();
  const { EngineerEditorModal } = ctx.mod;
  const openChanges = [];
  const existingGuilds = ["UX"];
  const existingSlugs = ["existing"];

  const baseProps = {
    open: true,
    onOpenChange: (next) => openChanges.push(next),
    engineer: null,
    initialDraft: null,
    existingGuilds,
    existingSlugs,
    hostId: "local",
    theme: ctx.theme,
    compact: false,
    platform: "web",
  };

  const mounted = ctx.harness.mount(EngineerEditorModal, baseProps);
  try {
    // Clean create closes directly via Cancel
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.deepEqual(openChanges, [false]);
    openChanges.length = 0;

    // UI-only disclosure toggle & empty-submit validation error do NOT mark dirty
    mounted.act(() =>
      findOne(mounted.tree(), (n) => n.type === "CollapsibleSectionHeader", "Global Memory & Skills header").props.onToggle(),
    );
    mounted.act(() => findPressableByText(mounted.tree(), "Create Engineer").props.onPress());
    assert.match(textOf(mounted.tree()), /Engineer name is required\./);
    mounted.act(() => findBackdrop(mounted.tree()).props.onPress());
    assert.deepEqual(openChanges, [false]);
    openChanges.length = 0;

    // Simulate parent closing and reopening the dialog cleanly
    mounted.rerender({ ...baseProps, open: false });
    mounted.rerender({ ...baseProps, open: true });

    // Toggling Global Memory off then back on returns to clean (undefined === true)
    mounted.act(() =>
      findOne(mounted.tree(), (n) => n.type === "CollapsibleSectionHeader", "Global Memory & Skills header").props.onToggle(),
    );
    mounted.act(() =>
      findSettingsSwitchByLabel(mounted.tree(), "Global Memory & Decisions").props.onValueChange(false),
    );
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.match(textOf(mounted.tree()), /Create & close/);
    assert.deepEqual(openChanges, []);

    // Repeated Escape while confirming keeps editing (returns to form)
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Create & close"), null);
    assert.deepEqual(openChanges, []);

    // Revert Global Memory back to true -> clean close
    mounted.act(() =>
      findSettingsSwitchByLabel(mounted.tree(), "Global Memory & Decisions").props.onValueChange(true),
    );
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.deepEqual(openChanges, [false]);
    openChanges.length = 0;

    // Uncommitted guildInput guards close; clearing returns to clean
    const guildPlaceholder = "Add guild(s), e.g. UX, FrontendDev";
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), guildPlaceholder).props.onChangeText("QA"));
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Close").props.onPress());
    assert.match(textOf(mounted.tree()), /Discard unsaved changes\?/);
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), guildPlaceholder).props.onChangeText("  "));
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.deepEqual(openChanges, [false]);
    openChanges.length = 0;

    // Duplicate mode: clean immediately after open, guards after edit, Discard closes
    const dupDraft = makeEngineer({ slug: "existing-copy", name: "Existing Copy" });
    mounted.rerender({ ...baseProps, open: false });
    mounted.rerender({ ...baseProps, open: true, initialDraft: dupDraft });
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.deepEqual(openChanges, [false]);
    openChanges.length = 0;

    const namePlaceholder = "e.g. Frontend Architect, UX Researcher, QA Lead";
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), namePlaceholder).props.onChangeText("Edited Copy"));
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.match(textOf(mounted.tree()), /Create & close/);
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.deepEqual(openChanges, [false]);
  } finally {
    mounted.unmount();
  }
});

test("EngineerEditorModal edit mode handles validation/RPC errors, busy guard, nested knowledge suspension, save success, and reopen reset", async () => {
  const ctx = setupEngineerEditorHarness();
  const { EngineerEditorModal } = ctx.mod;
  const openChanges = [];
  const engineer = makeEngineer({ slug: "fe", name: "Frontend" });
  const savedPayloads = [];

  const baseProps = {
    open: true,
    onOpenChange: (next) => openChanges.push(next),
    engineer,
    initialDraft: null,
    existingGuilds: ["UX"],
    existingSlugs: ["fe", "other"],
    hostId: "local",
    theme: ctx.theme,
    compact: false,
    platform: "web",
  };

  const mounted = ctx.harness.mount(EngineerEditorModal, baseProps);
  try {
    // Nested KnowledgeManagerDialog suspends parent and ignores dismissal
    mounted.act(() =>
      findOne(mounted.tree(), (n) => n.type === "CollapsibleSectionHeader", "Global Memory & Skills header").props.onToggle(),
    );
    mounted.act(() =>
      findOne(mounted.tree(), (n) => n.type === "SettingsAction" && n.props.actionLabel === "Manage Knowledge", "Manage Knowledge action").props.onPress(),
    );
    assert.ok(findOne(mounted.tree(), (n) => n.type === "KnowledgeManagerDialogStub", "KnowledgeManagerDialogStub"));
    assert.equal(ctx.knowledgeDialogProps.at(-1).open, true);
    assert.equal(findAll(mounted.tree(), (n) => n.type === "View" && n.props?.role === "dialog").length, 0);
    mounted.act(() => ctx.knowledgeDialogProps.at(-1).onRequestClose());
    assert.ok(findDialogCard(mounted.tree()));

    // Validation failure from Save & close returns to form preserving draft
    const slugPlaceholder = "frontend-architect";
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), slugPlaceholder).props.onChangeText("other"));
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.match(textOf(mounted.tree()), /Save & close/);
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await Promise.resolve();
    });
    assert.match(textOf(mounted.tree()), /already exists/);
    assert.equal(findTextInputByPlaceholder(mounted.tree(), slugPlaceholder).props.value, "other");
    assert.deepEqual(openChanges, []);

    // Reopen resets confirmation & draft baseline
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.match(textOf(mounted.tree()), /Discard unsaved changes\?/);
    mounted.rerender({ ...baseProps, open: false });
    mounted.rerender({ ...baseProps, open: true });
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    assert.equal(findTextInputByPlaceholder(mounted.tree(), slugPlaceholder).props.value, "fe");

    // Busy ignores dismissal
    ctx.saveState.isPending = true;
    mounted.rerender({ ...baseProps });
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    mounted.act(() => findBackdrop(mounted.tree()).props.onPress());
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Close").props.onPress());
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.deepEqual(openChanges, []);
    ctx.saveState.isPending = false;
    mounted.rerender({ ...baseProps });

    // RPC error returns to form preserving draft and guildInput
    const guildPlaceholder = "Add guild(s), e.g. UX, FrontendDev";
    ctx.saveState.mutateAsync = async () => {
      throw new Error("disk full");
    };
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), guildPlaceholder).props.onChangeText("Infra"));
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(textOf(mounted.tree()), /disk full/);
    assert.equal(ctx.toasts.error.at(-1), "disk full");
    assert.equal(findTextInputByPlaceholder(mounted.tree(), guildPlaceholder).props.value, "Infra");
    assert.deepEqual(openChanges, []);

    // Save success merges pending guildInput and closes directly
    ctx.saveState.mutateAsync = async (payload) => {
      savedPayloads.push(payload);
      return payload;
    };
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0].engineer.guilds, ["UX", "Infra"]);
    assert.deepEqual(openChanges, [false]);
  } finally {
    mounted.unmount();
  }
});

// ---------------------------------------------------------------------------
// 4. ProjectAssignmentDialog (client/project-assignments.tsx)
// ---------------------------------------------------------------------------

function setupProjectAssignmentHarness() {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const teamDialog = loadRealTeamDialog(harness);
  const toasts = { show: [], error: [] };
  const knowledgeDialogProps = [];

  const engineersData = {
    engineers: [
      makeEngineer({ slug: "fe", name: "Frontend" }),
      makeEngineer({ slug: "be", name: "Backend" }),
    ],
  };
  const projectsData = [{ id: "prj_1", name: "Demo App", path: "/repo/app" }];
  const projectRefs = [{ id: "prj_1", hostId: "local" }];

  const state = {
    projectTeamQuery: {
      data: {
        config: { version: 1, engineers: { fe: { instructions: "Initial rule" } } },
        configPath: "/repo/app/.paseo/engineers.json",
        exists: true,
      },
      error: null,
      isLoading: false,
      refetch: async () => {},
    },
    saveProjectTeam: {
      isPending: false,
      async mutateAsync(payload) {
        return { config: payload.config };
      },
    },
  };

  const engineersQuery = { data: engineersData, isLoading: false };
  const projectsQuery = { data: projectsData, isLoading: false };
  const summariesQuery = { data: { summaries: [] }, isLoading: false, isFetching: false, error: null };

  const mod = transpileAndLoad("client/project-assignments.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": {
      useProjects: () => projectRefs,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: ui.Icon,
      ProjectIcon: ui.ProjectIcon,
      SettingsCard: ui.SettingsCard,
      SettingsSection: ui.SettingsSection,
      SettingsSwitch: ui.SettingsSwitch,
      TextInput: ui.TextInput,
      useToast: () => ({
        show: (msg, opts) => toasts.show.push({ msg, opts }),
        error: (msg) => toasts.error.push(msg),
      }),
    },
    "../shared/types": {
      isGlobalMemoryIncluded,
      isProjectMemoryEnabled,
      isProjectSkillsEnabled,
    },
    "./host-data": {
      useEngineersList: () => engineersQuery,
      useProjectsList: () => projectsQuery,
      useProjectSummaries: () => summariesQuery,
      useProjectTeam: () => state.projectTeamQuery,
      useSaveProjectTeam: () => state.saveProjectTeam,
    },
    "./knowledge-manager": {
      KnowledgeManagerDialog: (props) => {
        knowledgeDialogProps.push(props);
        return harness.jsxRuntime.jsx(hostTag("KnowledgeManagerDialogStub"), props);
      },
    },
    "./team-dialog": teamDialog,
    "./team-ui": {
      CollapsibleSectionHeader: hostTag("CollapsibleSectionHeader"),
    },
  });

  const hostProps = {
    theme: createTestTheme(),
    host: { id: "local" },
    layout: { compact: false, platform: "web" },
  };

  return { harness, mod, state, toasts, knowledgeDialogProps, hostProps };
}

test("ProjectAssignmentDialog guards dirty close, handles repeated dismissal, save error/success, and busy blocking", async () => {
  const ctx = setupProjectAssignmentHarness();
  const { ProjectAssignmentDialog } = ctx.mod;
  let closeCalls = 0;

  const baseProps = {
    ...ctx.hostProps,
    projectPath: "/repo/app",
    open: true,
    onClose: () => {
      closeCalls += 1;
    },
  };

  const mounted = ctx.harness.mount(ProjectAssignmentDialog, baseProps);
  try {
    // Clean close
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.equal(closeCalls, 1);

    // Dirty edit via instructions
    const instrPlaceholder = "Project-specific rules or conventions...";
    mounted.act(() =>
      findTextInputByPlaceholder(mounted.tree(), instrPlaceholder).props.onChangeText("Updated rule"),
    );
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.match(textOf(mounted.tree()), /Save & close/);
    assert.equal(findPressableByText(mounted.tree(), "Save & close").props.disabled, false);

    // Repeated Escape keeps editing
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    assert.equal(closeCalls, 1);

    // Reverting edit returns to clean close
    mounted.act(() =>
      findTextInputByPlaceholder(mounted.tree(), instrPlaceholder).props.onChangeText("Initial rule"),
    );
    mounted.act(() => findBackdrop(mounted.tree()).props.onPress());
    assert.equal(closeCalls, 2);

    // Save error preserves draft without closing
    ctx.state.saveProjectTeam.mutateAsync = async () => {
      throw new Error("write denied");
    };
    mounted.act(() =>
      findTextInputByPlaceholder(mounted.tree(), instrPlaceholder).props.onChangeText("Will fail"),
    );
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(textOf(mounted.tree()), /write denied/);
    assert.equal(findTextInputByPlaceholder(mounted.tree(), instrPlaceholder).props.value, "Will fail");
    assert.equal(closeCalls, 2);

    // Busy ignores dismissal
    ctx.state.saveProjectTeam.isPending = true;
    mounted.rerender({ ...baseProps });
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Close").props.onPress());
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.equal(closeCalls, 2);
    ctx.state.saveProjectTeam.isPending = false;
    mounted.rerender({ ...baseProps });

    // Save success closes cleanly
    const saved = [];
    ctx.state.saveProjectTeam.mutateAsync = async (payload) => {
      saved.push(payload);
      return { config: payload.config };
    };
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].config.engineers.fe.instructions, "Will fail");
    assert.equal(closeCalls, 3);
  } finally {
    mounted.unmount();
  }
});

test("ProjectAssignmentDialog handles parseError initially vs after local edits and preserves nested knowledgeEngineer across suspension", () => {
  const ctx = setupProjectAssignmentHarness();
  const { ProjectAssignmentDialog } = ctx.mod;
  let closeCalls = 0;

  const baseProps = {
    ...ctx.hostProps,
    projectPath: "/repo/app",
    open: true,
    suspended: false,
    onClose: () => {
      closeCalls += 1;
    },
  };

  // Case A: initially broken config stays clean and closes directly
  ctx.state.projectTeamQuery = {
    ...ctx.state.projectTeamQuery,
    data: {
      config: { version: 1, engineers: {} },
      configPath: "/repo/app/.paseo/engineers.json",
      exists: true,
      parseError: "Unexpected token }",
    },
  };
  const brokenMount = ctx.harness.mount(ProjectAssignmentDialog, baseProps);
  try {
    brokenMount.act(() => findOverlayRoot(brokenMount.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(closeCalls, 1);
  } finally {
    brokenMount.unmount();
  }

  // Case B: valid load -> no local edits -> refetch develops parseError -> stays clean
  ctx.state.projectTeamQuery = {
    ...ctx.state.projectTeamQuery,
    data: {
      config: { version: 1, engineers: { fe: { instructions: "Initial rule" } } },
      configPath: "/repo/app/.paseo/engineers.json",
      exists: true,
    },
  };
  const mounted = ctx.harness.mount(ProjectAssignmentDialog, baseProps);
  try {
    ctx.state.projectTeamQuery = {
      ...ctx.state.projectTeamQuery,
      data: {
        config: { version: 1, engineers: {} },
        configPath: "/repo/app/.paseo/engineers.json",
        exists: true,
        parseError: "Broken JSON after refetch",
      },
    };
    mounted.rerender({ ...baseProps });
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.equal(closeCalls, 2);

    // Case C: valid load -> local edit -> refetch develops parseError -> guards close and omits Save & close
    ctx.state.projectTeamQuery = {
      ...ctx.state.projectTeamQuery,
      data: {
        config: { version: 1, engineers: { fe: { instructions: "Initial rule" } } },
        configPath: "/repo/app/.paseo/engineers.json",
        exists: true,
      },
    };
    mounted.rerender({ ...baseProps, open: false });
    mounted.rerender({ ...baseProps, open: true });
    const instrPlaceholder = "Project-specific rules or conventions...";
    mounted.act(() =>
      findTextInputByPlaceholder(mounted.tree(), instrPlaceholder).props.onChangeText("Local draft"),
    );

    ctx.state.projectTeamQuery = {
      ...ctx.state.projectTeamQuery,
      data: {
        config: { version: 1, engineers: {} },
        configPath: "/repo/app/.paseo/engineers.json",
        exists: true,
        parseError: "Broken JSON during edit",
      },
    };
    mounted.rerender({ ...baseProps });
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    assert.match(textOf(mounted.tree()), /parse error/);
    assert.equal(findPressableByText(mounted.tree(), "Discard").props.disabled, false);

    // Keep editing preserves local draft
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    assert.equal(findTextInputByPlaceholder(mounted.tree(), instrPlaceholder).props.value, "Local draft");

    // Discard closes
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.equal(closeCalls, 3);
  } finally {
    mounted.unmount();
  }

  // Case D: nested knowledgeEngineer & dirty draft survive parent suspended toggle
  ctx.state.projectTeamQuery = {
    ...ctx.state.projectTeamQuery,
    data: {
      config: { version: 1, engineers: { fe: { instructions: "Initial rule" } } },
      configPath: "/repo/app/.paseo/engineers.json",
      exists: true,
    },
  };
  const nestedMount = ctx.harness.mount(ProjectAssignmentDialog, baseProps);
  try {
    const instrPlaceholder = "Project-specific rules or conventions...";
    nestedMount.act(() =>
      findTextInputByPlaceholder(nestedMount.tree(), instrPlaceholder).props.onChangeText("Keep me"),
    );
    nestedMount.act(() =>
      findOne(nestedMount.tree(), (n) => n.type === "CollapsibleSectionHeader", "Memory & Skills header").props.onToggle(),
    );
    nestedMount.act(() => findPressableByText(nestedMount.tree(), "Manage Knowledge").props.onPress());
    assert.ok(findOne(nestedMount.tree(), (n) => n.type === "KnowledgeManagerDialogStub", "KnowledgeManagerDialogStub"));
    assert.equal(findAll(nestedMount.tree(), (n) => n.type === "View" && n.props?.role === "dialog").length, 0);

    // Suspend & resume parent dialog
    nestedMount.rerender({ ...baseProps, suspended: true });
    assert.equal(findAll(nestedMount.tree(), (n) => n.type === "KnowledgeManagerDialogStub").length, 0);
    nestedMount.rerender({ ...baseProps, suspended: false });
    assert.ok(findOne(nestedMount.tree(), (n) => n.type === "KnowledgeManagerDialogStub", "KnowledgeManagerDialogStub"));

    // Closing nested dialog restores parent with dirty draft intact
    nestedMount.act(() => ctx.knowledgeDialogProps.at(-1).onRequestClose());
    assert.equal(findTextInputByPlaceholder(nestedMount.tree(), instrPlaceholder).props.value, "Keep me");
    nestedMount.act(() => findPressableByText(nestedMount.tree(), "Cancel").props.onPress());
    assert.match(textOf(nestedMount.tree()), /Save & close/);
  } finally {
    nestedMount.unmount();
  }
});

// ---------------------------------------------------------------------------
// 5. KnowledgeManager & KnowledgeManagerDialog (client/knowledge-manager.tsx)
// ---------------------------------------------------------------------------

function setupKnowledgeHarness() {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const teamDialog = loadRealTeamDialog(harness);
  const toasts = { show: [], error: [] };

  const fileContents = new Map([
    ["memory", { text: "Initial memory", revision: "rev_1" }],
    ["decisions", { text: "Initial decisions", revision: "rev_d1" }],
    ["skill:demo:SKILL.md", { text: "---\nname: demo\n---\n", revision: "rev_s1" }],
  ]);

  const state = {
    listData: {
      items: [
        { file: { kind: "memory" }, revision: "rev_1", bytes: 14 },
        { file: { kind: "decisions" }, revision: "rev_d1", bytes: 17 },
        { file: { kind: "skill", id: "demo", path: "SKILL.md" }, revision: "rev_s1", bytes: 20, enabled: true },
      ],
      memoryEnabled: true,
      skillsEnabled: true,
      dream: { status: "idle", jobId: null, error: null },
    },
    listError: null,
    listLoading: false,
    readLoading: false,
    readError: null,
    readOverrides: new Map(),
    writeMutation: {
      isPending: false,
      calls: [],
      impl: null,
      async mutateAsync(payload) {
        this.calls.push(payload);
        if (this.impl) return this.impl(payload);
        const key = knowledgeFileKey(payload.file);
        const nextRev = `${key}_rev_next`;
        fileContents.set(key, { text: payload.text, revision: nextRev });
        return { revision: nextRev };
      },
    },
    deleteMutation: {
      isPending: false,
      async mutateAsync() {
        return {};
      },
    },
  };

  const mod = transpileAndLoad("client/knowledge-manager.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client/ui": {
      Icon: ui.Icon,
      Markdown: ui.Markdown,
      TextInput: ui.TextInput,
      useToast: () => ({
        show: (msg, opts) => toasts.show.push({ msg, opts }),
        error: (msg) => toasts.error.push(msg),
      }),
    },
    "./journal-view": {
      JournalView: hostTag("JournalView"),
    },
    "./knowledge-data": {
      formatBytes,
      formatKnowledgeFileLabel,
      getErrorMessage,
      isConflictError,
      knowledgeFileKey,
      knowledgeFilesEqual,
      knowledgeTargetSignature,
      normalizeKnowledgeTarget,
      useDreamStart: () => ({ isPending: false, async mutateAsync() {} }),
      useKnowledgeDelete: () => state.deleteMutation,
      useKnowledgeList: () => ({
        data: state.listData,
        error: state.listError,
        isLoading: state.listLoading,
        isFetching: false,
        refetch: async () => ({ data: state.listData }),
      }),
      useKnowledgeRead: (_hostId, _target, file, enabled) => {
        if (!enabled || !file) {
          return { data: undefined, error: null, isLoading: false, isFetching: false, refetch: async () => ({}) };
        }
        const key = knowledgeFileKey(file);
        if (state.readLoading) {
          return { data: undefined, error: null, isLoading: true, isFetching: true, refetch: async () => ({}) };
        }
        if (state.readError) {
          return { data: undefined, error: state.readError, isLoading: false, isFetching: false, refetch: async () => ({}) };
        }
        const data = state.readOverrides.get(key) ?? fileContents.get(key);
        return {
          data,
          error: null,
          isLoading: false,
          isFetching: false,
          refetch: async () => ({ data }),
        };
      },
      useKnowledgeWrite: () => state.writeMutation,
      useSharedSkillSetEnabled: () => ({ isPending: false, async mutateAsync() {} }),
    },
    "./team-dialog": teamDialog,
  });

  return {
    harness,
    mod,
    state,
    toasts,
    fileContents,
    theme: createTestTheme(),
  };
}

test("knowledge-manager dirty assessment and confirmation message helpers cover all states", () => {
  const { mod } = setupKnowledgeHarness();
  const {
    hasUnsavedKnowledgeEditorChanges,
    hasUnfinishedKnowledgeInlineInput,
    isPendingKnowledgeNavigationDirty,
    assessKnowledgeDirtyState,
    buildKnowledgeConfirmationMessage,
  } = mod;

  assert.equal(
    hasUnsavedKnowledgeEditorChanges({ hasSelectedFile: false, editorText: "x", loadedText: "", hasStagedTemplate: true }),
    false,
  );
  assert.equal(
    hasUnsavedKnowledgeEditorChanges({ hasSelectedFile: true, editorText: "same", loadedText: "same", hasStagedTemplate: false }),
    false,
  );
  assert.equal(
    hasUnsavedKnowledgeEditorChanges({ hasSelectedFile: true, editorText: "diff", loadedText: "same", hasStagedTemplate: false }),
    true,
  );
  assert.equal(
    hasUnsavedKnowledgeEditorChanges({ hasSelectedFile: true, editorText: "", loadedText: "", hasStagedTemplate: true }),
    true,
  );

  const emptyInline = {
    creatingTopic: false,
    newTopicId: "draft",
    creatingSkill: false,
    newSkillId: "draft",
    addingFileForSkillId: null,
    newSkillFilePath: "a.md",
  };
  assert.equal(hasUnfinishedKnowledgeInlineInput(emptyInline), false);
  assert.equal(hasUnfinishedKnowledgeInlineInput({ ...emptyInline, creatingTopic: true, newTopicId: "   " }), false);
  assert.equal(hasUnfinishedKnowledgeInlineInput({ ...emptyInline, creatingTopic: true, newTopicId: "arch" }), true);
  assert.equal(hasUnfinishedKnowledgeInlineInput({ ...emptyInline, creatingSkill: true, newSkillId: "review" }), true);
  assert.equal(hasUnfinishedKnowledgeInlineInput({ ...emptyInline, addingFileForSkillId: "demo", newSkillFilePath: "refs/a.md" }), true);

  assert.deepEqual(
    assessKnowledgeDirtyState({
      hasSelectedFile: true,
      editorText: "edited",
      loadedText: "orig",
      hasStagedTemplate: false,
      ...emptyInline,
      readLoading: false,
      readFailed: false,
    }),
    { editorDirty: true, hasInlineInput: false, hasUnsavedWorkForClose: true, canSaveBeforeProceeding: true },
  );
  assert.deepEqual(
    assessKnowledgeDirtyState({
      hasSelectedFile: true,
      editorText: "edited",
      loadedText: "orig",
      hasStagedTemplate: false,
      ...emptyInline,
      creatingTopic: true,
      newTopicId: "arch",
      readLoading: false,
      readFailed: false,
    }),
    { editorDirty: true, hasInlineInput: true, hasUnsavedWorkForClose: true, canSaveBeforeProceeding: false },
  );
  assert.deepEqual(
    assessKnowledgeDirtyState({
      hasSelectedFile: true,
      editorText: "edited",
      loadedText: "orig",
      hasStagedTemplate: false,
      ...emptyInline,
      creatingTopic: true,
      newTopicId: "arch",
      readLoading: false,
      readFailed: false,
      navigationKind: "file",
    }),
    { editorDirty: true, hasInlineInput: true, hasUnsavedWorkForClose: true, canSaveBeforeProceeding: true },
  );
  assert.equal(
    isPendingKnowledgeNavigationDirty({ editorDirty: false, hasUnsavedWorkForClose: true }, "file"),
    false,
  );
  assert.equal(
    isPendingKnowledgeNavigationDirty({ editorDirty: false, hasUnsavedWorkForClose: true }, "tab"),
    true,
  );
  assert.equal(
    isPendingKnowledgeNavigationDirty({ editorDirty: false, hasUnsavedWorkForClose: true }, "close"),
    true,
  );
  assert.deepEqual(
    assessKnowledgeDirtyState({
      hasSelectedFile: true,
      editorText: "edited",
      loadedText: "orig",
      hasStagedTemplate: false,
      ...emptyInline,
      readLoading: true,
      readFailed: false,
    }),
    { editorDirty: true, hasInlineInput: false, hasUnsavedWorkForClose: true, canSaveBeforeProceeding: false },
  );
  assert.deepEqual(
    assessKnowledgeDirtyState({
      hasSelectedFile: true,
      editorText: "edited",
      loadedText: "orig",
      hasStagedTemplate: false,
      ...emptyInline,
      readLoading: false,
      readFailed: true,
    }),
    { editorDirty: true, hasInlineInput: false, hasUnsavedWorkForClose: true, canSaveBeforeProceeding: false },
  );

  // Message variants
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "close", fileLabel: null, editorDirty: true, hasInlineInput: true, canSaveBeforeProceeding: false }),
    /the current file.*unfinished creation input/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "close", fileLabel: "memory.md", editorDirty: true, hasInlineInput: false, canSaveBeforeProceeding: true }),
    /save before closing\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "close", fileLabel: "memory.md", editorDirty: true, hasInlineInput: false, canSaveBeforeProceeding: false }),
    /discard your edits before closing\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "close", fileLabel: null, editorDirty: false, hasInlineInput: true, canSaveBeforeProceeding: false }),
    /unfinished new topic, skill, or file name/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "file", fileLabel: "memory.md", editorDirty: true, hasInlineInput: true, canSaveBeforeProceeding: true }),
    /unsaved edits in memory\.md.*save before continuing\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "file", fileLabel: "memory.md", editorDirty: true, hasInlineInput: true, canSaveBeforeProceeding: false }),
    /unsaved edits in memory\.md.*discard your edits to continue\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "tab", fileLabel: "memory.md", editorDirty: true, hasInlineInput: true, canSaveBeforeProceeding: false }),
    /unfinished creation input.*continue\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "tab", fileLabel: "memory.md", editorDirty: false, hasInlineInput: true, canSaveBeforeProceeding: false }),
    /unfinished new topic, skill, or file name.*continue\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "tab", fileLabel: "memory.md", editorDirty: true, hasInlineInput: false, canSaveBeforeProceeding: true }),
    /save before continuing\?/,
  );
  assert.match(
    buildKnowledgeConfirmationMessage({ kind: "tab", fileLabel: "memory.md", editorDirty: true, hasInlineInput: false, canSaveBeforeProceeding: false }),
    /discard your edits to continue\?/,
  );
});

test("KnowledgeManagerDialog end-to-end dismissal, save/conflict/error flows, compact mode, and embedded usage", async () => {
  const ctx = setupKnowledgeHarness();
  const { KnowledgeManager, KnowledgeManagerDialog } = ctx.mod;
  let closeCalls = 0;

  const baseProps = {
    open: true,
    onRequestClose: () => {
      closeCalls += 1;
    },
    hostId: "local",
    target: { scope: "global", engineerSlug: "fe" },
    title: "Frontend · Global Knowledge",
    theme: ctx.theme,
    compact: false,
    platform: "web",
  };

  const clickFileRow = (tree, label) => {
    const row = findOne(
      tree,
      (n) => n.type === "Pressable" && textOf(n).includes(label),
      `file row "${label}"`,
    );
    return row;
  };

  const mounted = ctx.harness.mount(KnowledgeManagerDialog, baseProps);
  try {
    // Select memory.md and edit -> revert -> clean close
    mounted.act(() => clickFileRow(mounted.tree(), "memory.md").props.onPress());
    const memPlaceholder = "Write contents for memory.md...";
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), memPlaceholder).props.onChangeText("Edited"));
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), memPlaceholder).props.onChangeText("Initial memory"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(closeCalls, 1);

    // Edit -> Escape confirms with Save & close -> repeated Escape keeps editing
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), memPlaceholder).props.onChangeText("Dirty edit"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.ok(findPressableByText(mounted.tree(), "Save & close"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    assert.equal(closeCalls, 1);

    // readLoading hides Save & close while guarding discard
    ctx.state.readLoading = true;
    mounted.rerender({ ...baseProps });
    mounted.act(() => findBackdrop(mounted.tree()).props.onPress());
    assert.match(textOf(mounted.tree()), /Discard unsaved changes\?/);
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    ctx.state.readLoading = false;
    mounted.rerender({ ...baseProps });

    // readFailed hides Save & close while guarding discard
    ctx.state.readError = new Error("read boom");
    mounted.rerender({ ...baseProps });
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Close").props.onPress());
    assert.match(textOf(mounted.tree()), /Discard unsaved changes\?/);
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    ctx.state.readError = null;
    mounted.rerender({ ...baseProps });

    // Unsubmitted New topic COMBINED with dirty memory.md hides Save & close AND Save & continue
    mounted.act(() => findPressableByText(mounted.tree(), "New topic").props.onPress());
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), "topic-slug").props.onChangeText("arch"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    assert.match(textOf(mounted.tree()), /unfinished creation input/);
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    assert.equal(findTextInputByPlaceholder(mounted.tree(), "topic-slug").props.value, "arch");

    // File switch preserves inline creation input so Save & continue stays available,
    // while tab switch clears inline creation forms so Save & continue is hidden.
    mounted.act(() => clickFileRow(mounted.tree(), "decisions.md").props.onPress());
    assert.ok(findPressableByText(mounted.tree(), "Save & continue"));
    assert.match(textOf(mounted.tree()), /unsaved edits in memory\.md/);
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());

    mounted.act(() => findPressableByText(mounted.tree(), "Skills (1)").props.onPress());
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & continue"), null);
    assert.match(textOf(mounted.tree()), /unfinished creation input/);
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());

    // Submit staged new topic template -> clearing text still stays dirty via hasStagedTemplate
    mounted.act(() => findPressableByText(mounted.tree(), "Open").props.onPress());
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    const topicPlaceholder = "Write contents for memory/arch.md...";
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), topicPlaceholder).props.onChangeText(""));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.ok(findPressableByText(mounted.tree(), "Save & close"));
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.equal(closeCalls, 2);

    // Unsubmitted New topic alone guards close with Save & close omitted
    mounted.act(() => findPressableByText(mounted.tree(), "New topic").props.onPress());
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), "topic-slug").props.onChangeText("solo"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    assert.match(textOf(mounted.tree()), /unfinished new topic, skill, or file name/);
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.equal(closeCalls, 3);

    // Unsubmitted New skill and Add supporting file inputs guard close with Save & close omitted
    mounted.act(() => findPressableByText(mounted.tree(), "Skills (1)").props.onPress());
    mounted.act(() => findPressableByText(mounted.tree(), "New skill").props.onPress());
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), "skill-id").props.onChangeText("my-skill"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.equal(closeCalls, 4);

    mounted.act(() => findPressableByText(mounted.tree(), "Add supporting file").props.onPress());
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), "references/guide.md").props.onChangeText("refs/a.md"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save & close"), null);
    mounted.act(() => findPressableByText(mounted.tree(), "Discard").props.onPress());
    assert.equal(closeCalls, 5);

    // Write failure & CONFLICT keep user on current file preserving edits
    mounted.act(() => findPressableByText(mounted.tree(), "Memory & Decisions").props.onPress());
    mounted.act(() => clickFileRow(mounted.tree(), "memory.md").props.onPress());
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), memPlaceholder).props.onChangeText("Keep draft"));

    ctx.state.writeMutation.impl = async () => {
      throw new Error("EACCES: denied");
    };
    mounted.act(() => clickFileRow(mounted.tree(), "decisions.md").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & continue").props.onPress();
      await sleep(0);
    });
    assert.match(textOf(mounted.tree()), /EACCES: denied/);
    assert.equal(findTextInputByPlaceholder(mounted.tree(), memPlaceholder).props.value, "Keep draft");

    ctx.state.writeMutation.impl = async () => {
      throw Object.assign(new Error("CONFLICT: stale"), { code: "CONFLICT" });
    };
    mounted.act(() => clickFileRow(mounted.tree(), "decisions.md").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & continue").props.onPress();
      await sleep(0);
    });
    assert.match(textOf(mounted.tree()), /Conflict:/);
    assert.ok(findPressableByText(mounted.tree(), "Reload latest"));
    assert.equal(findTextInputByPlaceholder(mounted.tree(), memPlaceholder).props.value, "Keep draft");

    // Busy guards block dismissal for both writeMutation.isPending and deleteMutation.isPending
    ctx.state.writeMutation.isPending = true;
    mounted.rerender({ ...baseProps });
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(closeCalls, 5);
    ctx.state.writeMutation.isPending = false;
    ctx.state.deleteMutation.isPending = true;
    mounted.rerender({ ...baseProps });
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    assert.equal(closeCalls, 5);
    ctx.state.deleteMutation.isPending = false;
    mounted.rerender({ ...baseProps });

    // Save success on file switch, tab switch, and close
    ctx.state.writeMutation.impl = null;
    ctx.state.writeMutation.calls.length = 0;
    mounted.act(() => clickFileRow(mounted.tree(), "decisions.md").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & continue").props.onPress();
      await sleep(0);
    });
    assert.equal(ctx.state.writeMutation.calls.length, 1);
    assert.equal(ctx.state.writeMutation.calls[0].text, "Keep draft");
    const decPlaceholder = "Write contents for decisions.md...";
    assert.ok(findTextInputByPlaceholder(mounted.tree(), decPlaceholder));

    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), decPlaceholder).props.onChangeText("Dec edit"));
    mounted.act(() => findPressableByText(mounted.tree(), "Skills (1)").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & continue").props.onPress();
      await sleep(0);
    });
    assert.equal(ctx.state.writeMutation.calls.length, 2);
    assert.equal(ctx.state.writeMutation.calls[1].text, "Dec edit");
    assert.ok(findPressableByText(mounted.tree(), "New skill"));

    mounted.act(() => clickFileRow(mounted.tree(), "SKILL.md").props.onPress());
    const skillPlaceholder = "Write contents for skills/demo/SKILL.md...";
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), skillPlaceholder).props.onChangeText("Skill edit"));
    mounted.act(() => findOverlayRoot(mounted.tree()).props.onKeyDown(makeEscapeEvent().event));
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await sleep(0);
    });
    assert.equal(ctx.state.writeMutation.calls.length, 3);
    assert.equal(ctx.state.writeMutation.calls[2].text, "Skill edit");
    assert.equal(closeCalls, 6);
  } finally {
    mounted.unmount();
  }

  // Compact/native mode routes Modal.onOpenChange(false) into keyed Modal.Content confirmation
  const compactMount = ctx.harness.mount(KnowledgeManagerDialog, {
    ...baseProps,
    compact: true,
    platform: "ios",
  });
  try {
    compactMount.act(() => clickFileRow(compactMount.tree(), "memory.md").props.onPress());
    compactMount.act(() =>
      findTextInputByPlaceholder(compactMount.tree(), "Write contents for memory.md...").props.onChangeText("Mobile edit"),
    );
    const modal = findOne(compactMount.tree(), (n) => n.type === "Modal", "Modal");
    compactMount.act(() => modal.props.onOpenChange(false));
    const confirmContent = findOne(compactMount.tree(), (n) => n.type === "Modal.Content", "Modal.Content");
    assert.equal(confirmContent.key, "confirm");
    assert.ok(findPressableByText(compactMount.tree(), "Save & close"));
    // Repeated onOpenChange(false) keeps editing (read fresh Modal node after re-render)
    compactMount.act(() =>
      findOne(compactMount.tree(), (n) => n.type === "Modal", "Modal").props.onOpenChange(false),
    );
    const restoredContent = findOne(compactMount.tree(), (n) => n.type === "Modal.Content", "Modal.Content");
    assert.equal(restoredContent.key, "content");
    assert.equal(closeCalls, 6);
  } finally {
    compactMount.unmount();
  }

  // Embedded non-modal KnowledgeManager (no dialog prop)
  const embeddedMount = ctx.harness.mount(KnowledgeManager, {
    hostId: "local",
    target: { scope: "global", engineerSlug: "fe" },
    theme: ctx.theme,
    compact: false,
  });
  try {
    assert.equal(findAll(embeddedMount.tree(), (n) => n.type === "Modal").length, 0);
    assert.equal(findAll(embeddedMount.tree(), (n) => n.type === "View" && n.props?.role === "dialog").length, 0);
    embeddedMount.act(() => clickFileRow(embeddedMount.tree(), "memory.md").props.onPress());
    embeddedMount.act(() =>
      findTextInputByPlaceholder(embeddedMount.tree(), "Write contents for memory.md...").props.onChangeText("Embedded edit"),
    );

    // Inline confirmation hides Save & continue on tab switch when unsubmitted inline topic input exists,
    // while keeping Save & continue available on file switch (since inline input stays mounted).
    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "New topic").props.onPress());
    embeddedMount.act(() => findTextInputByPlaceholder(embeddedMount.tree(), "topic-slug").props.onChangeText("draft-topic"));
    embeddedMount.act(() => clickFileRow(embeddedMount.tree(), "decisions.md").props.onPress());
    assert.ok(findPressableByText(embeddedMount.tree(), "Save & continue"));
    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "Keep editing").props.onPress());

    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "Skills (1)").props.onPress());
    assert.ok(findPressableByText(embeddedMount.tree(), "Keep editing"));
    assert.ok(findPressableByText(embeddedMount.tree(), "Discard"));
    assert.equal(maybeFindPressableByText(embeddedMount.tree(), "Save & continue"), null);

    // Clearing inline input reveals Save & continue and completes tab switch
    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "Keep editing").props.onPress());
    embeddedMount.act(() => findTextInputByPlaceholder(embeddedMount.tree(), "topic-slug").props.onChangeText(""));
    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "Skills (1)").props.onPress());
    ctx.state.writeMutation.calls.length = 0;
    await embeddedMount.actAsync(async () => {
      findPressableByText(embeddedMount.tree(), "Save & continue").props.onPress();
      await sleep(0);
    });
    assert.equal(ctx.state.writeMutation.calls.length, 1);
    assert.ok(findPressableByText(embeddedMount.tree(), "New skill"));

    // Discard on embedded file switch clears edits and switches cleanly
    embeddedMount.act(() => clickFileRow(embeddedMount.tree(), "SKILL.md").props.onPress());
    embeddedMount.act(() =>
      findTextInputByPlaceholder(embeddedMount.tree(), "Write contents for skills/demo/SKILL.md...").props.onChangeText("Throw away"),
    );
    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "Memory & Decisions").props.onPress());
    assert.ok(findPressableByText(embeddedMount.tree(), "Discard"));
    embeddedMount.act(() => findPressableByText(embeddedMount.tree(), "Discard").props.onPress());
    assert.ok(findOne(embeddedMount.tree(), (n) => n.type === "Pressable" && textOf(n).includes("memory.md"), "memory.md row"));
  } finally {
    embeddedMount.unmount();
  }
});
