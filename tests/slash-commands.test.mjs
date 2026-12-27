import assert from "node:assert/strict";
import test from "node:test";
import { PluginTranslationRuntime } from "../node_modules/@getpaseo/plugin/dist/client/translations.js";
import {
  dispatchTargetRpc,
  dreamStartRpc,
  learnRpc,
  listEngineersRpc,
  messageGuildRpc,
} from "../shared/rpc.ts";
import {
  ENGINEER_METADATA_KEY,
  RESERVED_SLASH_COMMANDS,
} from "../shared/types.ts";
import { registerTeamSlashCommands } from "../client/slash-commands.ts";
import { makeEngineer } from "./helpers/mock-paseo.mjs";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 5) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    p = p.then(() => {});
  }
  return p;
}

function createSlashTestHarness({ onRpc, locale: initialLocale = "en" } = {}) {
  const registered = new Map();
  const cleanupCalls = [];
  const rpcCalls = [];
  const openedPanels = [];
  const subscribers = new Set();
  const localeListeners = new Set();
  let currentLocale = initialLocale;
  let focusedTab = null;
  let throwOnOpen = false;
  let throwingCleanupName = null;

  const translationRuntime = new PluginTranslationRuntime({
    getLocale: () => currentLocale,
    subscribe(listener) {
      localeListeners.add(listener);
      return () => localeListeners.delete(listener);
    },
  });

  const client = {
    i18n: translationRuntime,
    addSlashCommand(contribution) {
      registered.set(contribution.name, contribution);
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        cleanupCalls.push(contribution.name);
        if (registered.get(contribution.name) === contribution) {
          registered.delete(contribution.name);
        }
        if (throwingCleanupName === contribution.name) {
          throw new Error(`Cleanup boom for ${contribution.name}`);
        }
      };
    },
    async rpc(contract, input) {
      rpcCalls.push({ name: contract.name, input });
      if (onRpc) {
        return onRpc(contract, input, rpcCalls.length);
      }
      if (contract.name === listEngineersRpc.name) {
        return { engineers: [], storageDir: "/tmp/engineers" };
      }
      if (contract.name === dispatchTargetRpc.name) {
        return { deliveries: [], warnings: [], summary: "ok" };
      }
      if (contract.name === messageGuildRpc.name) {
        return { guild: input.guild, deliveries: [], warnings: [] };
      }
      if (contract.name === dreamStartRpc.name) {
        return { dream: { status: "queued", jobId: "dream_1", error: null } };
      }
      if (contract.name === learnRpc.name) {
        return { sent: true };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
  };

  const syncHub = {
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    emit(event) {
      for (const listener of [...subscribers]) {
        listener(event);
      }
    },
  };

  const workspaceLayout = {
    get() {
      return {
        panes: [],
        tabs: focusedTab ? [focusedTab] : [],
        focusedPaneId: null,
        focusedTabId: focusedTab ? focusedTab.id : null,
        explorer: { visible: false },
      };
    },
    open(target, options) {
      openedPanels.push({ target, options });
      if (throwOnOpen) {
        throw new Error("layout unavailable");
      }
      return { tabId: "tab_new", paneId: null };
    },
  };

  return {
    client,
    syncHub,
    workspaceLayout,
    registered,
    cleanupCalls,
    rpcCalls,
    openedPanels,
    subscribers,
    setFocusedTab(tab) {
      focusedTab = tab;
    },
    setThrowOnOpen(val) {
      throwOnOpen = val;
    },
    setThrowingCleanup(name) {
      throwingCleanupName = name;
    },
    resolveText(text, locale = currentLocale) {
      return translationRuntime.resolve(text, locale);
    },
    setLocale(nextLocale) {
      currentLocale = nextLocale;
      for (const listener of localeListeners) listener();
    },
    disposeI18n() {
      translationRuntime.dispose();
    },
  };
}

test("/engineer and /guild parse target, @ prefix, multiline messages, and empty args", async () => {
  const harness = createSlashTestHarness();
  const dispose = registerTeamSlashCommands(harness.client, harness.syncHub);
  await flushMicrotasks();

  try {
    const engineerCmd = harness.registered.get("engineer");
    const guildCmd = harness.registered.get("guild");
    assert.ok(engineerCmd);
    assert.ok(guildCmd);

    // Empty /engineer opens team panel without calling dispatchTargetRpc
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "   ",
    });
    assert.deepEqual(harness.openedPanels[0], {
      target: { panelId: "team" },
      options: undefined,
    });
    assert.equal(
      harness.rpcCalls.filter((c) => c.name === dispatchTargetRpc.name).length,
      0,
    );

    // /engineer target only strips leading @ and omits message
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "  @frontenddev  ",
    });
    assert.deepEqual(harness.rpcCalls.at(-1), {
      name: dispatchTargetRpc.name,
      input: {
        workspaceId: "ws_1",
        target: "frontenddev",
        source: "slash",
      },
    });

    // /engineer with multiline message + focused agent tab
    harness.setFocusedTab({
      id: "tab_a",
      panelId: "paseo/agent",
      params: { agentId: "agent_focus" },
    });
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "@frontenddev Line 1\nLine 2",
    });
    assert.deepEqual(harness.rpcCalls.at(-1), {
      name: dispatchTargetRpc.name,
      input: {
        workspaceId: "ws_1",
        target: "frontenddev",
        message: "Line 1\nLine 2",
        fromAgentId: "agent_focus",
        source: "slash",
      },
    });

    // Non-agent focused tab omits fromAgentId
    harness.setFocusedTab({
      id: "tab_b",
      panelId: "paseo/file",
      params: { path: "README.md" },
    });
    await guildCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "@qa Check this\nnow",
    });
    assert.deepEqual(harness.rpcCalls.at(-1), {
      name: messageGuildRpc.name,
      input: {
        workspaceId: "ws_1",
        guild: "qa",
        message: "Check this\nnow",
        source: "slash",
      },
    });

    // /guild rejects missing guild or missing message
    await assert.rejects(
      () =>
        guildCmd.onSubmit({
          workspace: { id: "ws_1" },
          workspaceLayout: harness.workspaceLayout,
          args: "   ",
        }),
      /Usage: \/guild <guild> <message>/,
    );
    await assert.rejects(
      () =>
        guildCmd.onSubmit({
          workspace: { id: "ws_1" },
          workspaceLayout: harness.workspaceLayout,
          args: "@qa   ",
        }),
      /Usage: \/guild <guild> <message>/,
    );
  } finally {
    dispose();
  }
});

