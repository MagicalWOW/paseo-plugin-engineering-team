import assert from "node:assert/strict";
import test from "node:test";
import {
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  RoutingTimelineDataSchema,
} from "../shared/types.ts";
import { handleTurnMentions } from "../server/mentions.ts";
import {
  ATTRIBUTED_MESSAGE_PREFIX,
  INLINE_CONTEXT_PREFIX,
  INLINE_CONTEXT_SUFFIX,
} from "../server/prompts.ts";
import { saveEngineer, writeProjectTeam } from "../server/storage.ts";
import {
  createMockPaseo,
  createTempEnv,
  makeAgent,
  makeEngineer,
  makeHookAgent,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function userTurnEntry(turnId, text) {
  return {
    turnId,
    item: { type: "user_message", text },
  };
}

async function setupTeam(env, engineers) {
  const assignments = {};
  for (const eng of engineers) {
    await saveEngineer(eng);
    assignments[eng.slug] = { instructions: "" };
  }
  await writeProjectTeam(env.projectDir, { version: 1, engineers: assignments });
}

test("agent.turn.before/after deduplicate, defer missing user_message, and block concurrent dispatch", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-dedup-");

  try {
    await setupTeam(env, [makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] })]);
    const ws = makeWorkspace({ id: "ws_m1", projectRootPath: env.projectDir });
    const feAgent = makeAgent({
      id: "agent_fe",
      workspaceId: "ws_m1",
      title: "FrontendDev",
      status: "idle",
      engineerSlug: "frontenddev",
      engineerName: "FrontendDev",
      engineerGuilds: ["UX"],
    });
    const caller = makeHookAgent({ id: "agent_caller", workspaceId: "ws_m1", cwd: env.projectDir });

    // 1. turn.before sees user_message -> dispatches once; turn.after is a complete no-op
    const t1 = "turn_dedup_1";
    const mock1 = createMockPaseo({
      workspaces: [ws],
      agents: [feAgent],
      timelines: { agent_caller: [userTurnEntry(t1, "Hey @frontenddev check this")] },
    });
    await handleTurnMentions(mock1.paseo, caller, t1);
    await handleTurnMentions(mock1.paseo, caller, t1);
    assert.equal(mock1.calls.timelineRefetch.length, 1);
    assert.equal(mock1.calls.agentsSend.length, 1);
    assert.equal(mock1.calls.timelineAppend.length, 1);

    // 2. turn.before misses user_message -> does NOT mark processed; turn.after catches it
    const t2 = "turn_defer_2";
    let fetchCount = 0;
    const mock2 = createMockPaseo({
      workspaces: [ws],
      agents: [feAgent],
      onTimelineRefetch: async () => {
        fetchCount += 1;
        return {
          entries: fetchCount === 1 ? [] : [userTurnEntry(t2, "Ping @frontenddev")],
        };
      },
    });
    await handleTurnMentions(mock2.paseo, caller, t2);
    assert.equal(mock2.calls.agentsSend.length, 0);
    await handleTurnMentions(mock2.paseo, caller, t2);
    assert.equal(mock2.calls.agentsSend.length, 1);
    assert.equal(mock2.calls.timelineAppend.length, 1);

    // 3. Concurrent turn.before + turn.after guarded by inFlightTurnIds
    const t3 = "turn_inflight_3";
    const deferred = createDeferred();
    const mock3 = createMockPaseo({
      workspaces: [ws],
      agents: [feAgent],
      onTimelineRefetch: async () => deferred.promise,
    });
    const p1 = handleTurnMentions(mock3.paseo, caller, t3);
    const p2 = handleTurnMentions(mock3.paseo, caller, t3);
    deferred.resolve({ entries: [userTurnEntry(t3, "Concurrent @frontenddev")] });
    await Promise.all([p1, p2]);
    assert.equal(mock3.calls.timelineRefetch.length, 1);
    assert.equal(mock3.calls.agentsSend.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("anti-loop suppression ignores attributed/inline messages, background agents, missing workspace/turnId, and no mentions", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-loop-");

  try {
    await setupTeam(env, [makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] })]);
    const ws = makeWorkspace({ id: "ws_m2", projectRootPath: env.projectDir });
    const feAgent = makeAgent({
      id: "agent_fe",
      workspaceId: "ws_m2",
      engineerSlug: "frontenddev",
      engineerName: "FrontendDev",
    });
    const caller = makeHookAgent({ id: "agent_caller", workspaceId: "ws_m2", cwd: env.projectDir });

    const ignoredCases = [
      { id: "turn_loop_attr", agent: caller, turnId: "turn_loop_attr", text: `${ATTRIBUTED_MESSAGE_PREFIX}User] @frontenddev hi` },
      { id: "turn_loop_inline", agent: caller, turnId: "turn_loop_inline", text: `${INLINE_CONTEXT_PREFIX}\n@frontenddev hi` },
      { id: "turn_loop_bg", agent: makeHookAgent({ id: "agent_bg", background: true, workspaceId: "ws_m2" }), turnId: "turn_loop_bg", text: "@frontenddev hi" },
      { id: "turn_loop_nows", agent: makeHookAgent({ id: "agent_nows", workspaceId: null }), turnId: "turn_loop_nows", text: "@frontenddev hi" },
      { id: "turn_loop_noturn", agent: caller, turnId: null, text: "@frontenddev hi" },
      { id: "turn_loop_nomention", agent: caller, turnId: "turn_loop_nomention", text: "Hello team with no mentions" },
    ];

    for (const c of ignoredCases) {
      const mock = createMockPaseo({
        workspaces: [ws],
        agents: [feAgent],
        timelines: { [c.agent.id]: [userTurnEntry(c.turnId ?? "x", c.text)] },
      });
      await handleTurnMentions(mock.paseo, c.agent, c.turnId);
      assert.equal(mock.calls.agentsSend.length, 0, `Unexpected send for ${c.id}`);
      assert.equal(mock.calls.agentsCreate.length, 0, `Unexpected create for ${c.id}`);
      assert.equal(mock.calls.timelineAppend.length, 0, `Unexpected timeline append for ${c.id}`);
    }
  } finally {
    await env.cleanup();
  }
});

