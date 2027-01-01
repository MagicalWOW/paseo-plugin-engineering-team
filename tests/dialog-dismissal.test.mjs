import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSelectOptions,
  EMPTY_SELECT_VALUE,
  formatAgentProfileOptionLabel,
} from "../client/host-data.ts";
import { defaultEnglishT, messages } from "../client/i18n.ts";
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
import { PluginTranslationRuntime } from "../node_modules/@getpaseo/plugin/dist/client/translations.js";
import {
  buildDuplicateEngineer,
  ENGINEER_SLUG_REGEX,
  getDefaultProjectEngineerSlug,
  INITIAL_ENGINEER_METADATA_KEY,
  engineerGuildSlugs,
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
import {
  createBaseReactNativeStub,
  createReactHarness,
  createTestTheme,
  findNodes as findAll,
  hostTag,
  loadTeamDialog,
  loadTeamUi,
  textOf,
  transpileAndLoad,
} from "./helpers/react-harness.mjs";

const i18nStub = {
  messages,
  defaultEnglishT,
  useTeamTranslation: () => ({ locale: "en", t: defaultEnglishT }),
};

function loadRealTeamDialog(harness) {
  return loadTeamDialog(harness.react, harness.jsxRuntime, i18nStub);
}

function loadRealTeamUi(harness) {
  return loadTeamUi(harness.react, harness.jsxRuntime, i18nStub);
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
    "./client/i18n": i18nStub,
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

  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const dispose = contribute(client);
  assert.equal(registrations.length, 1);
  const settingsSpec = registrations[0];
  assert.equal(settingsSpec.id, "general");
  assert.equal(runtime.resolve(settingsSpec.title, "en"), "General");
  assert.equal(runtime.resolve(settingsSpec.title, "zh-CN"), "常规");
  assert.equal(settingsSpec.icon, "Users");
  assert.equal(typeof settingsSpec.Component, "function");
  runtime.dispose();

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
  const teamUi = loadRealTeamUi(harness);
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
      buildSelectOptions,
      EMPTY_SELECT_VALUE,
      formatAgentProfileOptionLabel,
      getErrorMessage,
      useAgentProfiles: () => emptyQuery,
      useAvailableProviders: () => emptyQuery,
      useProviderControls: () => controlsQuery,
      useProviderModels: () => emptyQuery,
      useProviderModes: () => emptyQuery,
      useSaveEngineer: () => saveState,
    },
    "./i18n": i18nStub,
    "./knowledge-manager": {
      KnowledgeManagerDialog: (props) => {
        knowledgeDialogProps.push(props);
        return harness.jsxRuntime.jsx(hostTag("KnowledgeManagerDialogStub"), props);
      },
    },
    "./team-dialog": teamDialog,
    "./team-ui": teamUi,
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

function toggleGlobalMemorySection(mounted) {
  mounted.act(() =>
    findOne(
      mounted.tree(),
      (n) => n.type === "Pressable" && textOf(n).includes("Global Memory & Skills"),
      "Global Memory & Skills header",
    ).props.onPress(),
  );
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
    toggleGlobalMemorySection(mounted);
    mounted.act(() => findPressableByText(mounted.tree(), "Create Engineer").props.onPress());
    assert.match(textOf(mounted.tree()), /Engineer name is required\./);
    mounted.act(() => findBackdrop(mounted.tree()).props.onPress());
    assert.deepEqual(openChanges, [false]);
    openChanges.length = 0;

    // Simulate parent closing and reopening the dialog cleanly
    mounted.rerender({ ...baseProps, open: false });
    mounted.rerender({ ...baseProps, open: true });

    // Toggling Global Memory off then back on returns to clean (undefined === true)
    toggleGlobalMemorySection(mounted);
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
    toggleGlobalMemorySection(mounted);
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
// 4. ProjectAssignmentEditor (client/project-assignments.tsx)
// ---------------------------------------------------------------------------

function setupProjectAssignmentHarness(initialConfig) {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const teamDialog = loadRealTeamDialog(harness);
  const teamUi = loadRealTeamUi(harness);
  const toasts = { show: [], error: [] };
  const knowledgeDialogProps = [];

  const engineersData = {
    engineers: [
      makeEngineer({ slug: "fe", name: "Frontend", guilds: ["UX"] }),
      makeEngineer({ slug: "be", name: "Backend", guilds: ["API"] }),
    ],
  };
  const projectsData = [{ id: "prj_1", name: "Demo App", path: "/repo/app" }];
  const projectRefs = [{ id: "prj_1", hostId: "local" }];

  const state = {
    projectTeamQuery: {
      data: {
        config: initialConfig ?? { version: 1, engineers: { fe: {} } },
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
      ScrollView: ui.ScrollView,
      SettingsCard: ui.SettingsCard,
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
      getErrorMessage,
      useEngineersList: () => engineersQuery,
      useProjectsList: () => projectsQuery,
      useProjectSummaries: () => summariesQuery,
      useProjectTeam: () => state.projectTeamQuery,
      useSaveProjectTeam: () => state.saveProjectTeam,
    },
    "./i18n": i18nStub,
    "./knowledge-manager": {
      KnowledgeManagerDialog: (props) => {
        knowledgeDialogProps.push(props);
        return harness.jsxRuntime.jsx(hostTag("KnowledgeManagerDialogStub"), props);
      },
    },
    "./team-dialog": {
      DiscardConfirmation: teamDialog.DiscardConfirmation,
    },
    "./team-ui": teamUi,
  });

  const hostProps = {
    theme: createTestTheme(),
    host: { id: "local" },
    layout: { compact: false, platform: "web" },
  };

  return { harness, mod, state, toasts, knowledgeDialogProps, hostProps };
}

test("ProjectAssignmentEditor unified list, inline collapsed settings, search, orphan removal, default star, and save preservation", async () => {
  const ctx = setupProjectAssignmentHarness({
    version: 1,
    engineers: {
      fe: { projectSkillsEnabled: false },
      ghost: {},
    },
  });
  const { ProjectAssignmentEditor } = ctx.mod;
  const saved = [];
  let closeCalls = 0;
  ctx.state.saveProjectTeam.mutateAsync = async (payload) => {
    saved.push(payload);
    return { config: payload.config };
  };

  const mounted = ctx.harness.mount(ProjectAssignmentEditor, {
    ...ctx.hostProps,
    projectPath: "/repo/app",
    suspended: false,
    onClose: () => {
      closeCalls += 1;
    },
  });
  try {
    const searchPlaceholder = "Search by name, handle or guild";
    const getRowSwitches = () =>
      findAll(mounted.tree(), (n) => n.type === "Switch").map((s) => [s.props.accessibilityLabel, s.props.value]);
    const getAssignSwitch = (name) =>
      findOne(
        mounted.tree(),
        (n) => n.type === "Switch" && n.props?.accessibilityLabel === `Assign ${name} to project`,
        `${name} assign Switch`,
      );

    // Stable unified order with settings collapsed by default.
    assert.deepEqual(getRowSwitches(), [
      ["Assign Frontend to project", true],
      ["Assign Backend to project", false],
    ]);
    assert.equal(findAll(mounted.tree(), (n) => n.type === "SettingsSwitch" && n.props?.label === "Project Memory & Decisions").length, 0);

    const feDisclosure = findPressableByA11yLabel(mounted.tree(), "Project settings for Frontend");
    assert.equal(feDisclosure.props.accessibilityState.expanded, false);
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Set Frontend as default for new workspaces"));
    assert.equal(findAll(mounted.tree(), (n) => n.props?.accessibilityLabel === "Project settings for Backend").length, 0);

    // Search filters by guild, handle, and empty match, then restores order.
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), searchPlaceholder).props.onChangeText("api"));
    assert.deepEqual(getRowSwitches(), [["Assign Backend to project", false]]);
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), searchPlaceholder).props.onChangeText("@fe"));
    assert.deepEqual(getRowSwitches(), [["Assign Frontend to project", true]]);
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), searchPlaceholder).props.onChangeText("zzz"));
    assert.match(textOf(mounted.tree()), /No matching Engineers\./);
    mounted.act(() => findTextInputByPlaceholder(mounted.tree(), searchPlaceholder).props.onChangeText(""));
    assert.deepEqual(getRowSwitches(), [
      ["Assign Frontend to project", true],
      ["Assign Backend to project", false],
    ]);

    // Assigning Backend keeps stable order and starts collapsed; expanding shows save-first hint.
    mounted.act(() => getAssignSwitch("Backend").props.onValueChange(true));
    assert.deepEqual(getRowSwitches(), [
      ["Assign Frontend to project", true],
      ["Assign Backend to project", true],
    ]);
    assert.equal(findPressableByA11yLabel(mounted.tree(), "Project settings for Backend").props.accessibilityState.expanded, false);
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Project settings for Backend").props.onPress());
    assert.match(textOf(mounted.tree()), /Save first to manage files\./);
    assert.equal(maybeFindPressableByText(mounted.tree(), "Manage Knowledge"), null);

    // Unassigning clears expanded state cleanly.
    mounted.act(() => getAssignSwitch("Backend").props.onValueChange(false));
    mounted.act(() => getAssignSwitch("Backend").props.onValueChange(true));
    assert.equal(findPressableByA11yLabel(mounted.tree(), "Project settings for Backend").props.accessibilityState.expanded, false);

    // Expanding Frontend shows all 3 switches and Manage Knowledge directly (no project instructions TextInput).
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Project settings for Frontend").props.onPress());
    assert.equal(findPressableByA11yLabel(mounted.tree(), "Project settings for Frontend").props.accessibilityState.expanded, true);
    const expandedCard = findAll(mounted.tree(), (n) => n.type === "SettingsCard").find((card) =>
      findAll(card, (n) => n.type === "SettingsSwitch" && n.props.label === "Project Memory & Decisions").length > 0,
    );
    assert.ok(expandedCard, "Expected expanded SettingsCard for Frontend");
    assert.equal(
      findAll(expandedCard, (n) => n.type === "TextInput").length,
      0,
      "Expanded assigned Engineer card must not contain any project instructions TextInput",
    );
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Project Memory & Decisions").props.value, true);
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.value, false);
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Global Memory & Decisions").props.value, true);
    assert.ok(findPressableByText(mounted.tree(), "Manage Knowledge"));

    // Star default, toggle global memory, remove orphan, and save.
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Set Frontend as default for new workspaces").props.onPress());
    mounted.act(() => findSettingsSwitchByLabel(mounted.tree(), "Global Memory & Decisions").props.onValueChange(false));

    // Off/on before save restores staged flags while preserving a newly chosen default.
    mounted.act(() => getAssignSwitch("Frontend").props.onValueChange(false));
    assert.equal(getAssignSwitch("Frontend").props.value, false);
    assert.equal(findAll(mounted.tree(), (n) => n.props?.accessibilityLabel === "Project settings for Frontend").length, 0);
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Set Backend as default for new workspaces").props.onPress());
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Clear Backend as default for new workspaces"));

    mounted.act(() => getAssignSwitch("Frontend").props.onValueChange(true));
    assert.equal(findPressableByA11yLabel(mounted.tree(), "Project settings for Frontend").props.accessibilityState.expanded, false);
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Clear Backend as default for new workspaces"));
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Set Frontend as default for new workspaces"));
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Project settings for Frontend").props.onPress());
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.value, false);
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Global Memory & Decisions").props.value, false);

    // Off/on restores default when no other engineer holds it.
    mounted.act(() => getAssignSwitch("Backend").props.onValueChange(false));
    mounted.act(() => getAssignSwitch("Backend").props.onValueChange(true));
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Clear Backend as default for new workspaces"));
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Set Frontend as default for new workspaces").props.onPress());

    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Remove unknown engineer @ghost").props.onPress());

    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save changes").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(closeCalls, 1);
    assert.deepEqual(saved, [
      {
        projectPath: "/repo/app",
        config: {
          version: 1,
          engineers: {
            fe: {
              default: true,
              projectSkillsEnabled: false,
              muteGlobalMemory: true,
            },
            be: {},
          },
        },
      },
    ]);
  } finally {
    mounted.unmount();
  }
});

