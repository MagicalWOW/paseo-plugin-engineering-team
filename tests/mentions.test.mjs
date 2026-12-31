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
  buildTeamRosterPrompt,
  stripInlineContextBlocks,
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

const userTurnEntry = (turnId, text) => ({ turnId, item: { type: "user_message", text } });

const agentFor = (eng, id, extra = {}) => ({
  id,
  engineerSlug: eng.slug,
  engineerName: eng.name,
  engineerGuilds: eng.guilds,
  ...extra,
});

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function assertNoDispatch(mock, label = "") {
  const suffix = label ? ` for ${label}` : "";
  assert.equal(mock.calls.agentsSend.length, 0, `Unexpected send${suffix}`);
  assert.equal(mock.calls.agentsCreate.length, 0, `Unexpected create${suffix}`);
  assert.equal(mock.calls.timelineAppend.length, 0, `Unexpected append${suffix}`);
}

function assertRouted(mock, { agentIds, slugs, match, notMatch, label = "" }) {
  assert.deepEqual(
    mock.calls.agentsSend.map((s) => s.agentId).sort(),
    [...agentIds].sort(),
    label,
  );
  assert.equal(mock.calls.agentsCreate.length, 0, label);
  for (const send of mock.calls.agentsSend) {
    assert.match(send.text, match, label);
    if (notMatch) assert.doesNotMatch(send.text, notMatch, label);
  }
  assert.equal(mock.calls.timelineAppend.length, 1, label);
  if (slugs) {
    const data = RoutingTimelineDataSchema.parse(mock.calls.timelineAppend[0].entry.data);
    assert.deepEqual(
      data.deliveries.map((d) => d.engineerSlug).sort(),
      [...slugs].sort(),
      label,
    );
  }
}

async function withFixture(
  { wsId = "ws_m", engineers, agents = [], caller: callerOverrides = {} },
  fn,
) {
  const env = await createTempEnv("paseo-engineers-mentions-");
  try {
    const assignments = {};
    for (const eng of engineers) {
      await saveEngineer(eng);
      assignments[eng.slug] = { instructions: "" };
    }
    await writeProjectTeam(env.projectDir, { version: 1, engineers: assignments });

    const ws = makeWorkspace({ id: wsId, projectRootPath: env.projectDir });
    const builtAgents = agents.map((a) => makeAgent({ workspaceId: wsId, ...a }));
    const caller = makeHookAgent({ workspaceId: wsId, cwd: env.projectDir, ...callerOverrides });

    const createTurnMock = (turnId, text, { agent = caller, customAgents, ...mockOpts } = {}) =>
      createMockPaseo({
        workspaces: [ws],
        projects: [ws],
        agents: customAgents ?? builtAgents,
        timelines: { [agent.id]: [userTurnEntry(turnId ?? "x", text)] },
        ...mockOpts,
      });

    const runTurn = async (turnId, text, opts = {}) => {
      const mock = createTurnMock(turnId, text, opts);
      await handleTurnMentions(mock.paseo, opts.agent ?? caller, turnId);
      return mock;
    };

    await fn({ caller, createTurnMock, runTurn });
  } finally {
    await env.cleanup();
  }
}

const FE = makeEngineer({ slug: "frontenddev", name: "FrontendDev", guilds: ["UX"] });
const DES = makeEngineer({ slug: "designer", name: "Designer", guilds: ["UX"] });
const QA = makeEngineer({ slug: "qa", name: "QA", guilds: ["Quality"] });
const FE_AGENT = agentFor(FE, "agent_fe");
const DES_AGENT = agentFor(DES, "agent_des");
const QA_AGENT = agentFor(QA, "agent_qa");