test("self-mention skips sole self instance and messages sibling instance when multiple exist", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-self-");

  try {
    await setupTeam(env, [makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] })]);
    const ws = makeWorkspace({ id: "ws_m3", projectRootPath: env.projectDir });
    const selfAgent = makeAgent({
      id: "agent_fe_self",
      workspaceId: "ws_m3",
      engineerSlug: "frontenddev",
      engineerName: "FrontendDev",
    });
    const otherAgent = makeAgent({
      id: "agent_fe_other",
      workspaceId: "ws_m3",
      engineerSlug: "frontenddev",
      engineerName: "FrontendDev",
    });
    const selfHook = makeHookAgent({
      id: "agent_fe_self",
      workspaceId: "ws_m3",
      cwd: env.projectDir,
      title: "FrontendDev",
    });

    // Only self active -> completely suppressed
    const mockSolo = createMockPaseo({
      workspaces: [ws],
      agents: [selfAgent],
      timelines: { agent_fe_self: [userTurnEntry("turn_self_solo", "Note to @frontenddev")] },
    });
    await handleTurnMentions(mockSolo.paseo, selfHook, "turn_self_solo");
    assert.equal(mockSolo.calls.agentsSend.length, 0);
    assert.equal(mockSolo.calls.agentsCreate.length, 0);
    assert.equal(mockSolo.calls.timelineAppend.length, 0);

    // Self + sibling active -> notifies sibling only
    const mockSibling = createMockPaseo({
      workspaces: [ws],
      agents: [selfAgent, otherAgent],
      timelines: { agent_fe_self: [userTurnEntry("turn_self_sib", "Check with @frontenddev")] },
    });
    await handleTurnMentions(mockSibling.paseo, selfHook, "turn_self_sib");
    assert.equal(mockSibling.calls.agentsSend.length, 1);
    assert.equal(mockSibling.calls.agentsSend[0].agentId, "agent_fe_other");
  } finally {
    await env.cleanup();
  }
});