test("ProjectAssignmentEditor guards dirty close via Cancel/Back, tracks onNavigationBlockedChange, handles save errors, busy, parseError, and nested knowledge suspension", async () => {
  const ctx = setupProjectAssignmentHarness();
  const { ProjectAssignmentEditor } = ctx.mod;
  const blockedHistory = [];
  let closeCalls = 0;

  const baseProps = {
    ...ctx.hostProps,
    projectPath: "/repo/app",
    suspended: false,
    onClose: () => {
      closeCalls += 1;
    },
    onNavigationBlockedChange: (blocked) => {
      blockedHistory.push(blocked);
    },
  };

  const mounted = ctx.harness.mount(ProjectAssignmentEditor, baseProps);
  try {
    assert.equal(blockedHistory.at(-1), false);

    // Clean close via Cancel and Back to projects.
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Back to projects").props.onPress());
    assert.equal(closeCalls, 2);

    // Dirty edit blocks navigation and shows inline confirmation (hiding footer).
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Project settings for Frontend").props.onPress());
    mounted.act(() => findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.onValueChange(false));
    assert.equal(blockedHistory.at(-1), true);
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Back to projects").props.onPress());
    assert.match(textOf(mounted.tree()), /Save & close/);
    assert.equal(maybeFindPressableByText(mounted.tree(), "Save changes"), null);

    // Keep editing restores form; reverting clears blocked flag.
    mounted.act(() => findPressableByText(mounted.tree(), "Keep editing").props.onPress());
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.value, false);
    mounted.act(() => findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.onValueChange(true));
    assert.equal(blockedHistory.at(-1), false);
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    assert.equal(closeCalls, 3);

    // Save error preserves draft; busy blocks Cancel and Back; Save & close succeeds.
    ctx.state.saveProjectTeam.mutateAsync = async () => {
      throw new Error("write denied");
    };
    mounted.act(() => findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.onValueChange(false));
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    await mounted.actAsync(async () => {
      findPressableByText(mounted.tree(), "Save & close").props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(textOf(mounted.tree()), /write denied/);
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.value, false);
    assert.equal(closeCalls, 3);

    ctx.state.saveProjectTeam.isPending = true;
    mounted.rerender({ ...baseProps });
    assert.equal(blockedHistory.at(-1), true);
    mounted.act(() => findPressableByText(mounted.tree(), "Cancel").props.onPress());
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Back to projects").props.onPress());
    assert.equal(closeCalls, 3);
    ctx.state.saveProjectTeam.isPending = false;
    mounted.rerender({ ...baseProps });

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
    assert.equal(saved[0].config.engineers.fe.projectSkillsEnabled, false);
    assert.equal(closeCalls, 4);

    // Nested Manage Knowledge hides editor, blocks navigation, and survives suspended toggle.
    mounted.act(() => findPressableByText(mounted.tree(), "Manage Knowledge").props.onPress());
    assert.ok(findOne(mounted.tree(), (n) => n.type === "KnowledgeManagerDialogStub", "KnowledgeManagerDialogStub"));
    assert.equal(blockedHistory.at(-1), true);
    assert.equal(
      findAll(mounted.tree(), (n) => n.type === "View" && n.props?.["aria-hidden"] === true).length > 0,
      true,
    );
    mounted.rerender({ ...baseProps, suspended: true });
    assert.equal(findAll(mounted.tree(), (n) => n.type === "KnowledgeManagerDialogStub").length, 0);
    mounted.rerender({ ...baseProps, suspended: false });
    assert.ok(findOne(mounted.tree(), (n) => n.type === "KnowledgeManagerDialogStub", "KnowledgeManagerDialogStub"));
    mounted.act(() => ctx.knowledgeDialogProps.at(-1).onRequestClose());
    assert.equal(findSettingsSwitchByLabel(mounted.tree(), "Project Skills").props.value, false);
  } finally {
    mounted.unmount();
  }

  // parseError: initially broken closes cleanly; local edit + refetch parseError omits Save & close.
  const brokenCtx = setupProjectAssignmentHarness({ version: 1, engineers: {} });
  brokenCtx.state.projectTeamQuery.data = {
    config: { version: 1, engineers: {} },
    configPath: "/repo/app/.paseo/engineers.json",
    exists: true,
    parseError: "Unexpected token }",
  };
  let brokenCloses = 0;
  const brokenMount = brokenCtx.harness.mount(brokenCtx.mod.ProjectAssignmentEditor, {
    ...brokenCtx.hostProps,
    projectPath: "/repo/app",
    onClose: () => { brokenCloses += 1; },
  });
  try {
    brokenMount.act(() => findPressableByA11yLabel(brokenMount.tree(), "Back to projects").props.onPress());
    assert.equal(brokenCloses, 1);
  } finally {
    brokenMount.unmount();
  }

  const raceCtx = setupProjectAssignmentHarness();
  let raceCloses = 0;
  const raceProps = {
    ...raceCtx.hostProps,
    projectPath: "/repo/app",
    onClose: () => { raceCloses += 1; },
  };
  const raceMount = raceCtx.harness.mount(raceCtx.mod.ProjectAssignmentEditor, raceProps);
  try {
    raceMount.act(() => findPressableByA11yLabel(raceMount.tree(), "Project settings for Frontend").props.onPress());
    raceMount.act(() => findSettingsSwitchByLabel(raceMount.tree(), "Project Skills").props.onValueChange(false));
    raceCtx.state.projectTeamQuery = {
      ...raceCtx.state.projectTeamQuery,
      data: {
        config: { version: 1, engineers: {} },
        configPath: "/repo/app/.paseo/engineers.json",
        exists: true,
        parseError: "Broken JSON during edit",
      },
    };
    raceMount.rerender(raceProps);
    raceMount.act(() => findPressableByText(raceMount.tree(), "Cancel").props.onPress());
    assert.equal(maybeFindPressableByText(raceMount.tree(), "Save & close"), null);
    assert.match(textOf(raceMount.tree()), /parse error/);
    raceMount.act(() => findPressableByText(raceMount.tree(), "Keep editing").props.onPress());
    assert.equal(findSettingsSwitchByLabel(raceMount.tree(), "Project Skills").props.value, false);
    raceMount.act(() => findPressableByText(raceMount.tree(), "Cancel").props.onPress());
    raceMount.act(() => findPressableByText(raceMount.tree(), "Discard").props.onPress());
    assert.equal(raceCloses, 1);
  } finally {
    raceMount.unmount();
  }
});