test("agent.turn.before/after deduplicate, defer missing user_message, and block concurrent dispatch", async () => {
  await withFixture(
    { wsId: "ws_m1", engineers: [FE], agents: [{ ...FE_AGENT, title: "FrontendDev", status: "idle" }] },
    async ({ caller, createTurnMock }) => {
      // 1. turn.before dispatches once; turn.after is a complete no-op
      const mock1 = createTurnMock("turn_dedup_1", "Hey @frontenddev check this");
      await handleTurnMentions(mock1.paseo, caller, "turn_dedup_1");
      await handleTurnMentions(mock1.paseo, caller, "turn_dedup_1");
      assert.equal(mock1.calls.timelineRefetch.length, 1);
      assert.equal(mock1.calls.agentsSend.length, 1);
      assert.equal(mock1.calls.timelineAppend.length, 1);

      // 2. turn.before misses user_message -> does NOT mark processed; turn.after catches it
      let fetchCount = 0;
      const mock2 = createTurnMock("turn_defer_2", "", {
        onTimelineRefetch: async () => ({
          entries: ++fetchCount === 1 ? [] : [userTurnEntry("turn_defer_2", "Ping @frontenddev")],
        }),
      });
      await handleTurnMentions(mock2.paseo, caller, "turn_defer_2");
      assert.equal(mock2.calls.agentsSend.length, 0);
      await handleTurnMentions(mock2.paseo, caller, "turn_defer_2");
      assert.equal(mock2.calls.agentsSend.length, 1);
      assert.equal(mock2.calls.timelineAppend.length, 1);

      // 3. Concurrent turn.before + turn.after guarded by inFlightTurnIds
      const deferred = createDeferred();
      const mock3 = createTurnMock("turn_inflight_3", "", {
        onTimelineRefetch: async () => deferred.promise,
      });
      const pending = Promise.all([
        handleTurnMentions(mock3.paseo, caller, "turn_inflight_3"),
        handleTurnMentions(mock3.paseo, caller, "turn_inflight_3"),
      ]);
      deferred.resolve({ entries: [userTurnEntry("turn_inflight_3", "Concurrent @frontenddev")] });
      await pending;
      assert.equal(mock3.calls.timelineRefetch.length, 1);
      assert.equal(mock3.calls.agentsSend.length, 1);
    },
  );
});

test("anti-loop suppression ignores attributed/inline messages, background agents, missing workspace/turnId, and no mentions", async () => {
  await withFixture({ wsId: "ws_m2", engineers: [FE], agents: [FE_AGENT] }, async ({ caller, runTurn }) => {
    const ignored = [
      ["turn_loop_attr", `${ATTRIBUTED_MESSAGE_PREFIX}User] @frontenddev hi`, caller],
      ["turn_loop_inline", `${INLINE_CONTEXT_PREFIX}\n@frontenddev hi`, caller],
      ["turn_loop_bg", "@frontenddev hi", makeHookAgent({ id: "agent_bg", background: true, workspaceId: "ws_m2" })],
      ["turn_loop_nows", "@frontenddev hi", makeHookAgent({ id: "agent_nows", workspaceId: null })],
      [null, "@frontenddev hi", caller],
      ["turn_loop_nomention", "Hello team with no mentions", caller],
    ];

    for (const [turnId, text, agent] of ignored) {
      assertNoDispatch(await runTurn(turnId, text, { agent }), turnId ?? "turn_loop_noturn");
    }
  });
});

test("self-mention skips sole self instance and messages sibling instance when multiple exist", async () => {
  await withFixture(
    { wsId: "ws_m3", engineers: [FE], caller: { id: "agent_fe_self", title: "FrontendDev" } },
    async ({ runTurn }) => {
      const selfAgent = makeAgent({ ...FE_AGENT, id: "agent_fe_self", workspaceId: "ws_m3" });
      const otherAgent = makeAgent({ ...FE_AGENT, id: "agent_fe_other", workspaceId: "ws_m3" });

      assertNoDispatch(
        await runTurn("turn_self_solo", "Note to @frontenddev", { customAgents: [selfAgent] }),
        "turn_self_solo",
      );

      const mockSibling = await runTurn("turn_self_sib", "Check with @frontenddev", {
        customAgents: [selfAgent, otherAgent],
      });
      assert.deepEqual(
        mockSibling.calls.agentsSend.map((c) => c.agentId),
        ["agent_fe_other"],
      );
    },
  );
});

test("engineer and guild mentions deduplicate in both orders and start inactive engineers once", async () => {
  await withFixture(
    { wsId: "ws_m4", engineers: [FE, DES, QA], agents: [FE_AGENT, DES_AGENT] },
    async ({ runTurn }) => {
      // Order 1: @frontenddev @ux -> frontenddev direct, designer via guild
      const mock1 = await runTurn("turn_order_1", "@frontenddev and @ux please sync");
      assert.deepEqual(mock1.calls.agentsSend.map((c) => c.agentId), ["agent_fe", "agent_des"]);
      const parsed1 = RoutingTimelineDataSchema.parse(mock1.calls.timelineAppend[0].entry.data);
      assert.deepEqual(parsed1.deliveries.map((d) => d.targetType), ["engineer", "guild"]);

      // Order 2: @ux @frontenddev -> both via guild, direct mention skipped
      const mock2 = await runTurn("turn_order_2", "@ux and @frontenddev please sync");
      assert.deepEqual(mock2.calls.agentsSend.map((c) => c.agentId), ["agent_des", "agent_fe"]);
      const parsed2 = RoutingTimelineDataSchema.parse(mock2.calls.timelineAppend[0].entry.data);
      assert.deepEqual(parsed2.deliveries.map((d) => d.targetType), ["guild", "guild"]);

      // Inactive engineer mentioned directly -> started
      const mock3 = await runTurn("turn_inactive_start", "Need @qa review");
      assert.equal(mock3.calls.agentsCreate.length, 1);
      const parsed3 = RoutingTimelineDataSchema.parse(mock3.calls.timelineAppend[0].entry.data);
      assert.equal(parsed3.deliveries[0].action, "started");
      assert.match(parsed3.summary, /Started QA \(@qa\)/);
    },
  );
});