test("dynamic slash commands normalize names, skip invalid/reserved names, deduplicate, and truncate descriptions", async () => {
  const longGoal = "Build ultra-fast accessible interfaces with consistent design tokens across all platforms";
  const engineers = [
    makeEngineer({ slug: "fe_dev", name: "FE Dev", guilds: ["QA", "2nd-tier", "plan"] }),
    makeEngineer({ slug: "fe-dev", name: "FE Dash", guilds: [] }),
    makeEngineer({ slug: "123dev", name: "Digit Dev", guilds: [] }),
    makeEngineer({ slug: "qa", name: "QA Lead", guilds: ["QA"] }),
    makeEngineer({ slug: "help", name: "Help Bot", guilds: [] }),
    makeEngineer({ slug: "review", name: "Review Bot", guilds: [] }),
    makeEngineer({ slug: "engineer", name: "Eng Bot", guilds: [] }),
    makeEngineer({ slug: "docs", name: "Docs", goal: longGoal, guilds: ["Frontend"] }),
    makeEngineer({
      slug: "long-name",
      name: "Principal Distributed Systems Reliability Architect",
      goal: "Own incident response and SLOs across clusters",
      guilds: [],
    }),
    makeEngineer({ slug: "quiet", name: "Quiet Bot", goal: "", guilds: [] }),
    makeEngineer({ slug: "exact-72", name: "Exact", goal: "x".repeat(64), guilds: [] }),
    makeEngineer({ slug: "over-73", name: "Exact", goal: "x".repeat(65), guilds: [] }),
  ];

  const harness = createSlashTestHarness({
    onRpc: async (contract, input) => {
      if (contract.name === listEngineersRpc.name) {
        return { engineers, storageDir: "/tmp/engineers" };
      }
      return { deliveries: [], warnings: [], summary: "ok" };
    },
  });

  const dispose = registerTeamSlashCommands(harness.client, harness.syncHub);
  await flushMicrotasks();

  try {
    // Underscore -> hyphen, dispatches original slug
    const feCmd = harness.registered.get("fe-dev");
    assert.ok(feCmd);
    await feCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fix header",
    });
    assert.equal(harness.rpcCalls.at(-1).input.target, "fe_dev");

    // Digit-leading engineer & guild skipped
    assert.equal(harness.registered.has("123dev"), false);
    assert.equal(harness.registered.has("2nd-tier"), false);

    // Reserved names are never dynamically overwritten
    for (const reserved of ["help", "plan", "review", "clear", "status", "team"]) {
      assert.ok(RESERVED_SLASH_COMMANDS.has(reserved));
      assert.equal(harness.registered.has(reserved), false);
    }

    // Engineer wins over guild with identical slug ("qa")
    const qaCmd = harness.registered.get("qa");
    assert.ok(qaCmd);
    assert.equal(harness.resolveText(qaCmd.argumentHint, "en"), "[message]");
    assert.equal(harness.resolveText(qaCmd.argumentHint, "zh-CN"), "[消息]");

    // Guild command requires a message and dispatches with guildSlug
    const frontendGuildCmd = harness.registered.get("frontend");
    assert.ok(frontendGuildCmd);
    assert.equal(harness.resolveText(frontendGuildCmd.argumentHint, "en"), "<message>");
    assert.equal(harness.resolveText(frontendGuildCmd.argumentHint, "zh-CN"), "<消息>");
    assert.equal(
      harness.resolveText(frontendGuildCmd.description, "zh-CN"),
      "向公会 Frontend 中活跃的工程师发送消息",
    );
    await assert.rejects(
      () =>
        frontendGuildCmd.onSubmit({
          workspace: { id: "ws_1" },
          workspaceLayout: harness.workspaceLayout,
          args: "  ",
        }),
      /Usage: \/frontend <message>/,
    );
    await frontendGuildCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "review spacing",
    });
    assert.deepEqual(harness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      target: "frontend",
      message: "review spacing",
      source: "slash",
    });

    // Combined "${name} - ${goal}" description truncates at 72 chars with "..."
    const docsCmd = harness.registered.get("docs");
    assert.ok(docsCmd);
    assert.equal(docsCmd.description.startsWith("Docs - "), true);
    assert.equal(docsCmd.description.length, 72);
    assert.equal(docsCmd.description.endsWith("..."), true);

    const longNameCmd = harness.registered.get("long-name");
    assert.ok(longNameCmd);
    assert.equal(
      longNameCmd.description.startsWith("Principal Distributed Systems Reliability Architect - "),
      true,
    );
    assert.equal(longNameCmd.description.length, 72);
    assert.equal(longNameCmd.description.endsWith("..."), true);

    const quietCmd = harness.registered.get("quiet");
    assert.ok(quietCmd);
    assert.equal(harness.resolveText(quietCmd.description, "en"), "Start or message Quiet Bot");
    assert.equal(harness.resolveText(quietCmd.description, "zh-CN"), "启动 Quiet Bot 或向其发送消息");

    // Exact 72-char combined description is not truncated; 73-char is truncated to 72 with "..."
    const exact72 = harness.registered.get("exact-72");
    assert.ok(exact72);
    assert.equal(exact72.description, `Exact - ${"x".repeat(64)}`);
    assert.equal(exact72.description.length, 72);

    const over73 = harness.registered.get("over-73");
    assert.ok(over73);
    assert.equal(over73.description.length, 72);
    assert.equal(over73.description.endsWith("..."), true);
    assert.equal(over73.description, `Exact - ${"x".repeat(61)}...`);
  } finally {
    dispose();
  }
});