// ---------------------------------------------------------------------------
// 5. KnowledgeManager & KnowledgeManagerDialog (client/knowledge-manager.tsx)
// ---------------------------------------------------------------------------

function setupKnowledgeHarness() {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const teamDialog = loadRealTeamDialog(harness);
  const teamUi = loadRealTeamUi(harness);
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
        { file: { kind: "skill", id: "demo", path: "SKILL.md" }, revision: "rev_s1", bytes: 20 },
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
    "./i18n": i18nStub,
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
    },
    "./team-dialog": teamDialog,
    "./team-ui": teamUi,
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

// ---------------------------------------------------------------------------
// 6. TeamSwitcherPopover (client/team-composer-pill.tsx)
// ---------------------------------------------------------------------------

test("TeamSwitcherPopover hides mentions/chatbox, puts guild filters above Engineers, switches active tabs, and starts idle with startOnly", async () => {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const layoutCalls = { focus: [], open: [] };
  const startCalls = [];
  let closeCalls = 0;
  let capturedPopover = null;
  let resolveStart;

  const teamUi = loadRealTeamUi(harness);

  const makeInst = (agentId, status) => ({
    agentId,
    workspaceId: "ws_1",
    title: null,
    status,
    provider: "codex",
    model: "gpt-5.4",
  });

  const feEntry = {
    engineer: makeEngineer({ slug: "fe", name: "Frontend", guilds: ["UX"] }),
    activeInstances: [makeInst("agent_fe_1", "idle")],
  };
  const qaEntry = {
    engineer: makeEngineer({ slug: "qa", name: "QA Lead", guilds: ["QA"] }),
    activeInstances: [makeInst("agent_qa_1", "running"), makeInst("agent_qa_2", "idle")],
  };
  const beEntry = {
    engineer: makeEngineer({ slug: "be", name: "Backend", guilds: ["API"] }),
    activeInstances: [],
  };
  const teamState = {
    data: {
      workspaceId: "ws_1",
      projectPath: "/repo/app",
      assigned: [feEntry, qaEntry, beEntry],
      guilds: [
        { name: "UX", slug: "ux", engineerSlugs: ["fe"], activeCount: 1 },
        { name: "QA", slug: "qa", engineerSlugs: ["qa"], activeCount: 2 },
        { name: "API", slug: "api", engineerSlugs: ["be"], activeCount: 0 },
      ],
    },
    isLoading: false,
    error: null,
    refetch: async () => ({}),
  };

  const workspaceLayout = {
    get: () => ({
      panes: [{ id: "pane_main" }],
      tabs: [
        { id: "tab_fe", paneId: "pane_main", panelId: "paseo/agent", params: { agentId: "agent_fe_1" } },
        { id: "tab_qa2", paneId: "pane_collapsed", panelId: "paseo/agent", params: { agentId: "agent_qa_2" } },
      ],
    }),
    focus: (tabId) => layoutCalls.focus.push(tabId),
    open: (target, options) => {
      layoutCalls.open.push({ target, options });
      return { tabId: `tab_opened_${target.params.agentId}`, paneId: "pane_main" };
    },
  };

  const { createTeamComposerPill, formatActiveInstanceStatus } = transpileAndLoad("client/team-composer-pill.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": { useWorkspaceLayout: () => workspaceLayout },
    "@getpaseo/plugin/client/ui": {
      ComposerPill: ui.ComposerPill,
      Icon: ui.Icon,
      ScrollView: ui.ScrollView,
      useToast: () => ({ show: () => {}, error: () => {} }),
    },
    "../shared/types": { engineerGuildSlugs },
    "./host-data": {
      getErrorMessage: (e) => (e instanceof Error ? e.message : String(e)),
      useStartOrMessageEngineer: () => ({
        isPending: false,
        mutateAsync: (payload) => {
          startCalls.push(payload);
          return new Promise((resolve) => { resolveStart = resolve; });
        },
      }),
      useWorkspaceTeam: () => teamState,
      withTeamSyncHub: (_hub, Comp) => Comp,
    },
    "./i18n": i18nStub,
    "./team-ui": teamUi,
  });

  const Pill = createTeamComposerPill({}, {});
  const pillMount = harness.mount(Pill, {
    workspaceId: "ws_1",
    openPopover: (Comp) => { capturedPopover = Comp; },
  });
  try {
    const pillNode = findOne(pillMount.tree(), (n) => n.type === "ComposerPill", "ComposerPill");
    assert.equal(pillNode.props.label, "Engineers · 3");
    pillMount.act(() => pillNode.props.onPress());
  } finally {
    pillMount.unmount();
  }
  assert.ok(capturedPopover);

  const baseProps = {
    theme: createTestTheme(),
    layout: { compact: false, platform: "web" },
    workspaceId: "ws_1",
    agentId: "agent_caller",
    close: () => { closeCalls += 1; },
    openScreen: () => {},
  };
  const mounted = harness.mount(capturedPopover, baseProps);
  try {
    // 1. No mentions or chatbox controls.
    assert.equal(formatActiveInstanceStatus("idle", true), "current");
    assert.equal(formatActiveInstanceStatus("running", false), "running");
    assert.equal(formatActiveInstanceStatus("idle", false), "open");
    assert.equal(formatActiveInstanceStatus("waiting", false), "waiting");

    const initialText = textOf(mounted.tree());
    assert.equal(findAll(mounted.tree(), (n) => n.type === "TextInput").length, 0);
    assert.doesNotMatch(initialText, /Insert @|\bSend\b|\bNotify\b/);

    // 1b. Distinct open vs not-started labels and single Pressable hit area wrapping trailing controls.
    const feRow = findPressableByA11yLabel(mounted.tree(), "Switch to Frontend");
    assert.match(textOf(feRow), /@fe · open/);
    assert.ok(findOne(feRow, (n) => n.type === "Icon" && n.props?.name === "ChevronRight", "Frontend ChevronRight"));

    const qaRow = findPressableByA11yLabel(mounted.tree(), "Switch to QA Lead");
    assert.match(textOf(qaRow), /@qa · 2 open/);
    assert.ok(findOne(qaRow, (n) => n.type === "Icon" && n.props?.name === "ChevronRight", "QA ChevronRight"));
    assert.match(textOf(findPressableByA11yLabel(mounted.tree(), "Switch to QA Lead #1")), /running/);
    assert.match(textOf(findPressableByA11yLabel(mounted.tree(), "Switch to QA Lead #2")), /open/);

    const beRow = findPressableByA11yLabel(mounted.tree(), "Start Backend");
    assert.match(textOf(beRow), /@be · not started/);
    assert.match(textOf(beRow), /Start/);
    assert.ok(findOne(beRow, (n) => n.type === "Icon" && n.props?.name === "Play", "Backend Play icon"));

    mounted.rerender({ ...baseProps, agentId: "agent_fe_1" });
    assert.match(textOf(findPressableByA11yLabel(mounted.tree(), "Switch to Frontend")), /@fe · current tab/);
    mounted.rerender({ ...baseProps, agentId: "agent_qa_2" });
    assert.match(textOf(findPressableByA11yLabel(mounted.tree(), "Switch to QA Lead #2")), /current/);
    mounted.rerender(baseProps);

    // 2. Guild filters sit above Engineers and reconcile if selected guild is removed.
    assert.ok(initialText.indexOf("Guilds") < initialText.indexOf("Engineers (3)"));
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Filter by guild UX").props.onPress());
    assert.match(textOf(mounted.tree()), /Engineers in UX \(1\)/);
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Switch to Frontend"));
    assert.equal(findAll(mounted.tree(), (n) => n.props?.accessibilityLabel === "Start Backend").length, 0);
    assert.equal(findAll(mounted.tree(), (n) => n.props?.accessibilityLabel === "Switch to QA Lead").length, 0);
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Filter by guild UX").props.onPress());
    assert.match(textOf(mounted.tree()), /Engineers \(3\)/);

    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Filter by guild API").props.onPress());
    assert.ok(findPressableByA11yLabel(mounted.tree(), "Start Backend"));
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Show all Engineers").props.onPress());
    assert.match(textOf(mounted.tree()), /Engineers \(3\)/);

    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Filter by guild UX").props.onPress());
    teamState.data = { ...teamState.data, guilds: teamState.data.guilds.filter((g) => g.slug !== "ux") };
    mounted.rerender(baseProps);
    assert.match(textOf(mounted.tree()), /Engineers \(3\)/);

    // 3. Switch to existing visible tab (focus only) and hidden collapsed tab (reveal + focus).
    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Switch to Frontend").props.onPress());
    assert.deepEqual(layoutCalls.focus, ["tab_fe"]);
    assert.equal(layoutCalls.open.length, 0);
    assert.equal(startCalls.length, 0);
    assert.equal(closeCalls, 1);

    mounted.act(() => findPressableByA11yLabel(mounted.tree(), "Switch to QA Lead #2").props.onPress());
    assert.deepEqual(layoutCalls.open, [
      { target: { panelId: "paseo/agent", params: { agentId: "agent_qa_2" } }, options: { intent: "reveal" } },
    ]);
    assert.deepEqual(layoutCalls.focus, ["tab_fe", "tab_opened_agent_qa_2"]);
    assert.equal(startCalls.length, 0);
    assert.equal(closeCalls, 2);

    // 4. Start idle engineer without message (startOnly: true), dedup double-click, reveal + focus + close.
    const startBtn = findPressableByA11yLabel(mounted.tree(), "Start Backend");
    mounted.act(() => {
      startBtn.props.onPress();
      startBtn.props.onPress();
    });
    assert.deepEqual(startCalls, [
      { workspaceId: "ws_1", engineerSlug: "be", startOnly: true, source: "ui" },
    ]);
    assert.equal("message" in startCalls[0], false);

    const startingBtn = findPressableByA11yLabel(mounted.tree(), "Start Backend");
    assert.equal(startingBtn.props.disabled, true);
    assert.match(textOf(startingBtn), /@be · starting\.\.\./);
    assert.ok(findOne(startingBtn, (n) => n.type === "ActivityIndicator", "starting ActivityIndicator"));

    await mounted.actAsync(async () => {
      resolveStart({
        action: "started",
        agentId: "agent_be_new",
        engineerSlug: "be",
        engineerName: "Backend",
        workspaceId: "ws_1",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(layoutCalls.open.at(-1), {
      target: { panelId: "paseo/agent", params: { agentId: "agent_be_new" } },
      options: { intent: "reveal" },
    });
    assert.equal(layoutCalls.focus.at(-1), "tab_opened_agent_be_new");
    assert.equal(closeCalls, 3);
  } finally {
    mounted.unmount();
  }

  let trailingPresses = 0;
  const rowMount = harness.mount(teamUi.EngineerTeamRow, {
    theme: createTestTheme(),
    name: "Frontend",
    subtitle: "@fe · open",
    activeCount: 1,
    trailing: harness.jsxRuntime.jsx(reactNative.Pressable, {
      accessibilityLabel: "Trailing Action",
      onPress: () => { trailingPresses += 1; },
      children: "Act",
    }),
  });
  try {
    const pressables = findAll(rowMount.tree(), (n) => n.type === "Pressable");
    assert.equal(pressables.length, 1);
    assert.equal(pressables[0].props.accessibilityLabel, "Trailing Action");
    rowMount.act(() => pressables[0].props.onPress());
    assert.equal(trailingPresses, 1);
  } finally {
    rowMount.unmount();
  }
});

test("compact New workspace selects assigned Engineers, respects None, and resets by project", async () => {
  const harness = createReactHarness();
  const workspace = {
    host: { id: "host" },
    project: null,
    metadata: { unrelated: true },
    async setMetadata(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete this.metadata[key];
        else this.metadata[key] = value;
      }
    },
  };
  const teams = {
    one: { dev: { default: true }, qa: {}, missing: {} },
    two: { qa: { default: true } },
    empty: { missing: {} },
  };
  const { NewWorkspaceProjectTracker } = transpileAndLoad("client/project-context-store.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "@getpaseo/plugin/client": { useNewWorkspace: () => workspace },
    "@getpaseo/plugin/client/ui": { Select: hostTag("Select") },
    "../shared/types": { getDefaultProjectEngineerSlug, INITIAL_ENGINEER_METADATA_KEY },
    "./host-data": {
      useProjectsList: () => ({ data: Object.keys(teams).map((id) => ({ id, path: id })) }),
      useProjectTeam: (path) => ({ data: { config: { engineers: teams[path] } } }),
      useEngineersList: () => ({
        data: { engineers: ["dev", "qa", "unassigned"].map((slug) => ({ slug, name: slug })) },
      }),
    },
    "./i18n": i18nStub,
  });
  const props = { layout: { compact: true } };
  const mounted = harness.mount(NewWorkspaceProjectTracker, props);
  const picker = () => findOne(mounted.tree(), (node) => node.type === "Select", "Engineer").props;
  const selected = () => workspace.metadata[INITIAL_ENGINEER_METADATA_KEY];
  try {
    assert.equal(mounted.tree(), null);
    workspace.project = { id: "one" };
    mounted.rerender(props);
    mounted.flush();
    assert.deepEqual(picker().options.map(({ value }) => value), ["__none__", "dev", "qa"]);
    assert.equal(picker().value, "dev");
    assert.deepEqual(selected(), { engineerSlug: "dev", projectId: "one" });
    await mounted.actAsync(() => picker().onValueChange({ value: "qa" }));
    assert.deepEqual(selected(), { engineerSlug: "qa", projectId: "one" });
    await mounted.actAsync(() => picker().onValueChange({ value: "__none__" }));
    mounted.rerender(props);
    assert.equal(picker().value, "__none__");
    assert.equal(selected(), undefined);

    await mounted.actAsync(() => picker().onValueChange({ value: "dev" }));
    workspace.project = { id: "two" };
    mounted.rerender(props);
    assert.deepEqual(selected(), { engineerSlug: "qa", projectId: "two" });
    assert.deepEqual(picker().options.map(({ value }) => value), ["__none__", "qa"]);
    workspace.project = { id: "empty" };
    mounted.rerender(props);
    assert.equal(mounted.tree(), null);
    assert.equal(selected(), undefined);

    workspace.project = { id: "one" };
    mounted.rerender(props);
    mounted.rerender({ layout: { compact: false } });
    assert.equal(mounted.tree(), null);
    assert.deepEqual(workspace.metadata, { unrelated: true });
  } finally {
    mounted.unmount();
  }
});

function flattenStyle(styleProp) {
  const out = {};
  const walk = (item) => {
    if (!item) return;
    if (Array.isArray(item)) {
      for (const entry of item) walk(entry);
    } else if (typeof item === "object") {
      Object.assign(out, item);
    }
  };
  walk(styleProp);
  return out;
}

test("EngineerEditorModal omits guild helper text, orders Guilds (assigned -> existing -> input), and supports Global Skills switch across create and edit", async () => {
  const ctx = setupEngineerEditorHarness();
  const { EngineerEditorModal } = ctx.mod;
  const savedPayloads = [];
  ctx.saveState.mutateAsync = async (payload) => {
    savedPayloads.push(payload);
    return payload;
  };

  // 1. Create mode: Global Skills defaults ON, toggling OFF marks dirty and saves globalSkillsEnabled: false
  const createMount = ctx.harness.mount(EngineerEditorModal, {
    open: true,
    onOpenChange: () => {},
    engineer: null,
    initialDraft: null,
    existingGuilds: ["QA", "Dev"],
    existingSlugs: [],
    hostId: "local",
    theme: ctx.theme,
    compact: false,
    platform: "web",
  });
  try {
    toggleGlobalMemorySection(createMount);
    const globalSkillsSwitch = findSettingsSwitchByLabel(createMount.tree(), "Global Skills");
    assert.equal(globalSkillsSwitch.props.value, true, "Global Skills switch must default to ON");

    createMount.act(() => globalSkillsSwitch.props.onValueChange(false));
    assert.equal(findSettingsSwitchByLabel(createMount.tree(), "Global Skills").props.value, false);

    const identitySection = findOne(
      createMount.tree(),
      (n) => n.type === "SettingsSection" && n.props.title === "Identity",
      "Identity SettingsSection",
    );
    const nameInput = findAll(identitySection, (n) => n.type === "TextInput")[0];
    createMount.act(() => nameInput.props.onChangeText("Reviewer"));
    await createMount.actAsync(async () => {
      findPressableByText(createMount.tree(), "Create Engineer").props.onPress();
      await Promise.resolve();
    });
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].engineer.globalSkillsEnabled, false);
  } finally {
    createMount.unmount();
  }

  // 2. Edit mode: Global Skills false -> toggle ON persists true; Guilds has no hint and renders Assigned -> Existing -> Input
  savedPayloads.length = 0;
  const editMount = ctx.harness.mount(EngineerEditorModal, {
    open: true,
    onOpenChange: () => {},
    engineer: makeEngineer({ slug: "fe", name: "Frontend", guilds: ["QA"], globalSkillsEnabled: false }),
    initialDraft: null,
    existingGuilds: ["QA", "Dev", "Design"],
    existingSlugs: ["fe"],
    hostId: "local",
    theme: ctx.theme,
    compact: false,
    platform: "web",
  });
  try {
    toggleGlobalMemorySection(editMount);
    const editGlobalSkillsSwitch = findSettingsSwitchByLabel(editMount.tree(), "Global Skills");
    assert.equal(editGlobalSkillsSwitch.props.value, false);
    editMount.act(() => editGlobalSkillsSwitch.props.onValueChange(true));

    const guildsSection = findOne(
      editMount.tree(),
      (n) => n.type === "SettingsSection" && n.props.title === "Guilds",
      "Guilds SettingsSection",
    );
    assert.equal(guildsSection.props.hint, undefined, "Guilds section must not render a helper hint");
    assert.equal(
      textOf(guildsSection).includes("Tag guilds to message active members with @guild."),
      false,
      "Removed guild helper text must not appear on Engineer edit page",
    );

    // Already-assigned guild ("QA") is excluded from clickable existing-guild pills
    const guildButtons = findAll(guildsSection, (n) => n.type === "Pressable");
    assert.equal(
      guildButtons.some((btn) => textOf(btn).trim() === "QA"),
      false,
      "Already-assigned guild must not appear in Existing guilds quick-assign row",
    );

    const orderedControls = [];
    findAll(guildsSection, (node) => {
      if (node.type === "Pressable" && node.props.accessibilityLabel === "Remove guild QA") {
        orderedControls.push("assigned");
      } else if (node.type === "Pressable" && textOf(node).trim() === "Dev") {
        orderedControls.push("existing");
      } else if (node.type === "TextInput") {
        orderedControls.push("input");
      }
      return false;
    });
    assert.deepEqual(
      orderedControls,
      ["assigned", "existing", "input"],
      "Guilds section must render in order: Assigned guilds -> Existing guilds -> New guild input",
    );

    // Click existing guild pill "Dev", type a brand-new guild "Platform" + Add, remove "QA", and save
    editMount.act(() => findPressableByText(guildsSection, "Dev").props.onPress());
    assert.ok(findPressableByA11yLabel(editMount.tree(), "Remove guild Dev"));
    const guildInputNode = findOne(
      findOne(editMount.tree(), (n) => n.type === "SettingsSection" && n.props.title === "Guilds", "Guilds section"),
      (n) => n.type === "TextInput",
      "New guild TextInput",
    );
    editMount.act(() => guildInputNode.props.onChangeText("Platform"));
    editMount.act(() => findPressableByText(editMount.tree(), "Add").props.onPress());
    assert.ok(findPressableByA11yLabel(editMount.tree(), "Remove guild Platform"));
    editMount.act(() => findPressableByA11yLabel(editMount.tree(), "Remove guild QA").props.onPress());
    await editMount.actAsync(async () => {
      findPressableByText(editMount.tree(), "Save changes").props.onPress();
      await Promise.resolve();
    });
    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0].engineer.guilds, ["Dev", "Platform"]);
    assert.equal(savedPayloads[0].engineer.globalSkillsEnabled, true);
  } finally {
    editMount.unmount();
  }
});