test("partial and total delivery failures produce warnings and valid RoutingTimelineDataSchema payloads", async () => {
  const engineers = [
    makeEngineer({ slug: "eng1", name: "Eng1", guilds: ["UX"] }),
    makeEngineer({ slug: "eng2", name: "Eng2", guilds: ["UX"] }),
    makeEngineer({ slug: "eng3", name: "Eng3", guilds: ["Backend"] }),
  ];
  await withFixture(
    { wsId: "ws_m5", engineers, agents: engineers.map((e, i) => agentFor(e, `a${i + 1}`)) },
    async ({ runTurn }) => {
      // Direct multi-mention partial failure
      const mock1 = await runTurn("turn_fail_direct", "@eng1 @eng3 check", {
        onAgentSend: async (id) => {
          if (id === "a1") throw new Error("timeout");
        },
      });
      const entry1 = mock1.calls.timelineAppend[0].entry;
      assert.equal(entry1.type, "plugin");
      assert.equal(entry1.id, `${ROUTING_TIMELINE_KIND}:turn_fail_direct`);
      assert.equal(entry1.kind, ROUTING_TIMELINE_KIND);
      assert.equal(entry1.version, ROUTING_TIMELINE_VERSION);
      const data1 = RoutingTimelineDataSchema.parse(entry1.data);
      assert.deepEqual(data1.deliveries.map((d) => d.engineerSlug), ["eng3"]);
      assert.match(data1.warnings[0], /Failed to reach @eng1: timeout/);

      // Guild partial failure
      const mock2 = await runTurn("turn_fail_guild", "@ux check", {
        onAgentSend: async (id) => {
          if (id === "a2") throw new Error("disconnected");
        },
      });
      const data2 = RoutingTimelineDataSchema.parse(mock2.calls.timelineAppend[0].entry.data);
      assert.equal(data2.deliveries.length, 1);
      assert.match(data2.warnings[0], /disconnected/);

      // All targets fail -> summary === warnings[0]
      const mock3 = await runTurn("turn_fail_all", "@eng1 check", {
        onAgentSend: async () => {
          throw new Error("offline");
        },
      });
      const data3 = RoutingTimelineDataSchema.parse(mock3.calls.timelineAppend[0].entry.data);
      assert.equal(data3.deliveries.length, 0);
      assert.equal(data3.summary, data3.warnings[0]);
    },
  );
});

test("handleTurnMentions performs a single request-scoped team lookup for multiple mentions", async () => {
  const engineers = [
    makeEngineer({ slug: "e1", name: "E1", guilds: ["G"] }),
    makeEngineer({ slug: "e2", name: "E2", guilds: ["G"] }),
    makeEngineer({ slug: "e3", name: "E3", guilds: ["Solo"] }),
    makeEngineer({ slug: "e4", name: "E4", guilds: ["G"] }),
  ];
  await withFixture(
    { wsId: "ws_lookup", engineers, agents: engineers.map((e, i) => agentFor(e, `a${i + 1}`)) },
    async ({ runTurn }) => {
      const mock = await runTurn("turn_single_lookup", "@e1 @e2 @e3 @g review");
      assert.equal(mock.calls.workspacesRefresh.length, 1);
      assert.equal(mock.calls.agentsList.length, 1);
      assert.equal(mock.calls.agentsSend.length, 4);
    },
  );
});