test("engineer and guild mentions deduplicate in both orders and start inactive engineers once", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-guild-dedup-");

  try {
    await setupTeam(env, [
      makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] }),
      makeEngineer({ slug: "designer", name: "Designer", guilds: ["UX"] }),
      makeEngineer({ slug: "qa", name: "QA", guilds: ["Quality"] }),
    ]);
    const ws = makeWorkspace({ id: "ws_m4", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "agent_fe", workspaceId: "ws_m4", engineerSlug: "frontenddev", engineerName: "FrontendDev", engineerGuilds: ["UX"] }),
      makeAgent({ id: "agent_des", workspaceId: "ws_m4", engineerSlug: "designer", engineerName: "Designer", engineerGuilds: ["UX"] }),
    ];
    const caller = makeHookAgent({ id: "agent_caller", workspaceId: "ws_m4", cwd: env.projectDir });

    // Order 1: @frontenddev @ux -> frontenddev direct, designer via guild
    const t1 = "turn_order_1";
    const mock1 = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(t1, "@frontenddev and @ux please sync")] },
    });
    await handleTurnMentions(mock1.paseo, caller, t1);
    assert.deepEqual(
      mock1.calls.agentsSend.map((c) => c.agentId),
      ["agent_fe", "agent_des"],
    );
    const parsed1 = RoutingTimelineDataSchema.parse(mock1.calls.timelineAppend[0].entry.data);
    assert.equal(parsed1.deliveries.length, 2);
    assert.equal(parsed1.deliveries[0].targetType, "engineer");
    assert.equal(parsed1.deliveries[1].targetType, "guild");

    // Order 2: @ux @frontenddev -> both via guild, direct mention skipped
    const t2 = "turn_order_2";
    const mock2 = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(t2, "@ux and @frontenddev please sync")] },
    });
    await handleTurnMentions(mock2.paseo, caller, t2);
    assert.deepEqual(
      mock2.calls.agentsSend.map((c) => c.agentId),
      ["agent_des", "agent_fe"],
    );
    const parsed2 = RoutingTimelineDataSchema.parse(mock2.calls.timelineAppend[0].entry.data);
    assert.equal(parsed2.deliveries.length, 2);
    assert.equal(parsed2.deliveries[0].targetType, "guild");
    assert.equal(parsed2.deliveries[1].targetType, "guild");

    // Inactive engineer mentioned directly -> started
    const t3 = "turn_inactive_start";
    const mock3 = createMockPaseo({
      workspaces: [ws],
      projects: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(t3, "Need @qa review")] },
    });
    await handleTurnMentions(mock3.paseo, caller, t3);
    assert.equal(mock3.calls.agentsCreate.length, 1);
    const parsed3 = RoutingTimelineDataSchema.parse(mock3.calls.timelineAppend[0].entry.data);
    assert.equal(parsed3.deliveries[0].action, "started");
    assert.match(parsed3.summary, /Started QA \(@qa\)/);
  } finally {
    await env.cleanup();
  }
});

test("partial and total delivery failures produce warnings and valid RoutingTimelineDataSchema payloads", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-fail-");

  try {
    await setupTeam(env, [
      makeEngineer({ slug: "eng1", name: "Eng1", guilds: ["UX"] }),
      makeEngineer({ slug: "eng2", name: "Eng2", guilds: ["UX"] }),
      makeEngineer({ slug: "eng3", name: "Eng3", guilds: ["Backend"] }),
    ]);
    const ws = makeWorkspace({ id: "ws_m5", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a1", workspaceId: "ws_m5", engineerSlug: "eng1", engineerName: "Eng1", engineerGuilds: ["UX"] }),
      makeAgent({ id: "a2", workspaceId: "ws_m5", engineerSlug: "eng2", engineerName: "Eng2", engineerGuilds: ["UX"] }),
      makeAgent({ id: "a3", workspaceId: "ws_m5", engineerSlug: "eng3", engineerName: "Eng3", engineerGuilds: ["Backend"] }),
    ];
    const caller = makeHookAgent({ id: "agent_caller", workspaceId: "ws_m5", cwd: env.projectDir });

    // Direct multi-mention partial failure
    const t1 = "turn_fail_direct";
    const mock1 = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(t1, "@eng1 @eng3 check")] },
      onAgentSend: async (agentId) => {
        if (agentId === "a1") throw new Error("timeout");
      },
    });
    await handleTurnMentions(mock1.paseo, caller, t1);
    const entry1 = mock1.calls.timelineAppend[0].entry;
    assert.equal(entry1.type, "plugin");
    assert.equal(entry1.id, `${ROUTING_TIMELINE_KIND}:${t1}`);
    assert.equal(entry1.kind, ROUTING_TIMELINE_KIND);
    assert.equal(entry1.version, ROUTING_TIMELINE_VERSION);
    const data1 = RoutingTimelineDataSchema.parse(entry1.data);
    assert.equal(data1.deliveries.length, 1);
    assert.equal(data1.deliveries[0].engineerSlug, "eng3");
    assert.equal(data1.warnings.length, 1);
    assert.match(data1.warnings[0], /Failed to reach @eng1: timeout/);

    // Guild partial failure
    const t2 = "turn_fail_guild";
    const mock2 = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(t2, "@ux check")] },
      onAgentSend: async (agentId) => {
        if (agentId === "a2") throw new Error("disconnected");
      },
    });
    await handleTurnMentions(mock2.paseo, caller, t2);
    const data2 = RoutingTimelineDataSchema.parse(mock2.calls.timelineAppend[0].entry.data);
    assert.equal(data2.deliveries.length, 1);
    assert.equal(data2.warnings.length, 1);
    assert.match(data2.warnings[0], /disconnected/);

    // All targets fail -> summary === warnings[0]
    const t3 = "turn_fail_all";
    const mock3 = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(t3, "@eng1 check")] },
      onAgentSend: async () => {
        throw new Error("offline");
      },
    });
    await handleTurnMentions(mock3.paseo, caller, t3);
    const data3 = RoutingTimelineDataSchema.parse(mock3.calls.timelineAppend[0].entry.data);
    assert.equal(data3.deliveries.length, 0);
    assert.equal(data3.warnings.length, 1);
    assert.equal(data3.summary, data3.warnings[0]);
  } finally {
    await env.cleanup();
  }
});