test("TeamScreen 'Memory and Dreaming' tab (en + zh-CN) lists Engineers above Dreaming settings and opens the real global KnowledgeManagerDialog end to end", async () => {
  function mountTeamScreen({ locale = "en", engineers = [] } = {}) {
    const harness = createReactHarness();
    const { reactNative, ui } = createBaseReactNativeStub();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => locale,
      subscribe: () => () => {},
    });
    const locI18n = {
      messages,
      defaultEnglishT,
      useTeamTranslation: () => ({
        locale: runtime.locale,
        t: (key, ...args) => runtime.t(messages, key, ...args),
      }),
    };
    const teamUi = loadTeamUi(harness.react, harness.jsxRuntime, locI18n);
    const teamDialog = loadTeamDialog(harness.react, harness.jsxRuntime, locI18n);
    const editorCalls = [];
    const knowledgeWrites = [];
    const listQueries = [];

    const knowledgeManagerMod = transpileAndLoad("client/knowledge-manager.tsx", {
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": reactNative,
      "@getpaseo/plugin/client/ui": {
        Icon: ui.Icon,
        Markdown: ui.Markdown,
        TextInput: ui.TextInput,
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "./i18n": locI18n,
      "./journal-view": { JournalView: hostTag("JournalViewStub") },
      "./knowledge-data": {
        formatBytes,
        formatKnowledgeFileLabel,
        getErrorMessage,
        isConflictError,
        knowledgeFileKey,
        knowledgeFilesEqual,
        knowledgeTargetSignature,
        normalizeKnowledgeTarget,
        useDreamStart: () => ({ isPending: false, mutateAsync: async () => ({}) }),
        useKnowledgeDelete: () => ({ isPending: false, mutateAsync: async () => ({}) }),
        useKnowledgeList: (_hostId, target, enabled) => {
          if (enabled && target) listQueries.push(target);
          return {
            isLoading: false,
            isFetching: false,
            error: null,
            data: {
              items: [{ file: { kind: "memory" }, revision: "r1", bytes: 12 }],
              memoryEnabled: true,
              skillsEnabled: true,
              dream: { status: "idle", jobId: null, error: null },
            },
            refetch: async () => ({}),
          };
        },
        useKnowledgeRead: (_hostId, _target, file, enabled) => ({
          isLoading: false,
          isFetching: false,
          error: null,
          data: enabled && file ? { text: "Global note", revision: "r1" } : undefined,
          refetch: async () => ({ data: { text: "Global note", revision: "r1" } }),
        }),
        useKnowledgeWrite: () => ({
          isPending: false,
          mutateAsync: async (payload) => {
            knowledgeWrites.push(payload);
            return { revision: "r2", journalId: "j1" };
          },
        }),
      },
      "./team-dialog": teamDialog,
      "./team-ui": teamUi,
    });

    const { TeamScreen } = transpileAndLoad("client/team-screen.tsx", {
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": reactNative,
      "@getpaseo/plugin/client/ui": {
        ...ui,
        ProviderIcon: hostTag("ProviderIcon"),
        useToast: () => ({ show: () => {}, error: () => {} }),
      },
      "../shared/types": {
        buildDuplicateEngineer,
        isGlobalMemoryEnabled,
        normalizeGuilds,
        slugify,
      },
      "./dream-settings": { DreamSettingsCard: hostTag("DreamSettingsCardStub") },
      "./engineer-editor": {
        EngineerEditorModal: (props) => {
          editorCalls.push(props);
          return harness.jsxRuntime.jsx(hostTag("EngineerEditorStub"), { open: props.open });
        },
      },
      "./host-data": {
        getErrorMessage,
        resolveEngineerModelSummary: () => ({ provider: "codex", label: "codex" }),
        useAgentProfiles: () => ({ data: [], isLoading: false }),
        useDeleteEngineer: () => ({ isPending: false, mutateAsync: async () => ({ deleted: true }) }),
        useEngineersList: () => ({ data: { engineers }, isLoading: false, error: null, refetch: async () => {} }),
        useProjectsList: () => ({ data: [{ id: "p1", name: "App", path: "/repo/app" }], isLoading: false }),
      },
      "./i18n": locI18n,
      "./knowledge-manager": knowledgeManagerMod,
      "./project-assignments": {
        ProjectAssignmentEditor: hostTag("ProjectAssignmentEditorStub"),
        ProjectAssignmentsList: hostTag("ProjectAssignmentsListStub"),
      },
      "./team-dialog": teamDialog,
      "./team-ui": teamUi,
    });

    const baseProps = {
      theme: createTestTheme(),
      host: { id: "local" },
      layout: { compact: false, platform: "web" },
      params: {},
    };
    const mounted = harness.mount(TeamScreen, baseProps);
    return { mounted, baseProps, editorCalls, knowledgeWrites, listQueries };
  }

  const engineers = [
    makeEngineer({ slug: "alpha", name: "Alpha" }),
    makeEngineer({ slug: "beta", name: "Beta", globalMemoryEnabled: false }),
  ];

  // English flow: tab label, Engineers listed above Dreaming settings, real KnowledgeManagerDialog edit+save, scrollWrapper hidden, deep-link dismissal
  const enCtx = mountTeamScreen({ locale: "en", engineers });
  try {
    enCtx.mounted.act(() => findPressableByText(enCtx.mounted.tree(), "Memory and Dreaming").props.onPress());

    const renderedText = textOf(enCtx.mounted.tree());
    assert.match(renderedText, /Alpha/);
    assert.match(renderedText, /Beta/);

    const sectionOrder = [];
    findAll(enCtx.mounted.tree(), (node) => {
      if (node.type === "SettingsSection" && textOf(node).includes("Alpha")) {
        sectionOrder.push("engineers-memory-list");
      } else if (node.type === "DreamSettingsCardStub") {
        sectionOrder.push("dream-settings");
      }
      return false;
    });
    assert.deepEqual(sectionOrder, ["engineers-memory-list", "dream-settings"]);

    // Click Alpha row -> opens real KnowledgeManagerDialog targeting global scope for @alpha
    enCtx.mounted.act(() =>
      findOne(
        enCtx.mounted.tree(),
        (n) => n.type === "Pressable" && textOf(n).includes("@alpha"),
        "Alpha global memory row",
      ).props.onPress(),
    );
    assert.deepEqual(enCtx.listQueries.at(-1), { scope: "global", engineerSlug: "alpha" });
    assert.ok(findDialogCard(enCtx.mounted.tree()));

    // Underlying screen scrollWrapper is hidden from assistive tech while wide overlay is open
    const scrollWrapper = findOne(
      enCtx.mounted.tree(),
      (n) => n.type === "View" && n.props["aria-hidden"] === true && n.props.accessibilityElementsHidden === true,
      "hidden scrollWrapper",
    );
    assert.equal(scrollWrapper.props.pointerEvents, "none");

    // Real file open -> edit -> save inside the modal writes to Alpha's global memory.md
    enCtx.mounted.act(() =>
      findOne(
        enCtx.mounted.tree(),
        (n) => n.type === "Pressable" && textOf(n).includes("memory.md"),
        "memory.md row",
      ).props.onPress(),
    );
    const editorInput = findOne(
      findDialogCard(enCtx.mounted.tree()),
      (n) => n.type === "TextInput",
      "memory.md editor TextInput",
    );
    enCtx.mounted.act(() => editorInput.props.onChangeText("Updated global note"));
    await enCtx.mounted.actAsync(async () => {
      findPressableByText(findDialogCard(enCtx.mounted.tree()), "Save").props.onPress();
      await Promise.resolve();
    });
    assert.equal(enCtx.knowledgeWrites.length, 1);
    assert.deepEqual(enCtx.knowledgeWrites[0].target, { scope: "global", engineerSlug: "alpha" });
    assert.deepEqual(enCtx.knowledgeWrites[0].file, { kind: "memory" });
    assert.equal(enCtx.knowledgeWrites[0].text, "Updated global note");

    // Deep-link navigation to a project dismisses the open global knowledge modal
    enCtx.mounted.rerender({
      ...enCtx.baseProps,
      params: { tab: "projects", projectPath: "/repo/app", requestId: "req_1" },
    });
    assert.equal(
      findAll(enCtx.mounted.tree(), (n) => n.type === "View" && n.props?.role === "dialog").length,
      0,
    );

    // Re-open the global knowledge modal, then navigate via params.tab WITHOUT projectPath -> modal also closes
    enCtx.mounted.rerender({
      ...enCtx.baseProps,
      params: { tab: "memory", requestId: "req_2" },
    });
    enCtx.mounted.act(() =>
      findPressableByA11yLabel(enCtx.mounted.tree(), "Manage global knowledge for Alpha").props.onPress(),
    );
    assert.equal(
      findAll(enCtx.mounted.tree(), (n) => n.type === "View" && n.props?.role === "dialog").length,
      1,
    );
    enCtx.mounted.rerender({
      ...enCtx.baseProps,
      params: { tab: "engineers", requestId: "req_3" },
    });
    assert.equal(
      findAll(enCtx.mounted.tree(), (n) => n.type === "View" && n.props?.role === "dialog").length,
      0,
    );
  } finally {
    enCtx.mounted.unmount();
  }

  // Simplified Chinese localization check on third tab label
  const zhCtx = mountTeamScreen({ locale: "zh-CN", engineers });
  try {
    const zhTab = findPressableByText(zhCtx.mounted.tree(), "记忆与整理");
    zhCtx.mounted.act(() => zhTab.props.onPress());
    assert.match(textOf(zhCtx.mounted.tree()), /Alpha/);
    assert.match(textOf(zhCtx.mounted.tree()), /Beta/);
  } finally {
    zhCtx.mounted.unmount();
  }

  // Empty engineers state in Memory and Dreaming tab offers Create CTA
  const emptyCtx = mountTeamScreen({ locale: "en", engineers: [] });
  try {
    emptyCtx.mounted.act(() => findPressableByText(emptyCtx.mounted.tree(), "Memory and Dreaming").props.onPress());
    const memorySection = findOne(
      emptyCtx.mounted.tree(),
      (n) => n.type === "SettingsSection",
      "Empty memory SettingsSection",
    );
    emptyCtx.mounted.act(() =>
      findOne(memorySection, (n) => n.type === "Pressable", "Create Engineer CTA").props.onPress(),
    );
    assert.equal(emptyCtx.editorCalls.at(-1).open, true);
  } finally {
    emptyCtx.mounted.unmount();
  }
});

