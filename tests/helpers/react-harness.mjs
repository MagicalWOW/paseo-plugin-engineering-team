import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
let cachedTs = null;
function getTs() {
  return (cachedTs ??= require("typescript"));
}

export const PLUGIN_ROOT = path.resolve(import.meta.dirname, "../..");
const TRANSPILE_CACHE_DIR = path.join(PLUGIN_ROOT, "node_modules", ".cache", "react-harness");
const TRANSPILE_CACHE_VERSION = "v1:cjs-react-jsx-es2022";
export const FRAGMENT = Symbol("Fragment");
const HOST_TAG = Symbol("HostTag");

export function hostTag(name) {
  return { [HOST_TAG]: true, name };
}

export function isHostTag(value) {
  return Boolean(value && typeof value === "object" && value[HOST_TAG]);
}

export function findNodes(tree, predicate, out = []) {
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

export function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && Array.isArray(node.children)) {
    return node.children.map(textOf).join("");
  }
  return "";
}

export function createTestTheme() {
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

export function createBaseReactNativeStub() {
  const Modal = hostTag("Modal");
  Modal.Content = hostTag("Modal.Content");
  return {
    reactNative: {
      ActivityIndicator: hostTag("ActivityIndicator"),
      Platform: { OS: "web", select: (obj) => obj.web ?? obj.default ?? obj.ios },
      Pressable: hostTag("Pressable"),
      StyleSheet: {
        create: (obj) => obj,
        absoluteFillObject: {},
      },
      Switch: hostTag("Switch"),
      Text: hostTag("Text"),
      View: hostTag("View"),
    },
    ui: {
      ComposerPill: hostTag("ComposerPill"),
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

function depsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

const compiledModuleCache = new Map();
let cacheDirReady = false;

function getTranspiledCode(absPath) {
  const source = readFileSync(absPath, "utf8");
  const hash = createHash("sha1")
    .update(TRANSPILE_CACHE_VERSION)
    .update("\0")
    .update(source)
    .digest("hex");
  const cachePath = path.join(TRANSPILE_CACHE_DIR, `${hash}.cjs`);
  try {
    return readFileSync(cachePath, "utf8");
  } catch {
    // Cache miss — transpile below.
  }
  const ts = getTs();
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  try {
    if (!cacheDirReady) {
      mkdirSync(TRANSPILE_CACHE_DIR, { recursive: true });
      cacheDirReady = true;
    }
    const tmpPath = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmpPath, outputText, "utf8");
    renameSync(tmpPath, cachePath);
  } catch {
    // Ignore read-only or concurrent cache write errors.
  }
  return outputText;
}

export function transpileAndLoad(relPath, stubs) {
  const absPath = path.join(PLUGIN_ROOT, relPath);
  let factory = compiledModuleCache.get(absPath);
  if (!factory) {
    factory = new Function("require", "exports", "module", getTranspiledCode(absPath));
    compiledModuleCache.set(absPath, factory);
  }
  const mod = { exports: {} };
  factory(
    (spec) => {
      if (spec in stubs) return stubs[spec];
      throw new Error(`Unexpected import in ${relPath}: ${spec}`);
    },
    mod.exports,
    mod,
  );
  return mod.exports;
}

export function loadFactoryUi(react, jsxRuntime, i18nStub) {
  const { reactNative, ui } = createBaseReactNativeStub();
  return transpileAndLoad("client/factory-ui.tsx", {
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client/ui": { Icon: ui.Icon, TextInput: ui.TextInput },
    "./i18n": i18nStub,
  });
}

export function loadFactoryDialog(react, jsxRuntime, i18nStub) {
  const { reactNative, ui } = createBaseReactNativeStub();
  return transpileAndLoad("client/factory-dialog.tsx", {
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client/ui": {
      Icon: ui.Icon,
      Modal: ui.Modal,
      ScrollView: ui.ScrollView,
    },
    "./i18n": i18nStub,
  });
}

export function createReactHarness() {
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
    const rawKey = maybeKey !== undefined && maybeKey !== null ? maybeKey : props.key;
    const key = rawKey !== undefined && rawKey !== null ? String(rawKey) : null;
    const ref = props.ref ?? null;
    delete props.key;
    delete props.ref;
    return { __isElement: true, type, key, ref, props };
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
        if (slot.queue.length === 0 && typeof updater !== "function" && Object.is(updater, slot.value)) {
          return;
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
      react.useEffect(() => subscribe(() => forceRender((n) => n + 1)), [subscribe]);
      return getSnapshot();
    },
  };

  function cleanupInstance(inst) {
    for (const slot of inst.hooks) {
      if (slot?.kind === "effect" && typeof slot.cleanup === "function") {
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
      for (const updater of queue) next = typeof updater === "function" ? updater(next) : updater;
      slot.value = next;
    }
  }

  function mount(Component, initialProps) {
    let currentProps = initialProps;
    let currentTree = null;
    let instances = new Map();
    let hostRefs = new Map();
    const rootState = { mounted: true, dirty: false };

    function renderChildren(rawChildren, parentPath, nextInstances, nextHostRefs, pendingEffects) {
      if (rawChildren === undefined) return [];
      const list = Array.isArray(rawChildren) ? rawChildren : [rawChildren];
      const out = [];
      for (let i = 0; i < list.length; i += 1) {
        const child = renderNode(list[i], parentPath, `i:${i}`, nextInstances, nextHostRefs, pendingEffects);
        if (Array.isArray(child)) out.push(...child);
        else if (child !== null) out.push(child);
      }
      return out;
    }

    function renderNode(node, parentPath, slotKey, nextInstances, nextHostRefs, pendingEffects) {
      if (node === null || node === undefined || typeof node === "boolean") return null;
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) {
        const out = [];
        for (let i = 0; i < node.length; i += 1) {
          const rendered = renderNode(node[i], `${parentPath}/${slotKey}`, `a:${i}`, nextInstances, nextHostRefs, pendingEffects);
          if (rendered !== null) out.push(rendered);
        }
        return out;
      }
      if (!node.__isElement) return node;

      const childPath = `${parentPath}/${node.key !== null ? `k:${node.key}` : slotKey}`;

      if (node.type === FRAGMENT) {
        return {
          type: "__fragment__",
          key: node.key,
          props: {},
          children: renderChildren(node.props.children, `${childPath}:frag`, nextInstances, nextHostRefs, pendingEffects),
        };
      }

      if (typeof node.type === "function") {
        const instKey = `${childPath}:fn:${getFnId(node.type)}`;
        let inst = instances.get(instKey);
        if (!inst) inst = { hooks: [], hookIndex: 0, pendingEffects: [], root: rootState };
        else applyStateQueues(inst);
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
        if (inst.pendingEffects.length > 0) pendingEffects.push(...inst.pendingEffects);
        return renderNode(output, instKey, "r", nextInstances, nextHostRefs, pendingEffects);
      }

      const hostName = isHostTag(node.type) ? node.type.name : String(node.type);
      const { children: rawChildren, ...restProps } = node.props;
      const children = renderChildren(rawChildren, `${childPath}:${hostName}`, nextInstances, nextHostRefs, pendingEffects);

      let refHandle = null;
      if (node.ref) {
        const refKey = `${childPath}:${hostName}`;
        refHandle = hostRefs.get(refKey)?.handle ?? {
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
        children,
        ...(refHandle ? { __refHandle: refHandle } : {}),
      };
    }

    function commit() {
      const nextInstances = new Map();
      const nextHostRefs = new Map();
      const pendingEffects = [];
      rootState.dirty = false;

      currentTree = renderNode(createElement(Component, currentProps), "root", "0", nextInstances, nextHostRefs, pendingEffects);

      for (const [key, prevRef] of hostRefs) {
        if (!nextHostRefs.has(key) && prevRef.ref) prevRef.ref.current = null;
      }
      for (const [key, prevInst] of instances) {
        if (!nextInstances.has(key)) cleanupInstance(prevInst);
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
        if (typeof cleanup === "function") entry.slot.cleanup = cleanup;
      }
    }

    function flush() {
      let passes = 0;
      do {
        if (!rootState.mounted) return currentTree;
        if (++passes > 30) throw new Error("React harness exceeded 30 render/effect flush passes");
        commit();
      } while (rootState.dirty);
      return currentTree;
    }

    const handle = {
      tree: () => currentTree,
      rerender(nextProps = currentProps) {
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
      markDirty() {
        if (rootState.mounted) rootState.dirty = true;
      },
      flush,
      flushIfDirty() {
        if (!rootState.mounted || !rootState.dirty) return false;
        flush();
        return true;
      },
      unmount() {
        if (!rootState.mounted) return;
        rootState.mounted = false;
        activeRoots.delete(handle);
        for (const [, refEntry] of hostRefs) {
          if (refEntry.ref) refEntry.ref.current = null;
        }
        for (const [, inst] of instances) cleanupInstance(inst);
        instances = new Map();
        hostRefs = new Map();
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

  async function settle(turns = 2) {
    for (let i = 0; i < turns; i += 1) {
      flushDirty();
      await new Promise((resolve) => setImmediate(resolve));
      flushDirty();
    }
  }

  return { react, jsxRuntime, mount, markAllDirty, flushDirty, settle };
}