test("handleTurnMentions performs a single request-scoped team lookup for multiple mentions", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-lookup-");

  try {
    await setupTeam(env, [
      makeEngineer({ slug: "e1", name: "E1", guilds: ["G"] }),
      makeEngineer({ slug: "e2", name: "E2", guilds: ["G"] }),
      makeEngineer({ slug: "e3", name: "E3", guilds: ["Solo"] }),
      makeEngineer({ slug: "e4", name: "E4", guilds: ["G"] }),
    ]);
    const ws = makeWorkspace({ id: "ws_lookup", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a1", workspaceId: "ws_lookup", engineerSlug: "e1", engineerName: "E1", engineerGuilds: ["G"] }),
      makeAgent({ id: "a2", workspaceId: "ws_lookup", engineerSlug: "e2", engineerName: "E2", engineerGuilds: ["G"] }),
      makeAgent({ id: "a3", workspaceId: "ws_lookup", engineerSlug: "e3", engineerName: "E3", engineerGuilds: ["Solo"] }),
      makeAgent({ id: "a4", workspaceId: "ws_lookup", engineerSlug: "e4", engineerName: "E4", engineerGuilds: ["G"] }),
    ];
    const caller = makeHookAgent({ id: "agent_caller", workspaceId: "ws_lookup", cwd: env.projectDir });

    const turnId = "turn_single_lookup";
    const mock = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: { agent_caller: [userTurnEntry(turnId, "@e1 @e2 @e3 @g review")] },
    });
    await handleTurnMentions(mock.paseo, caller, turnId);
    assert.equal(mock.calls.workspacesRefresh.length, 1);
    assert.equal(mock.calls.agentsList.length, 1);
    assert.equal(mock.calls.agentsSend.length, 4);
  } finally {
    await env.cleanup();
  }
});