test("KnowledgeManagerDialog renders noticeably larger than standard TeamDialog on wide screens and still mounts cleanly on compact/native hosts", () => {
  const defaultHarness = createReactHarness();
  const { TeamDialog } = loadRealTeamDialog(defaultHarness);
  const stdMount = defaultHarness.mount(TeamDialog, {
    title: "Standard Dialog",
    open: true,
    onRequestClose: () => {},
    theme: createTestTheme(),
    compact: false,
    platform: "web",
    children: null,
  });

  const kmCtx = setupKnowledgeHarness();
  const { KnowledgeManagerDialog } = kmCtx.mod;
  const kmWideMount = kmCtx.harness.mount(KnowledgeManagerDialog, {
    open: true,
    onRequestClose: () => {},
    hostId: "local",
    target: { scope: "global", engineerSlug: "fe" },
    title: "Frontend · Global Knowledge",
    theme: kmCtx.theme,
    compact: false,
    platform: "web",
  });

  const kmCompactCtx = setupKnowledgeHarness();
  const kmCompactMount = kmCompactCtx.harness.mount(kmCompactCtx.mod.KnowledgeManagerDialog, {
    open: true,
    onRequestClose: () => {},
    hostId: "local",
    target: { scope: "global", engineerSlug: "fe" },
    title: "Frontend · Global Knowledge",
    theme: kmCompactCtx.theme,
    compact: true,
    platform: "ios",
  });

  try {
    const stdStyle = flattenStyle(findDialogCard(stdMount.tree()).props.style);
    const kmStyle = flattenStyle(findDialogCard(kmWideMount.tree()).props.style);

    assert.ok(
      kmStyle.maxWidth > stdStyle.maxWidth,
      `Knowledge modal maxWidth (${kmStyle.maxWidth}) must be wider than standard TeamDialog (${stdStyle.maxWidth})`,
    );
    assert.equal(stdStyle.height, undefined);
    assert.ok(kmStyle.height, "Knowledge modal must expand height on wide screens");

    // Wide editor has a larger minimum height than compact/native editor
    kmWideMount.act(() =>
      findOne(kmWideMount.tree(), (n) => n.type === "Pressable" && textOf(n).includes("memory.md"), "wide memory.md row").props.onPress(),
    );
    const wideEditorStyle = flattenStyle(
      findOne(findDialogCard(kmWideMount.tree()), (n) => n.type === "TextInput", "wide editor").props.style,
    );

    const nativeModal = findOne(kmCompactMount.tree(), (n) => n.type === "Modal", "compact native Modal");
    assert.equal(nativeModal.props.open, true);
    kmCompactMount.act(() =>
      findOne(kmCompactMount.tree(), (n) => n.type === "Pressable" && textOf(n).includes("memory.md"), "compact memory.md row").props.onPress(),
    );
    const compactEditorStyle = flattenStyle(
      findOne(kmCompactMount.tree(), (n) => n.type === "TextInput", "compact editor").props.style,
    );

    assert.ok(
      wideEditorStyle.minHeight > compactEditorStyle.minHeight,
      `Wide editor minHeight (${wideEditorStyle.minHeight}) must exceed compact minHeight (${compactEditorStyle.minHeight})`,
    );
  } finally {
    stdMount.unmount();
    kmWideMount.unmount();
    kmCompactMount.unmount();
  }
});