test("monotonic syncVersion guard drops stale responses, honors dispose, and handles syncHub reasons & errors", async () => {
  const deferred1 = createDeferred();
  const deferred2 = createDeferred();
  const deferred3 = createDeferred();
  const deferred4 = createDeferred();
  let listCalls = 0;

  const harness = createSlashTestHarness({
    onRpc: async (contract) => {
      if (contract.name === listEngineersRpc.name) {
        listCalls += 1;
        if (listCalls === 1) return deferred1.promise;
        if (listCalls === 2) return deferred2.promise;
        if (listCalls === 3) return deferred3.promise;
        if (listCalls === 4) return deferred4.promise;
        return { engineers: [makeEngineer({ slug: "gamma", name: "Gamma", guilds: [] })], storageDir: "/tmp" };
      }
      return { deliveries: [], warnings: [], summary: "ok" };
    },
  });

  const dispose = registerTeamSlashCommands(harness.client, harness.syncHub);

  // Trigger second sync before first resolves; project/agent_lifecycle must NOT trigger sync
  harness.syncHub.emit({ reason: "project", timestamp: 1 });
  harness.syncHub.emit({ reason: "agent_lifecycle", timestamp: 2 });
  assert.equal(listCalls, 1);

  harness.syncHub.emit({ reason: "engineers", timestamp: 3 });
  assert.equal(listCalls, 2);

  // Fast RPC #2 finishes first -> registers /beta
  deferred2.resolve({
    engineers: [makeEngineer({ slug: "beta", name: "Beta", guilds: [] })],
    storageDir: "/tmp",
  });
  await flushMicrotasks();
  assert.equal(harness.registered.has("beta"), true);

  // Slow stale RPC #1 finishes after -> ignored; /beta stays active without cleanup
  deferred1.resolve({
    engineers: [makeEngineer({ slug: "alpha", name: "Alpha", guilds: [] })],
    storageDir: "/tmp",
  });
  await flushMicrotasks();
  assert.equal(harness.registered.has("beta"), true);
  assert.equal(harness.registered.has("alpha"), false);
  assert.equal(harness.cleanupCalls.includes("beta"), false);

  // Transient failure swallowed, next "sync" event recovers (and throwing cleanup does not stop teardown)
  harness.setThrowingCleanup("beta");
  harness.syncHub.emit({ reason: "sync", timestamp: 4 });
  assert.equal(listCalls, 3);
  deferred3.reject(new Error("RPC temporarily down"));
  await flushMicrotasks();
  assert.equal(harness.registered.has("beta"), true);

  // Fourth call starts, then dispose() before it resolves -> late resolution ignored
  harness.syncHub.emit({ reason: "engineers", timestamp: 5 });
  assert.equal(listCalls, 4);
  dispose();
  assert.equal(harness.subscribers.size, 0);
  assert.equal(harness.cleanupCalls.includes("beta"), true);
  assert.equal(harness.cleanupCalls.includes("engineer"), true);
  assert.equal(harness.cleanupCalls.includes("guild"), true);

  deferred4.resolve({
    engineers: [makeEngineer({ slug: "late", name: "Late", guilds: [] })],
    storageDir: "/tmp",
  });
  await flushMicrotasks();
  assert.equal(harness.registered.size, 0);
});