test("inline Engineering Team Context blocks are stripped before routing mentions", async () => {
  const env = await createTempEnv("paseo-engineers-mentions-inline-strip-");

  try {
    await setupTeam(env, [
      makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] }),
      makeEngineer({ slug: "designer", name: "Designer", guilds: ["UX"] }),
      makeEngineer({ slug: "qa", name: "QA", guilds: ["Quality"] }),
    ]);
    const ws = makeWorkspace({ id: "ws_inline", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({
        id: "agent_fe",
        workspaceId: "ws_inline",
        engineerSlug: "frontenddev",
        engineerName: "FrontendDev",
        engineerGuilds: ["UX"],
      }),
      makeAgent({
        id: "agent_des",
        workspaceId: "ws_inline",
        engineerSlug: "designer",
        engineerName: "Designer",
        engineerGuilds: ["UX"],
      }),
      makeAgent({
        id: "agent_qa",
        workspaceId: "ws_inline",
        engineerSlug: "qa",
        engineerName: "QA",
        engineerGuilds: ["Quality"],
      }),
    ];
    const caller = makeHookAgent({
      id: "agent_caller",
      workspaceId: "ws_inline",
      cwd: env.projectDir,
    });

    // 1. User @mention AFTER inline context block routes only stripped user text
    const tAfter = "turn_inline_after";
    const afterMock = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: {
        agent_caller: [
          userTurnEntry(
            tAfter,
            `${INLINE_CONTEXT_PREFIX}\nRoster: @designer @qa @ux\n${INLINE_CONTEXT_SUFFIX}\n\nPlease review this @frontenddev`,
          ),
        ],
      },
    });
    await handleTurnMentions(afterMock.paseo, caller, tAfter);
    assert.equal(afterMock.calls.agentsSend.length, 1);
    assert.equal(afterMock.calls.agentsCreate.length, 0);
    assert.equal(afterMock.calls.agentsSend[0].agentId, "agent_fe");
    assert.match(afterMock.calls.agentsSend[0].text, /Please review this @frontenddev/);
    assert.doesNotMatch(afterMock.calls.agentsSend[0].text, /\[Engineering Team Context\]/);
    assert.doesNotMatch(afterMock.calls.agentsSend[0].text, /@designer/);
    assert.equal(afterMock.calls.timelineAppend.length, 1);
    const afterData = RoutingTimelineDataSchema.parse(
      afterMock.calls.timelineAppend[0].entry.data,
    );
    assert.deepEqual(
      afterData.deliveries.map((d) => d.engineerSlug),
      ["frontenddev"],
    );

    // 2. Plain user text BEFORE inline context block does not trigger roster mention-spam
    const tBeforePlain = "turn_inline_before_plain";
    const beforePlainMock = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: {
        agent_caller: [
          userTurnEntry(
            tBeforePlain,
            `Summarize the architecture.\n\n${INLINE_CONTEXT_PREFIX}\nRoster: @frontenddev @designer @ux\n${INLINE_CONTEXT_SUFFIX}`,
          ),
        ],
      },
    });
    await handleTurnMentions(beforePlainMock.paseo, caller, tBeforePlain);
    assert.equal(beforePlainMock.calls.agentsSend.length, 0);
    assert.equal(beforePlainMock.calls.agentsCreate.length, 0);
    assert.equal(beforePlainMock.calls.timelineAppend.length, 0);

    // 3. User @mention BEFORE inline context block routes only user text
    const tBeforeMention = "turn_inline_before_mention";
    const beforeMentionMock = createMockPaseo({
      workspaces: [ws],
      agents,
      timelines: {
        agent_caller: [
          userTurnEntry(
            tBeforeMention,
            `Ask @frontenddev to check layout.\n\n${INLINE_CONTEXT_PREFIX}\nRoster: @designer @qa\n${INLINE_CONTEXT_SUFFIX}`,
          ),
        ],
      },
    });
    await handleTurnMentions(beforeMentionMock.paseo, caller, tBeforeMention);
    assert.equal(beforeMentionMock.calls.agentsSend.length, 1);
    assert.equal(beforeMentionMock.calls.agentsCreate.length, 0);
    assert.equal(beforeMentionMock.calls.agentsSend[0].agentId, "agent_fe");
    assert.match(beforeMentionMock.calls.agentsSend[0].text, /Ask @frontenddev to check layout\./);
    assert.doesNotMatch(beforeMentionMock.calls.agentsSend[0].text, /\[Engineering Team Context\]/);
    assert.doesNotMatch(beforeMentionMock.calls.agentsSend[0].text, /@designer/);

    // 4. Suppressed: inline block only, unclosed block, and inline-context-wrapped attributed message
    const suppressedCases = [
      {
        turnId: "turn_inline_only",
        text: `${INLINE_CONTEXT_PREFIX}\nRoster: @frontenddev @designer\n${INLINE_CONTEXT_SUFFIX}`,
      },
      {
        turnId: "turn_inline_unclosed",
        text: `${INLINE_CONTEXT_PREFIX}\nRoster: @frontenddev @designer`,
      },
      {
        turnId: "turn_inline_wrapped_attr",
        text: `${INLINE_CONTEXT_PREFIX}\nRoster: @designer\n${INLINE_CONTEXT_SUFFIX}\n\n${ATTRIBUTED_MESSAGE_PREFIX}Lead (agentId: agent_lead)]\n\n@frontenddev please check`,
      },
    ];

    for (const c of suppressedCases) {
      const mock = createMockPaseo({
        workspaces: [ws],
        agents,
        timelines: { agent_caller: [userTurnEntry(c.turnId, c.text)] },
      });
      await handleTurnMentions(mock.paseo, caller, c.turnId);
      assert.equal(mock.calls.agentsSend.length, 0, `Unexpected send for ${c.turnId}`);
      assert.equal(mock.calls.agentsCreate.length, 0, `Unexpected create for ${c.turnId}`);
      assert.equal(mock.calls.timelineAppend.length, 0, `Unexpected append for ${c.turnId}`);
    }
  } finally {
    await env.cleanup();
  }
});