test("JournalView Load more clears loading state when page 1 refreshes while a pagination request is in flight", async () => {
  const harness = createReactHarness();
  const { reactNative, ui } = createBaseReactNativeStub();
  const teamUi = loadRealTeamUi(harness);

  let resolveLoadMore;
  const loadMorePromise = new Promise((resolve) => {
    resolveLoadMore = resolve;
  });

  const firstPageState = {
    isLoading: false,
    isFetching: false,
    error: null,
    dataUpdatedAt: 100,
    data: {
      entries: [
        {
          id: "entry_1",
          at: 1700000000000,
          source: "ui",
          agentId: null,
          files: [{ kind: "memory" }],
          canUndo: true,
        },
      ],
      nextCursor: "cursor_2",
    },
    refetch: async () => ({}),
  };

  const { JournalView } = transpileAndLoad("client/journal-view.tsx", {
    react: harness.react,
    "react/jsx-runtime": harness.jsxRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": {
      useRpc: () => () => loadMorePromise,
    },
    "@getpaseo/plugin/client/ui": {
      Icon: ui.Icon,
      useToast: () => ({ show: () => {}, error: () => {} }),
    },
    "../shared/rpc": { journalListRpc: {} },
    "./i18n": i18nStub,
    "./knowledge-data": {
      formatKnowledgeFileLabel,
      getErrorMessage,
      isConflictError,
      knowledgeTargetSignature,
      normalizeKnowledgeTarget,
      useJournalEntry: () => ({
        isLoading: false,
        error: null,
        data: {
          entry: firstPageState.data.entries[0],
          changes: [{ file: { kind: "memory" }, before: "a", after: "b" }],
        },
      }),
      useJournalList: () => ({ ...firstPageState }),
      useJournalUndo: () => ({ isPending: false, mutateAsync: async () => ({ journalId: "u1" }) }),
    },
    "./team-ui": teamUi,
  });

  const props = {
    hostId: "local",
    target: { scope: "global", engineerSlug: "fe" },
    theme: createTestTheme(),
    compact: false,
    active: true,
  };

  const mounted = harness.mount(JournalView, props);
  try {
    // Trigger Load more -> button enters loading state
    mounted.act(() => findPressableByText(mounted.tree(), "Load more").props.onPress());
    assert.ok(findPressableByText(mounted.tree(), "Loading..."));

    // Page 1 refreshes (dataUpdatedAt advances) while Load more RPC is still in flight
    firstPageState.dataUpdatedAt = 200;
    mounted.rerender({ ...props });

    // In-flight Load more resolves late (stale) -> loading must NOT stay stuck true
    await mounted.actAsync(async () => {
      resolveLoadMore({ entries: [], nextCursor: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    const loadMoreBtn = findPressableByText(mounted.tree(), "Load more");
    assert.equal(loadMoreBtn.props.disabled, false, "Load more must not stay stuck disabled after stale refresh");
  } finally {
    mounted.unmount();
  }
});