test("openDeliveredTabs opens reveal/background only for single started deliveries and ignores errors", async () => {
  let nextDeliveries = [];
  const harness = createSlashTestHarness({
    onRpc: async (contract) => {
      if (contract.name === listEngineersRpc.name) {
        return { engineers: [], storageDir: "/tmp" };
      }
      return { deliveries: nextDeliveries, warnings: [], summary: "ok" };
    },
  });

  const dispose = registerTeamSlashCommands(harness.client, harness.syncHub);
  await flushMicrotasks();

  try {
    const engineerCmd = harness.registered.get("engineer");
    assert.ok(engineerCmd);

    // 1 started, no message -> reveal
    nextDeliveries = [
      {
        targetType: "engineer",
        targetHandle: "@fe",
        engineerSlug: "fe",
        engineerName: "FE",
        agentId: "agent_new_1",
        action: "started",
      },
    ];
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe",
    });
    assert.deepEqual(harness.openedPanels.at(-1), {
      target: { panelId: "paseo/agent", params: { agentId: "agent_new_1" } },
      options: { intent: "reveal" },
    });

    // 1 started, with message -> background
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe hello",
    });
    assert.deepEqual(harness.openedPanels.at(-1), {
      target: { panelId: "paseo/agent", params: { agentId: "agent_new_1" } },
      options: { intent: "background" },
    });

    const openCountAfterStarted = harness.openedPanels.length;

    // 1 messaged -> do NOT open
    nextDeliveries = [
      {
        targetType: "engineer",
        targetHandle: "@fe",
        engineerSlug: "fe",
        engineerName: "FE",
        agentId: "agent_existing",
        action: "messaged",
      },
    ];
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe ping",
    });
    assert.equal(harness.openedPanels.length, openCountAfterStarted);

    // 0 deliveries -> do NOT open
    nextDeliveries = [];
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe ping",
    });
    assert.equal(harness.openedPanels.length, openCountAfterStarted);

    // 2 started deliveries -> do NOT open
    nextDeliveries = [
      {
        targetType: "engineer",
        targetHandle: "@fe",
        engineerSlug: "fe",
        engineerName: "FE",
        agentId: "a1",
        action: "started",
      },
      {
        targetType: "engineer",
        targetHandle: "@be",
        engineerSlug: "be",
        engineerName: "BE",
        agentId: "a2",
        action: "started",
      },
    ];
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe ping",
    });
    assert.equal(harness.openedPanels.length, openCountAfterStarted);

    // workspaceLayout.open throwing is swallowed
    harness.setThrowOnOpen(true);
    nextDeliveries = [
      {
        targetType: "engineer",
        targetHandle: "@fe",
        engineerSlug: "fe",
        engineerName: "FE",
        agentId: "a3",
        action: "started",
      },
    ];
    await engineerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe",
    });
  } finally {
    dispose();
  }
});