test("inline Engineering Team Context blocks are stripped before routing mentions", async () => {
  await withFixture(
    { wsId: "ws_inline", engineers: [FE, DES, QA], agents: [FE_AGENT, DES_AGENT, QA_AGENT] },
    async ({ runTurn }) => {
      const routed = [
        [
          "turn_inline_after",
          `${INLINE_CONTEXT_PREFIX}\nRoster: @designer @qa @ux\n${INLINE_CONTEXT_SUFFIX}\n\nPlease review this @frontenddev`,
          /Please review this @frontenddev/,
        ],
        [
          "turn_inline_before_mention",
          `Ask @frontenddev to check layout.\n\n${INLINE_CONTEXT_PREFIX}\nRoster: @designer @qa\n${INLINE_CONTEXT_SUFFIX}`,
          /Ask @frontenddev to check layout\./,
        ],
      ];
      for (const [turnId, text, match] of routed) {
        assertRouted(await runTurn(turnId, text), {
          agentIds: ["agent_fe"],
          slugs: ["frontenddev"],
          match,
          notMatch: /\[Engineering Team Context\]|@designer/,
          label: turnId,
        });
      }

      const suppressed = [
        ["turn_inline_before_plain", `Summarize the architecture.\n\n${INLINE_CONTEXT_PREFIX}\nRoster: @frontenddev @designer @ux\n${INLINE_CONTEXT_SUFFIX}`],
        ["turn_inline_only", `${INLINE_CONTEXT_PREFIX}\nRoster: @frontenddev @designer\n${INLINE_CONTEXT_SUFFIX}`],
        ["turn_inline_unclosed", `${INLINE_CONTEXT_PREFIX}\nRoster: @frontenddev @designer`],
        ["turn_inline_wrapped_attr", `${INLINE_CONTEXT_PREFIX}\nRoster: @designer\n${INLINE_CONTEXT_SUFFIX}\n\n${ATTRIBUTED_MESSAGE_PREFIX}Lead (agentId: agent_lead)]\n\n@frontenddev please check`],
      ];
      for (const [turnId, text] of suppressed) {
        assertNoDispatch(await runTurn(turnId, text), turnId);
      }
    },
  );
});

