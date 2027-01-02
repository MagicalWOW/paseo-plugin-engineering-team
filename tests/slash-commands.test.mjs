import assert from "node:assert/strict";
import test from "node:test";
import { PluginTranslationRuntime } from "../node_modules/@getpaseo/plugin/dist/client/translations.js";
import {
  dispatchTargetRpc,
  dreamStartRpc,
  learnRpc,
  listWorkersRpc,
  messageTeamRpc,
} from "../shared/rpc.ts";
import {
  RESERVED_SLASH_COMMANDS,
  WORKER_METADATA_KEY,
} from "../shared/types.ts";
import { registerFactorySlashCommands } from "../client/slash-commands.ts";
import { createDeferred, makeWorker } from "./helpers/mock-paseo.mjs";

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
      if (contract.name === listWorkersRpc.name) {
        return { workers: [], storageDir: "/tmp/workers" };
      }
      if (contract.name === dispatchTargetRpc.name) {
        return { deliveries: [], warnings: [], summary: "ok" };
      }
      if (contract.name === messageTeamRpc.name) {
        return { team: input.team, deliveries: [], warnings: [] };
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

test("/worker and /team parse target, @ prefix, multiline messages, and empty args", async () => {
  const harness = createSlashTestHarness();
  const dispose = registerFactorySlashCommands(harness.client, harness.syncHub);
  await flushMicrotasks();

  try {
    const workerCmd = harness.registered.get("worker");
    const teamCmd = harness.registered.get("team");
    assert.ok(workerCmd);
    assert.ok(teamCmd);

    // Empty /worker opens factory panel without calling dispatchTargetRpc
    await workerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "   ",
    });
    assert.deepEqual(harness.openedPanels[0], {
      target: { panelId: "factory" },
      options: undefined,
    });
    assert.equal(
      harness.rpcCalls.filter((c) => c.name === dispatchTargetRpc.name).length,
      0,
    );

    // /worker target only strips leading @ and omits message
    await workerCmd.onSubmit({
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

    // /worker with multiline message + focused agent tab
    harness.setFocusedTab({
      id: "tab_a",
      panelId: "paseo/agent",
      params: { agentId: "agent_focus" },
    });
    await workerCmd.onSubmit({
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
    await teamCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "@qa Check this\nnow",
    });
    assert.deepEqual(harness.rpcCalls.at(-1), {
      name: messageTeamRpc.name,
      input: {
        workspaceId: "ws_1",
        team: "qa",
        message: "Check this\nnow",
        source: "slash",
      },
    });

    // /team rejects missing team or missing message
    await assert.rejects(
      () =>
        teamCmd.onSubmit({
          workspace: { id: "ws_1" },
          workspaceLayout: harness.workspaceLayout,
          args: "   ",
        }),
      /Usage: \/team <team> <message>/,
    );
    await assert.rejects(
      () =>
        teamCmd.onSubmit({
          workspace: { id: "ws_1" },
          workspaceLayout: harness.workspaceLayout,
          args: "@qa   ",
        }),
      /Usage: \/team <team> <message>/,
    );
  } finally {
    dispose();
  }
});

test("dynamic slash commands normalize names, skip invalid/reserved names, deduplicate, and truncate descriptions", async () => {
  const longGoal = "Build ultra-fast accessible interfaces with consistent design tokens across all platforms";
  const workers = [
    makeWorker({ slug: "fe_dev", name: "FE Dev", teams: ["QA", "2nd-tier", "plan"] }),
    makeWorker({ slug: "fe-dev", name: "FE Dash", teams: [] }),
    makeWorker({ slug: "123dev", name: "Digit Dev", teams: [] }),
    makeWorker({ slug: "qa", name: "QA Lead", teams: ["QA"] }),
    makeWorker({ slug: "help", name: "Help Bot", teams: [] }),
    makeWorker({ slug: "review", name: "Review Bot", teams: [] }),
    makeWorker({ slug: "worker", name: "Worker Bot", teams: [] }),
    makeWorker({ slug: "factory", name: "Factory Bot", teams: ["workforce"] }),
    makeWorker({ slug: "docs", name: "Docs", goal: longGoal, teams: ["Frontend"] }),
    makeWorker({
      slug: "long-name",
      name: "Principal Distributed Systems Reliability Architect",
      goal: "Own incident response and SLOs across clusters",
      teams: [],
    }),
    makeWorker({ slug: "quiet", name: "Quiet Bot", goal: "", teams: [] }),
    makeWorker({ slug: "exact-72", name: "Exact", goal: "x".repeat(64), teams: [] }),
    makeWorker({ slug: "over-73", name: "Exact", goal: "x".repeat(65), teams: [] }),
  ];

  const harness = createSlashTestHarness({
    onRpc: async (contract) => {
      if (contract.name === listWorkersRpc.name) {
        return { workers, storageDir: "/tmp/workers" };
      }
      return { deliveries: [], warnings: [], summary: "ok" };
    },
  });

  const dispose = registerFactorySlashCommands(harness.client, harness.syncHub);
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

    // Digit-leading worker & team skipped
    assert.equal(harness.registered.has("123dev"), false);
    assert.equal(harness.registered.has("2nd-tier"), false);

    // Reserved names are never dynamically overwritten
    for (const reserved of ["help", "plan", "review", "clear", "status", "factory", "workforce", "workers", "teams"]) {
      assert.ok(RESERVED_SLASH_COMMANDS.has(reserved));
      assert.equal(harness.registered.has(reserved), false);
    }
    assert.ok(RESERVED_SLASH_COMMANDS.has("worker"));
    assert.ok(RESERVED_SLASH_COMMANDS.has("team"));

    // Worker wins over team with identical slug ("qa")
    const qaCmd = harness.registered.get("qa");
    assert.ok(qaCmd);
    assert.equal(harness.resolveText(qaCmd.argumentHint, "en"), "[message]");
    assert.equal(harness.resolveText(qaCmd.argumentHint, "zh-CN"), "[消息]");

    // Team command requires a message and dispatches with teamSlug
    const frontendTeamCmd = harness.registered.get("frontend");
    assert.ok(frontendTeamCmd);
    assert.equal(harness.resolveText(frontendTeamCmd.argumentHint, "en"), "<message>");
    assert.equal(harness.resolveText(frontendTeamCmd.argumentHint, "zh-CN"), "<消息>");
    assert.equal(
      harness.resolveText(frontendTeamCmd.description, "zh-CN"),
      "向小组 Frontend 中活跃的专员发送消息",
    );
    await assert.rejects(
      () =>
        frontendTeamCmd.onSubmit({
          workspace: { id: "ws_1" },
          workspaceLayout: harness.workspaceLayout,
          args: "  ",
        }),
      /Usage: \/frontend <message>/,
    );
    await frontendTeamCmd.onSubmit({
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
      if (contract.name === listWorkersRpc.name) {
        listCalls += 1;
        if (listCalls === 1) return deferred1.promise;
        if (listCalls === 2) return deferred2.promise;
        if (listCalls === 3) return deferred3.promise;
        if (listCalls === 4) return deferred4.promise;
        return { workers: [makeWorker({ slug: "gamma", name: "Gamma", teams: [] })], storageDir: "/tmp" };
      }
      return { deliveries: [], warnings: [], summary: "ok" };
    },
  });

  const dispose = registerFactorySlashCommands(harness.client, harness.syncHub);

  // Trigger second sync before first resolves; project/agent_lifecycle must NOT trigger sync
  harness.syncHub.emit({ reason: "project", timestamp: 1 });
  harness.syncHub.emit({ reason: "agent_lifecycle", timestamp: 2 });
  assert.equal(listCalls, 1);

  harness.syncHub.emit({ reason: "workers", timestamp: 3 });
  assert.equal(listCalls, 2);

  // Fast RPC #2 finishes first -> registers /beta
  deferred2.resolve({
    workers: [makeWorker({ slug: "beta", name: "Beta", teams: [] })],
    storageDir: "/tmp",
  });
  await flushMicrotasks();
  assert.equal(harness.registered.has("beta"), true);

  // Slow stale RPC #1 finishes after -> ignored; /beta stays active without cleanup
  deferred1.resolve({
    workers: [makeWorker({ slug: "alpha", name: "Alpha", teams: [] })],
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
  harness.syncHub.emit({ reason: "workers", timestamp: 5 });
  assert.equal(listCalls, 4);
  dispose();
  assert.equal(harness.subscribers.size, 0);
  assert.equal(harness.cleanupCalls.includes("beta"), true);
  assert.equal(harness.cleanupCalls.includes("worker"), true);
  assert.equal(harness.cleanupCalls.includes("team"), true);

  deferred4.resolve({
    workers: [makeWorker({ slug: "late", name: "Late", teams: [] })],
    storageDir: "/tmp",
  });
  await flushMicrotasks();
  assert.equal(harness.registered.size, 0);
});

test("openDeliveredTabs opens reveal/background only for single started deliveries and ignores errors", async () => {
  let nextDeliveries = [];
  const harness = createSlashTestHarness({
    onRpc: async (contract) => {
      if (contract.name === listWorkersRpc.name) {
        return { workers: [], storageDir: "/tmp" };
      }
      return { deliveries: nextDeliveries, warnings: [], summary: "ok" };
    },
  });

  const dispose = registerFactorySlashCommands(harness.client, harness.syncHub);
  await flushMicrotasks();

  try {
    const workerCmd = harness.registered.get("worker");
    assert.ok(workerCmd);

    // 1 started, no message -> reveal
    nextDeliveries = [
      {
        targetType: "worker",
        targetHandle: "@fe",
        workerSlug: "fe",
        workerName: "FE",
        agentId: "agent_new_1",
        action: "started",
      },
    ];
    await workerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe",
    });
    assert.deepEqual(harness.openedPanels.at(-1), {
      target: { panelId: "paseo/agent", params: { agentId: "agent_new_1" } },
      options: { intent: "reveal" },
    });

    // 1 started, with message -> background
    await workerCmd.onSubmit({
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
        targetType: "worker",
        targetHandle: "@fe",
        workerSlug: "fe",
        workerName: "FE",
        agentId: "agent_existing",
        action: "messaged",
      },
    ];
    await workerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe ping",
    });
    assert.equal(harness.openedPanels.length, openCountAfterStarted);

    // 0 deliveries -> do NOT open
    nextDeliveries = [];
    await workerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe ping",
    });
    assert.equal(harness.openedPanels.length, openCountAfterStarted);

    // 2 started deliveries -> do NOT open
    nextDeliveries = [
      {
        targetType: "worker",
        targetHandle: "@fe",
        workerSlug: "fe",
        workerName: "FE",
        agentId: "a1",
        action: "started",
      },
      {
        targetType: "worker",
        targetHandle: "@be",
        workerSlug: "be",
        workerName: "BE",
        agentId: "a2",
        action: "started",
      },
    ];
    await workerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe ping",
    });
    assert.equal(harness.openedPanels.length, openCountAfterStarted);

    // workspaceLayout.open throwing is swallowed
    harness.setThrowOnOpen(true);
    nextDeliveries = [
      {
        targetType: "worker",
        targetHandle: "@fe",
        workerSlug: "fe",
        workerName: "FE",
        agentId: "a3",
        action: "started",
      },
    ];
    await workerCmd.onSubmit({
      workspace: { id: "ws_1" },
      workspaceLayout: harness.workspaceLayout,
      args: "fe",
    });
  } finally {
    dispose();
  }
});