test("/dream and /learn parse arguments, enforce focused engineer guard, handle collisions, and clean up on dispose", async () => {
  const engineers = [
    makeEngineer({ slug: "dream", name: "Dream Bot", guilds: ["learn"] }),
    makeEngineer({ slug: "learn", name: "Learn Bot", guilds: ["Ops"] }),
    makeEngineer({ slug: "collide", name: "Collide Bot", guilds: [] }),
  ];

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));

  const innerHarness = createSlashTestHarness({
    onRpc: async (contract, input) => {
      if (contract.name === listEngineersRpc.name) {
        return { engineers, storageDir: "/tmp/engineers" };
      }
      if (contract.name === dreamStartRpc.name) {
        return { dream: { status: "queued", jobId: "d1", error: null } };
      }
      if (contract.name === learnRpc.name) {
        return { sent: true };
      }
      return { deliveries: [], warnings: [], summary: "ok" };
    },
  });

  const origAdd = innerHarness.client.addSlashCommand.bind(innerHarness.client);
  innerHarness.client.addSlashCommand = (contribution) => {
    if (contribution.name === "collide") {
      throw new Error("Command already registered");
    }
    return origAdd(contribution);
  };

  const dispose = registerTeamSlashCommands(innerHarness.client, innerHarness.syncHub);
  await flushMicrotasks();

  try {
    assert.ok(RESERVED_SLASH_COMMANDS.has("dream"));
    assert.ok(RESERVED_SLASH_COMMANDS.has("learn"));

    const dreamCmd = innerHarness.registered.get("dream");
    const learnCmd = innerHarness.registered.get("learn");
    assert.ok(dreamCmd);
    assert.ok(learnCmd);
    assert.equal(dreamCmd.context, "agent");
    assert.equal(learnCmd.context, "agent");

    // Colliding dynamic command warned and did not break other registrations
    assert.equal(innerHarness.registered.has("collide"), false);
    assert.ok(warnings.some((w) => w.includes("/collide") && w.includes("Command already registered")));

    const engineerAgent = {
      id: "agent_fe",
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "fe" } },
    };

    // Focused engineer guard rejects non-engineer / malformed metadata without calling RPC
    const beforeRpcCount = innerHarness.rpcCalls.length;
    for (const badMeta of [{}, { [ENGINEER_METADATA_KEY]: { bad: true } }]) {
      await assert.rejects(
        () =>
          dreamCmd.onSubmit({
            workspace: { id: "ws_1" },
            agent: { id: "agent_plain", metadata: badMeta },
            args: "",
          }),
        /Run \/dream from an active Engineer tab\./,
      );
      await assert.rejects(
        () =>
          learnCmd.onSubmit({
            workspace: { id: "ws_1" },
            agent: { id: "agent_plain", metadata: badMeta },
            args: "project test",
          }),
        /Run \/learn from an active Engineer tab\./,
      );
    }
    assert.equal(innerHarness.rpcCalls.length, beforeRpcCount);

    // /dream parsing
    await dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: engineerAgent, args: "   " });
    assert.deepEqual(innerHarness.rpcCalls.at(-1), {
      name: dreamStartRpc.name,
      input: { workspaceId: "ws_1", agentId: "agent_fe", scope: "project" },
    });
    await dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: engineerAgent, args: "project" });
    assert.equal(innerHarness.rpcCalls.at(-1).input.scope, "project");
    await dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: engineerAgent, args: "  GLOBAL  " });
    assert.equal(innerHarness.rpcCalls.at(-1).input.scope, "global");

    for (const badArgs of ["shared", "project extra", "bogus"]) {
      await assert.rejects(
        () => dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: engineerAgent, args: badArgs }),
        /Usage: \/dream \[project\|global\]/,
      );
    }

    // /learn parsing
    await learnCmd.onSubmit({ workspace: { id: "ws_1" }, agent: engineerAgent, args: "   " });
    assert.deepEqual(innerHarness.rpcCalls.at(-1), {
      name: learnRpc.name,
      input: { workspaceId: "ws_1", agentId: "agent_fe", scope: "project", instructions: "" },
    });
    await learnCmd.onSubmit({ workspace: { id: "ws_1" }, agent: engineerAgent, args: "project" });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "project",
      instructions: "",
    });
    await learnCmd.onSubmit({
      workspace: { id: "ws_1" },
      agent: engineerAgent,
      args: "global keep tests fast",
    });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "global",
      instructions: "keep tests fast",
    });
    await learnCmd.onSubmit({
      workspace: { id: "ws_1" },
      agent: engineerAgent,
      args: "SHARED line 1\nline 2",
    });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "shared",
      instructions: "line 1\nline 2",
    });
    await learnCmd.onSubmit({
      workspace: { id: "ws_1" },
      agent: engineerAgent,
      args: "always run bin/check",
    });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "project",
      instructions: "always run bin/check",
    });

    // dispose cleans up static /dream and /learn too
    dispose();
    assert.equal(innerHarness.cleanupCalls.includes("dream"), true);
    assert.equal(innerHarness.cleanupCalls.includes("learn"), true);
  } finally {
    console.warn = origWarn;
    dispose();
  }
});