test("stripInlineContextBlocks removes single, multiple, unclosed, and mixed system_instructions blocks", () => {
  const cases = [
    ["<system_instructions>\nRoster: @frontenddev @ux\n</system_instructions>\n\nPlease check @qa", "Please check @qa"],
    ['<system_instructions source="paseo">\nRoster: @frontenddev\n</system_instructions >\n\nKeep @qa', "Keep @qa"],
    ["<system_instructions>\nFirst @designer\n</system_instructions>\n\nHello @frontenddev\n\n<system_instructions>\nSecond @qa\n</system_instructions>", "Hello @frontenddev"],
    ["<system_instructions>\nRoster: @frontenddev @designer @ux", ""],
    ["Keep this text\n\n<system_instructions>\nRoster: @frontenddev @ux", "Keep this text"],
    [`<system_instructions>\n@designer\n</system_instructions>\n\n${INLINE_CONTEXT_PREFIX}\n@qa\n${INLINE_CONTEXT_SUFFIX}\n\nReal user message`, "Real user message"],
    [`${INLINE_CONTEXT_PREFIX}\nLiteral <system_instructions> reference\n${INLINE_CONTEXT_SUFFIX}\n\nReal user message`, "Real user message"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(stripInlineContextBlocks(input), expected);
  }
});

test("injected system_instructions blocks do not fan out mentions and are excluded from forwarded messages", async () => {
  await withFixture(
    {
      wsId: "ws_sysinst",
      engineers: [FE, DES, QA],
      // qa intentionally inactive to verify unmentioned tabs are never started
      agents: [FE_AGENT, DES_AGENT],
      caller: { id: "agent_muse_review", provider: "muse", title: "Review" },
    },
    async ({ runTurn }) => {
      const roster = buildTeamRosterPrompt(
        [FE, DES, QA].map((engineer) => ({ engineer, projectInstructions: "", activeInstances: [] })),
        null,
        "demo-project",
      );

      const routed = [
        {
          turnId: "turn_sysinst_after_engineer",
          text: `<system_instructions>\n${roster}\n</system_instructions>\n\nPlease check the header @frontenddev`,
          agentIds: ["agent_fe"],
          slugs: ["frontenddev"],
          match: /Please check the header @frontenddev/,
          notMatch: /<\/?system_instructions>|@designer|@qa/,
        },
        {
          turnId: "turn_sysinst_before_guild",
          text: `Looping in @ux on the layout.\n\n<system_instructions>\n${roster}\n</system_instructions>`,
          agentIds: ["agent_des", "agent_fe"],
          slugs: ["designer", "frontenddev"],
          match: /Looping in @ux on the layout\./,
          notMatch: /<\/?system_instructions>|@qa/,
        },
        {
          turnId: "turn_sysinst_multiple",
          text: `<system_instructions>\nRoster: @designer @qa\n</system_instructions>\n\nAsk @frontenddev about spacing.\n\n<system_instructions>\nGuilds: @ux @quality\n</system_instructions>`,
          agentIds: ["agent_fe"],
          slugs: ["frontenddev"],
          match: /Ask @frontenddev about spacing\./,
          notMatch: /<\/?system_instructions>|@designer|@qa|@ux/,
        },
      ];
      for (const c of routed) {
        assertRouted(await runTurn(c.turnId, c.text), { ...c, label: c.turnId });
      }

      const suppressed = [
        ["turn_sysinst_plain", `<system_instructions>\n${roster}\n</system_instructions>\n\nReview the diff for regressions.`],
        ["turn_sysinst_unclosed", `<system_instructions>\n${roster}`],
        ["turn_sysinst_wrapped_attr", `<system_instructions>\n${roster}\n</system_instructions>\n\n${ATTRIBUTED_MESSAGE_PREFIX}Product Owner (@product-owner)]\n\n@frontenddev @qa please check\n\n<paseo-message kind="user-message" message-id="msg-attr-1" length="64"/>`],
        ["turn_sysinst_and_inline_wrapped_attr", `<system_instructions>\n@designer\n</system_instructions>\n\n${INLINE_CONTEXT_PREFIX}\n@qa\n${INLINE_CONTEXT_SUFFIX}\n\n${ATTRIBUTED_MESSAGE_PREFIX}Lead (agentId: agent_lead)]\n\n@frontenddev follow up`],
      ];
      for (const [turnId, text] of suppressed) {
        assertNoDispatch(await runTurn(turnId, text), turnId);
      }
    },
  );
});

test("agent-message turns are skipped while user-message turns continue routing mentions", async () => {
  await withFixture(
    {
      wsId: "ws_pmsg",
      engineers: [FE, QA],
      agents: [FE_AGENT],
      caller: { id: "agent_caller", provider: "muse", title: "Review" },
    },
    async ({ caller, createTurnMock, runTurn }) => {
      // 1. Agent-to-agent messages are skipped completely and deduplicated across turn.before/after
      const agentMessages = [
        ["turn_agent_msg_plain", 'Please coordinate with @frontenddev, @qa, and @ux.\n\n<paseo-message kind="agent-message" message-id="msg-a1" length="50"/>'],
        ["turn_agent_msg_with_sysinst", '<system_instructions>\nRoster: @frontenddev @qa\n</system_instructions>\n\nHanding off to @frontenddev and @qa.\n\n<paseo-message kind="agent-message" message-id="msg-a2" length="96"/>'],
      ];
      for (const [turnId, text] of agentMessages) {
        const mock = createTurnMock(turnId, text);
        await handleTurnMentions(mock.paseo, caller, turnId);
        await handleTurnMentions(mock.paseo, caller, turnId);
        assert.equal(mock.calls.timelineRefetch.length, 1, `Expected single refetch for ${turnId}`);
        assertNoDispatch(mock, turnId);
      }

      // 2. Normal user-message turns (including quoted agent-message tags in sysinst or code) route mentions
      const userRouted = [
        ["turn_user_msg_engineer", 'Please check this @frontenddev\n\n<paseo-message kind="user-message" message-id="msg-u1" length="30"/>', /Please check this @frontenddev/, null],
        ["turn_user_msg_guild_sysinst", '<system_instructions>\nRoster: @qa @quality\nNote: ignore <paseo-message kind="agent-message" message-id="doc"/>\n</system_instructions>\n\nHey @ux take a look\n\n<paseo-message kind="user-message" message-id="msg-u2" length="72"/>', /Hey @ux take a look/, /<\/?system_instructions>|@qa/],
        ["turn_user_msg_code_quoted_agent_tag", 'Fix `<paseo-message kind="agent-message"/>` parsing @frontenddev', /Fix `<paseo-message kind="agent-message"\/>` parsing @frontenddev/, null],
        ["turn_user_msg_nonmatching_tag_at_zero", "<paseo-message-note> Check this @frontenddev", /Check this @frontenddev/, null],
      ];
      for (const [turnId, text, match, notMatch] of userRouted) {
        assertRouted(await runTurn(turnId, text), {
          agentIds: ["agent_fe"],
          match,
          notMatch,
          label: turnId,
        });
      }
    },
  );
});