test("/dream and /learn parse arguments, enforce focused worker guard, handle collisions, and clean up on dispose", async () => {
  const workers = [
    makeWorker({ slug: "dream", name: "Dream Bot", teams: ["learn"] }),
    makeWorker({ slug: "learn", name: "Learn Bot", teams: ["Ops"] }),
    makeWorker({ slug: "collide", name: "Collide Bot", teams: [] }),
  ];

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));

  const innerHarness = createSlashTestHarness({
    onRpc: async (contract) => {
      if (contract.name === listWorkersRpc.name) {
        return { workers, storageDir: "/tmp/workers" };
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

  const dispose = registerFactorySlashCommands(innerHarness.client, innerHarness.syncHub);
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

    const workerAgent = {
      id: "agent_fe",
      metadata: { [WORKER_METADATA_KEY]: { workerSlug: "fe" } },
    };

    // Focused worker guard rejects non-worker / malformed metadata without calling RPC
    const beforeRpcCount = innerHarness.rpcCalls.length;
    for (const badMeta of [{}, { [WORKER_METADATA_KEY]: { bad: true } }]) {
      await assert.rejects(
        () =>
          dreamCmd.onSubmit({
            workspace: { id: "ws_1" },
            agent: { id: "agent_plain", metadata: badMeta },
            args: "",
          }),
        /Run \/dream from an active Worker tab\./,
      );
      await assert.rejects(
        () =>
          learnCmd.onSubmit({
            workspace: { id: "ws_1" },
            agent: { id: "agent_plain", metadata: badMeta },
            args: "project test",
          }),
        /Run \/learn from an active Worker tab\./,
      );
    }
    assert.equal(innerHarness.rpcCalls.length, beforeRpcCount);

    // /dream parsing
    await dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: workerAgent, args: "   " });
    assert.deepEqual(innerHarness.rpcCalls.at(-1), {
      name: dreamStartRpc.name,
      input: { workspaceId: "ws_1", agentId: "agent_fe", scope: "project" },
    });
    await dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: workerAgent, args: "project" });
    assert.equal(innerHarness.rpcCalls.at(-1).input.scope, "project");
    await dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: workerAgent, args: "  GLOBAL  " });
    assert.equal(innerHarness.rpcCalls.at(-1).input.scope, "global");

    for (const badArgs of ["shared", "project extra", "bogus"]) {
      await assert.rejects(
        () => dreamCmd.onSubmit({ workspace: { id: "ws_1" }, agent: workerAgent, args: badArgs }),
        /Usage: \/dream \[project\|global\]/,
      );
    }

    // /learn parsing
    await learnCmd.onSubmit({ workspace: { id: "ws_1" }, agent: workerAgent, args: "   " });
    assert.deepEqual(innerHarness.rpcCalls.at(-1), {
      name: learnRpc.name,
      input: { workspaceId: "ws_1", agentId: "agent_fe", scope: "project", instructions: "" },
    });
    await learnCmd.onSubmit({ workspace: { id: "ws_1" }, agent: workerAgent, args: "project" });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "project",
      instructions: "",
    });
    await learnCmd.onSubmit({
      workspace: { id: "ws_1" },
      agent: workerAgent,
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
      agent: workerAgent,
      args: "always run bin/check",
    });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "project",
      instructions: "always run bin/check",
    });
    await learnCmd.onSubmit({
      workspace: { id: "ws_1" },
      agent: workerAgent,
      args: "shared helper note",
    });
    assert.deepEqual(innerHarness.rpcCalls.at(-1).input, {
      workspaceId: "ws_1",
      agentId: "agent_fe",
      scope: "project",
      instructions: "shared helper note",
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
