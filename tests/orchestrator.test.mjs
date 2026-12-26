import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINEER_GUILDS_LABEL_KEY,
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  ENGINEER_NAME_LABEL_KEY,
} from "../shared/types.ts";
import { listAllWorkspaces } from "../server/project-binding.ts";
import {
  clearAllPendingInlineContextState,
  deliverPendingInlineContextOnFirstTurn,
  extractAgentEngineerSlug,
  findEngineerByHandle,
  findGlobalEngineerByHandle,
  dispatchTarget,
  inferNeedsInlineContext,
  listAllWorkspacesActiveEngineers,
  listWorkspaceTeam,
  messageGuild,
  previewRoleContext,
  recordProviderAppendPromptSupport,
  resolveEngineerAgentConfig,
  startOrMessageEngineer,
} from "../server/orchestrator.ts";
import { saveEngineer, writeProjectTeam } from "../server/storage.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createTempEnv,
  makeAgent,
  makeHookAgent,
  makeEngineer,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

async function setupProject(env, engineers, assignments) {
  for (const eng of engineers) {
    await saveEngineer(eng);
  }
  await writeProjectTeam(env.projectDir, {
    version: 1,
    engineers:
      assignments ??
      Object.fromEntries(engineers.map((e) => [e.slug, { instructions: `Rules for ${e.slug}` }])),
  });
}

test("startOrMessageEngineer start path merges profile options, sets metadata/labels, honors inline vs native prompts, and validates errors", async () => {
  const env = await createTempEnv("paseo-engineers-orch-start-");

  try {
    recordProviderAppendPromptSupport("synth-native-orch", true);
    recordProviderAppendPromptSupport("synth-inline-orch", false);

    const profileEng = makeEngineer({
      slug: "profile-eng",
      name: "Profile Eng",
      guilds: ["Core", "UX"],
      modelConfigMode: "profile",
      agentProfileId: "prof_1",
      provider: "",
      model: "",
    });
    const inlineEng = makeEngineer({
      slug: "inline-eng",
      name: "Inline Eng",
      guilds: ["Core"],
      provider: "synth-inline-orch",
      model: "m1",
      modeId: "auto",
      thinkingOptionId: "high",
      providerOptions: { fast_mode: true },
    });
    await setupProject(env, [profileEng, inlineEng]);

    const ws = makeWorkspace({ id: "ws_s", projectId: "prj_s", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [ws],
      agentProfiles: [
        {
          id: "prof_1",
          name: "Fast Profile",
          provider: "synth-native-orch",
          model: "gpt-5.4",
          modeId: "full-access",
          thinkingOptionId: "medium",
          featureValues: { a: 1, shared: "from-feature" },
          options: { b: 2, shared: "from-options" },
          systemPrompt: "Base profile prompt",
        },
      ],
    });

    // Profile mode start (native -> prompt is just the user message)
    const startedProfile = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_s",
      engineerSlug: "profile-eng",
      message: "Build feature X",
      fromLabel: "Lead",
      fromAgentId: "agent_lead",
      source: "tool",
    });
    assert.equal(startedProfile.action, "started");
    const call0 = mock.calls.agentsCreate[0];
    assert.deepEqual(call0.config, {
      provider: "synth-native-orch/gpt-5.4",
      modeId: "full-access",
      thinkingOptionId: "medium",
      options: { a: 1, b: 2, shared: "from-options" },
      systemPrompt: "Base profile prompt",
    });
    assert.equal(call0.labels[ENGINEER_LABEL_KEY], "profile-eng");
    assert.equal(call0.labels[ENGINEER_NAME_LABEL_KEY], "Profile Eng");
    assert.equal(call0.labels[ENGINEER_GUILDS_LABEL_KEY], "core,ux");
    assert.equal(call0.metadata[ENGINEER_METADATA_KEY].inlineContextInjected, false);
    assert.equal(call0.metadata[ENGINEER_METADATA_KEY].projectId, "prj_s");
    assert.match(call0.prompt, /^\[Message from Lead/);
    assert.doesNotMatch(call0.prompt, /\[Engineering Team Context\]/);

    // Native mode without message omits prompt completely
    await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_s",
      engineerSlug: "profile-eng",
      forceNew: true,
    });
    assert.equal(mock.calls.agentsCreate[1].prompt, undefined);

    // Inline mode start without message injects [Engineering Team Context] + acknowledgment
    await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_s",
      engineerSlug: "inline-eng",
    });
    const call2 = mock.calls.agentsCreate[2];
    assert.equal(call2.metadata[ENGINEER_METADATA_KEY].inlineContextInjected, true);
    assert.match(call2.prompt, /\[Engineering Team Context\]/);
    assert.match(call2.prompt, /Rules for inline-eng/);
    assert.match(call2.prompt, /Acknowledge briefly/);

    // Error paths on resolveEngineerAgentConfig
    await assert.rejects(
      () => resolveEngineerAgentConfig(mock.paseo, makeEngineer({ modelConfigMode: "profile", agentProfileId: "" })),
      /no Paseo agent profile selected/,
    );
    await assert.rejects(
      () => resolveEngineerAgentConfig(mock.paseo, makeEngineer({ modelConfigMode: "profile", agentProfileId: "missing" })),
      /was not found in Paseo config/,
    );
    const { paseo: paseoEmptyProv } = createMockPaseo({
      agentProfiles: [{ id: "prof_empty", name: "Empty", provider: "   " }],
    });
    await assert.rejects(
      () => resolveEngineerAgentConfig(paseoEmptyProv, makeEngineer({ modelConfigMode: "profile", agentProfileId: "prof_empty" })),
      /no provider configured/,
    );
    await assert.rejects(
      () => resolveEngineerAgentConfig(mock.paseo, makeEngineer({ modelConfigMode: "custom", provider: "" })),
      /no provider configured/,
    );
  } finally {
    await env.cleanup();
  }
});

test("inferNeedsInlineContext checks observed support, heuristics, provider snapshot, and fallbacks", async () => {
  recordProviderAppendPromptSupport("synth-obs-true", true);
  recordProviderAppendPromptSupport("synth-obs-false", false);

  const mock = createMockPaseo({
    providerSnapshot: [
      { provider: "synth-custom-snap", source: "custom" },
      { provider: "synth-builtin-snap", source: "builtin" },
    ],
  });

  assert.equal(await inferNeedsInlineContext(mock.paseo, ""), false);
  assert.equal(await inferNeedsInlineContext(mock.paseo, "synth-obs-true"), false);
  assert.equal(await inferNeedsInlineContext(mock.paseo, "synth-obs-false"), true);
  assert.equal(mock.calls.providersSnapshot.length, 0);

  assert.equal(await inferNeedsInlineContext(mock.paseo, "my-antigravity-agent"), true);
  assert.equal(await inferNeedsInlineContext(mock.paseo, "custom-acp"), true);
  assert.equal(mock.calls.providersSnapshot.length, 0);

  assert.equal(await inferNeedsInlineContext(mock.paseo, "synth-custom-snap", "/tmp"), true);
  assert.equal(await inferNeedsInlineContext(mock.paseo, "synth-builtin-snap", "/tmp"), false);
  assert.equal(mock.calls.providersSnapshot.length, 2);

  const failingMock = createMockPaseo({
    onProvidersSnapshot: async () => {
      throw new Error("snapshot unavailable");
    },
  });
  assert.equal(await inferNeedsInlineContext(failingMock.paseo, "synth-unknown"), false);
});

test("INSTANCE_STATUS_PRIORITY sorts idle before running, forceNew starts new tab, and sourceAgentId respects source", async () => {
  const env = await createTempEnv("paseo-engineers-orch-priority-");

  try {
    recordProviderAppendPromptSupport("synth-prio-native", true);
    const eng = makeEngineer({ slug: "fe", name: "FE", provider: "synth-prio-native" });
    await setupProject(env, [eng]);
    const ws = makeWorkspace({ id: "ws_p", projectRootPath: env.projectDir });

    const agents = [
      makeAgent({ id: "a_err", workspaceId: "ws_p", status: "error", engineerSlug: "fe", engineerName: "FE" }),
      makeAgent({ id: "a_closed", workspaceId: "ws_p", status: "closed", engineerSlug: "fe", engineerName: "FE" }),
      makeAgent({ id: "a_init", workspaceId: "ws_p", status: "initializing", engineerSlug: "fe", engineerName: "FE" }),
      makeAgent({ id: "a_run", workspaceId: "ws_p", status: "running", engineerSlug: "fe", engineerName: "FE" }),
      makeAgent({ id: "a_idle", workspaceId: "ws_p", status: "idle", engineerSlug: "fe", engineerName: "FE" }),
    ];

    const mock = createMockPaseo({ workspaces: [ws], projects: [ws], agents });
    const team = await listWorkspaceTeam(mock.paseo, "ws_p");
    assert.deepEqual(
      team.assigned[0].activeInstances.map((i) => i.status),
      ["idle", "running", "initializing", "closed", "error"],
    );

    // Picks idle first; tool source passes sourceAgentId
    const res1 = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_p",
      engineerSlug: "fe",
      message: "Ping",
      fromAgentId: "caller_1",
      source: "tool",
    });
    assert.equal(res1.agentId, "a_idle");
    assert.equal(mock.calls.agentsSend[0].options.sourceAgentId, "caller_1");

    // Skipping idle picks running; mention source omits sourceAgentId
    const res2 = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_p",
      engineerSlug: "fe",
      message: "Ping 2",
      fromAgentId: "caller_1",
      skipAgentId: "a_idle",
      source: "mention",
    });
    assert.equal(res2.agentId, "a_run");
    assert.equal(mock.calls.agentsSend[1].options.sourceAgentId, undefined);

    // forceNew starts a brand new tab despite active instances
    const res3 = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_p",
      engineerSlug: "fe",
      message: "Fresh tab",
      forceNew: true,
    });
    assert.equal(res3.action, "started");
    assert.equal(mock.calls.agentsCreate.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("messageGuild handles unknown guild, empty message, inactive members, self-skip, multi-tab broadcast, and partial failure", async () => {
  const env = await createTempEnv("paseo-engineers-orch-guild-");

  try {
    await setupProject(env, [
      makeEngineer({ slug: "e1", name: "E1", guilds: ["UX"] }),
      makeEngineer({ slug: "e2", name: "E2", guilds: ["UX"] }),
      makeEngineer({ slug: "e3", name: "E3", guilds: ["Sleepers"] }),
    ]);
    const ws = makeWorkspace({ id: "ws_g", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a_e1_1", workspaceId: "ws_g", engineerSlug: "e1", engineerName: "E1", engineerGuilds: ["UX"] }),
      makeAgent({ id: "a_e1_2", workspaceId: "ws_g", engineerSlug: "e1", engineerName: "E1", engineerGuilds: ["UX"] }),
      makeAgent({ id: "a_e2_1", workspaceId: "ws_g", engineerSlug: "e2", engineerName: "E2", engineerGuilds: ["UX"] }),
    ];

    const mock = createMockPaseo({
      workspaces: [ws],
      agents,
      onAgentSend: async (agentId) => {
        if (agentId === "a_e2_1") throw new Error("send failed");
      },
    });

    const unknown = await messageGuild(mock.paseo, { workspaceId: "ws_g", guild: "nope", message: "Hi" });
    assert.equal(unknown.deliveries.length, 0);
    assert.match(unknown.warnings[0], /No guild matching "nope".*@ux/);

    const emptyMsg = await messageGuild(mock.paseo, { workspaceId: "ws_g", guild: "ux", message: "   " });
    assert.equal(emptyMsg.deliveries.length, 0);
    assert.match(emptyMsg.warnings[0], /empty message/);

    const inactive = await messageGuild(mock.paseo, { workspaceId: "ws_g", guild: "sleepers", message: "Wake up" });
    assert.equal(inactive.deliveries.length, 0);
    assert.match(inactive.warnings[0], /@e3/);

    // Skips fromAgentId (a_e1_1) and alreadyNotifiedAgentIds; delivers a_e1_2 and warns on a_e2_1
    const broadcast = await messageGuild(mock.paseo, {
      workspaceId: "ws_g",
      guild: "ux",
      message: "Sync now",
      fromAgentId: "a_e1_1",
      fromLabel: "E1",
      alreadyNotifiedAgentIds: new Set(["already_done"]),
    });
    assert.deepEqual(
      broadcast.deliveries.map((d) => d.agentId),
      ["a_e1_2"],
    );
    assert.match(mock.calls.agentsSend[0].text, /Guild broadcast: @ux/);
    assert.equal(broadcast.warnings.length, 1);
    assert.match(broadcast.warnings[0], /send failed/);
  } finally {
    await env.cleanup();
  }
});

test("dispatchTarget uses single team lookup, warns on empty guild message, prefers engineer over guild, and reports missing targets", async () => {
  const env = await createTempEnv("paseo-engineers-orch-dispatch-");

  try {
    await setupProject(env, [
      makeEngineer({ slug: "qa", name: "QA Lead", guilds: ["QA"] }),
      makeEngineer({ slug: "dev", name: "Dev", guilds: ["Engineering"] }),
    ]);
    await saveEngineer(makeEngineer({ slug: "unassigned", name: "Unassigned", guilds: ["Ops"] }));

    const ws = makeWorkspace({ id: "ws_d", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a_qa", workspaceId: "ws_d", engineerSlug: "qa", engineerName: "QA Lead", engineerGuilds: ["QA"] }),
      makeAgent({ id: "a_dev", workspaceId: "ws_d", engineerSlug: "dev", engineerName: "Dev", engineerGuilds: ["Engineering"] }),
    ];

    // Engineer wins over guild when handle matches both ("qa") and lookup count = 1
    const mockEng = createMockPaseo({ workspaces: [ws], agents });
    const engRes = await dispatchTarget(mockEng.paseo, {
      workspaceId: "ws_d",
      target: "@qa",
      message: "Run tests",
    });
    assert.equal(mockEng.calls.workspacesRefresh.length, 1);
    assert.equal(mockEng.calls.agentsList.length, 1);
    assert.equal(engRes.deliveries[0].targetType, "engineer");
    assert.equal(engRes.deliveries[0].engineerSlug, "qa");

    // Guild with empty message returns warning without sending
    const mockGuildEmpty = createMockPaseo({ workspaces: [ws], agents });
    const guildEmpty = await dispatchTarget(mockGuildEmpty.paseo, {
      workspaceId: "ws_d",
      target: "@engineering",
      message: "   ",
    });
    assert.equal(guildEmpty.deliveries.length, 0);
    assert.match(guildEmpty.warnings[0], /Provide a message when notifying guild @engineering/);
    assert.equal(mockGuildEmpty.calls.agentsSend.length, 0);

    // Guild with message uses single lookup
    const mockGuildOk = createMockPaseo({ workspaces: [ws], agents });
    const guildOk = await dispatchTarget(mockGuildOk.paseo, {
      workspaceId: "ws_d",
      target: "@engineering",
      message: "Deploy check",
    });
    assert.equal(mockGuildOk.calls.workspacesRefresh.length, 1);
    assert.equal(mockGuildOk.calls.agentsList.length, 1);
    assert.equal(guildOk.deliveries[0].targetType, "guild");

    // Unassigned global vs unknown target errors
    await assert.rejects(
      () => dispatchTarget(mockEng.paseo, { workspaceId: "ws_d", target: "@unassigned", message: "Hi" }),
      /not assigned to project/,
    );
    await assert.rejects(
      () => dispatchTarget(mockEng.paseo, { workspaceId: "ws_d", target: "@ghost", message: "Hi" }),
      /No assigned Engineer or guild matching "@ghost"/,
    );
  } finally {
    await env.cleanup();
  }
});

test("previewRoleContext covers assigned/unassigned and native/inline across custom, profile, and override modes", async () => {
  const env = await createTempEnv("paseo-engineers-orch-preview-");

  try {
    recordProviderAppendPromptSupport("synth-prev-native", true);
    recordProviderAppendPromptSupport("synth-prev-inline", false);

    const engNative = makeEngineer({
      slug: "eng-native",
      name: "Native",
      provider: "synth-prev-native",
    });
    const engProfile = makeEngineer({
      slug: "eng-profile",
      name: "Profile",
      modelConfigMode: "profile",
      agentProfileId: "prof_inline",
      provider: "",
    });
    await setupProject(env, [engNative, engProfile]);
    await saveEngineer(makeEngineer({ slug: "outsider", name: "Outsider" }));

    const ws = makeWorkspace({ id: "ws_prev", projectId: "prj_prev", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [{ projectId: "prj_prev", projectDisplayName: "PrevProj", projectRootPath: env.projectDir }],
      agentProfiles: [{ id: "prof_inline", name: "Inline Prof", provider: "synth-prev-inline/m1" }],
    });

    // Unassigned engineer via projectPath
    const unassigned = await previewRoleContext(mock.paseo, {
      engineerSlug: "outsider",
      projectPath: env.projectDir,
    });
    assert.equal(unassigned.needsInlineContext, false);
    assert.equal(unassigned.contextBlock, "");
    assert.equal(unassigned.engineerSlug, "outsider");
    assert.equal(unassigned.assigned, false);
    assert.match(unassigned.contextFingerprint, /^[a-f0-9]{64}$/);

    // Assigned native via workspaceId
    const nativeRes = await previewRoleContext(mock.paseo, {
      engineerSlug: "eng-native",
      workspaceId: "ws_prev",
    });
    assert.equal(nativeRes.assigned, true);
    assert.equal(nativeRes.needsInlineContext, false);
    assert.equal(nativeRes.contextBlock, "");
    assert.match(nativeRes.contextFingerprint, /^[a-f0-9]{64}$/);

    // Assigned profile resolving to inline provider via projectPath
    const profileRes = await previewRoleContext(mock.paseo, {
      engineerSlug: "eng-profile",
      projectPath: env.projectDir,
    });
    assert.equal(profileRes.assigned, true);
    assert.equal(profileRes.needsInlineContext, true);
    assert.match(profileRes.contextBlock, /\[Engineering Team Context\]/);
    assert.match(profileRes.contextBlock, /Rules for eng-profile/);
    assert.match(profileRes.contextFingerprint, /^[a-f0-9]{64}$/);

    // Explicit provider + modelConfigMode override
    const overrideRes = await previewRoleContext(mock.paseo, {
      engineerSlug: "eng-native",
      projectPath: env.projectDir,
      modelConfigMode: "custom",
      provider: "synth-prev-inline/model-x",
    });
    assert.equal(overrideRes.needsInlineContext, true);
    assert.match(overrideRes.contextBlock, /Rules for eng-native/);
  } finally {
    await env.cleanup();
  }
});

test("previewRoleContext includes caller Success Criteria after Job Description and omits teammate criteria", async () => {
  const env = await createTempEnv("paseo-engineers-orch-prev-sc-");

  try {
    recordProviderAppendPromptSupport("synth-prev-sc-inline", false);

    const selfSentinel = "SELF_CRITERIA_SENTINEL: 0 flaky tests.";
    const teammateSentinel = "TEAMMATE_CRITERIA_SENTINEL: never leak into roster.";

    const withCriteria = makeEngineer({
      slug: "eng-sc",
      name: "Criteria Eng",
      jobDescription: "Own verification.",
      successCriteria: selfSentinel,
      whenToCall: "After edits.",
      provider: "synth-prev-sc-inline",
    });
    const withoutCriteria = makeEngineer({
      slug: "eng-no-sc",
      name: "No Criteria Eng",
      jobDescription: "Own ops.",
      successCriteria: "",
      whenToCall: "On incident.",
      provider: "synth-prev-sc-inline",
    });
    const teammate = makeEngineer({
      slug: "eng-mate",
      name: "Teammate",
      jobDescription: "Own docs.",
      successCriteria: teammateSentinel,
      whenToCall: "On docs edits.",
      provider: "synth-prev-sc-inline",
    });
    await setupProject(env, [withCriteria, withoutCriteria, teammate]);

    const mock = createMockPaseo({
      projects: [{ projectId: "prj_sc", projectDisplayName: "SCProj", projectRootPath: env.projectDir }],
    });

    const resWith = await previewRoleContext(mock.paseo, {
      engineerSlug: "eng-sc",
      projectPath: env.projectDir,
    });
    assert.equal(resWith.needsInlineContext, true);
    assert.match(resWith.contextBlock, new RegExp(`### Success Criteria\\n\\n${selfSentinel}`));
    const jobIdx = resWith.contextBlock.indexOf("### Job Description");
    const scIdx = resWith.contextBlock.indexOf("### Success Criteria");
    const callIdx = resWith.contextBlock.indexOf("### When to Call");
    assert.ok(jobIdx !== -1 && jobIdx < scIdx && scIdx < callIdx);
    assert.equal(resWith.contextBlock.includes(teammateSentinel), false);

    const resWithout = await previewRoleContext(mock.paseo, {
      engineerSlug: "eng-no-sc",
      projectPath: env.projectDir,
    });
    assert.equal(resWithout.needsInlineContext, true);
    assert.equal(resWithout.contextBlock.includes("### Success Criteria"), false);
    assert.equal(resWithout.contextBlock.includes(teammateSentinel), false);
    assert.equal(resWithout.contextBlock.includes(selfSentinel), false);
  } finally {
    await env.cleanup();
  }
});

test("listAllWorkspaces and listActiveAgents paginate, guard cursor loops/page limits, filter agents, and handle errors", async () => {
  const env = await createTempEnv("paseo-engineers-orch-paging-");

  try {
    await setupProject(env, [makeEngineer({ slug: "fe", name: "FE", guilds: ["UX"] })]);

    // 1. Multi-page listAllWorkspaces
    const ws1 = makeWorkspace({ id: "ws_1", title: "WS One", projectRootPath: env.projectDir });
    const ws2 = makeWorkspace({ id: "ws_2", title: "WS Two", projectRootPath: env.projectDir });
    const pagedMock = createMockPaseo({
      workspacePages: [
        { entries: [ws1], pageInfo: { hasMore: true, nextCursor: "1" } },
        { entries: [ws2], pageInfo: { hasMore: false, nextCursor: null } },
      ],
    });
    const allWs = await listAllWorkspaces(pagedMock.paseo);
    assert.deepEqual(
      allWs.map((w) => w.id),
      ["ws_1", "ws_2"],
    );

    // Cursor-loop guard stops cleanly
    const loopMock = createMockPaseo({
      onWorkspacesList: async () => ({
        entries: [ws1],
        pageInfo: { hasMore: true, nextCursor: "same-cursor" },
      }),
    });
    const loopWs = await listAllWorkspaces(loopMock.paseo);
    assert.equal(loopWs.length, 2);

    // maxPages cap stops cleanly
    let pageSeq = 0;
    const capMock = createMockPaseo({
      onWorkspacesList: async () => {
        pageSeq += 1;
        return {
          entries: [makeWorkspace({ id: `ws_${pageSeq}` })],
          pageInfo: { hasMore: true, nextCursor: `c_${pageSeq}` },
        };
      },
    });
    const cappedWs = await listAllWorkspaces(capMock.paseo, 3);
    assert.equal(cappedWs.length, 3);

    // 2. listAllWorkspacesActiveEngineers paginates, filters archived/background/internal, resolves workspace names, and handles deleted global engineers
    let agentSeq = 0;
    const multiAgentMock = createMockPaseo({
      workspacePages: [
        { entries: [ws1], pageInfo: { hasMore: true, nextCursor: "1" } },
        { entries: [ws2], pageInfo: { hasMore: false, nextCursor: null } },
      ],
      onAgentsList: async () => {
        agentSeq += 1;
        if (agentSeq === 1) {
          return {
            entries: [
              { agent: makeAgent({ id: "ok_1", workspaceId: "ws_1", engineerSlug: "fe", engineerName: "FE" }) },
              { agent: makeAgent({ id: "arch", workspaceId: "ws_1", archivedAt: "2026-01-01T00:00:00Z", engineerSlug: "fe" }) },
              { agent: makeAgent({ id: "bg", workspaceId: "ws_1", background: true, engineerSlug: "fe" }) },
              { agent: makeAgent({ id: "int", workspaceId: "ws_1", internal: true, engineerSlug: "fe" }) },
              { agent: makeAgent({ id: "plain", workspaceId: "ws_1", title: "Normal Tab" }) },
            ],
            pageInfo: { hasMore: true, nextCursor: "next" },
          };
        }
        return {
          entries: [
            {
              agent: makeAgent({
                id: "ok_2",
                workspaceId: "ws_2",
                engineerSlug: "retired",
                engineerName: "Retired Eng",
                engineerGuilds: ["Legacy"],
              }),
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    });

    const crossWs = await listAllWorkspacesActiveEngineers(multiAgentMock.paseo);
    assert.deepEqual(
      crossWs.map((item) => ({
        slug: item.engineerSlug,
        name: item.engineerName,
        agentId: item.instance.agentId,
        wsName: item.instance.workspaceName,
      })),
      [
        { slug: "fe", name: "FE", agentId: "ok_1", wsName: "WS One" },
        { slug: "retired", name: "Retired Eng", agentId: "ok_2", wsName: "WS Two" },
      ],
    );

    // 3. listWorkspaceTeam caps agents.list at 5 pages, filters wrong workspaceId, and tolerates agents.list errors
    let calls5 = 0;
    const fivePageMock = createMockPaseo({
      workspaces: [ws1],
      onAgentsList: async () => {
        calls5 += 1;
        return {
          entries: [
            { agent: makeAgent({ id: `a_${calls5}`, workspaceId: "ws_1", engineerSlug: "fe" }) },
            { agent: makeAgent({ id: `wrong_${calls5}`, workspaceId: "ws_other", engineerSlug: "fe" }) },
          ],
          pageInfo: { hasMore: true, nextCursor: `c_${calls5}` },
        };
      },
    });
    const team5 = await listWorkspaceTeam(fivePageMock.paseo, "ws_1");
    assert.equal(calls5, 5);
    assert.equal(team5.assigned[0].activeInstances.length, 5);

    const errMock = createMockPaseo({
      workspaces: [ws1],
      onAgentsList: async () => {
        throw new Error("agents down");
      },
    });
    const errRes = await captureConsoleErrors(() => listWorkspaceTeam(errMock.paseo, "ws_1"));
    assert.deepEqual(errRes.result.activeAgents, []);
    assert.equal(errRes.errors.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("resolveEngineerAgentConfig and startOrMessageEngineer resolve blank model from host catalog default without guessing or altering explicit models", async () => {
  const env = await createTempEnv("paseo-engineers-orch-blank-model-");

  try {
    const defaultModelEng = makeEngineer({
      slug: "codex-default",
      name: "Codex Default",
      provider: "codex",
      model: "",
    });
    const explicitModelEng = makeEngineer({
      slug: "codex-explicit",
      name: "Codex Explicit",
      provider: "codex",
      model: "gpt-5.4",
    });
    const preformattedProviderEng = makeEngineer({
      slug: "preformatted",
      name: "Preformatted",
      provider: "openrouter/anthropic/claude-sonnet-4",
      model: "",
    });
    const blankProfileEng = makeEngineer({
      slug: "profile-default",
      name: "Profile Default",
      modelConfigMode: "profile",
      agentProfileId: "prof_blank_model",
      provider: "",
      model: "",
    });
    await setupProject(env, [
      defaultModelEng,
      explicitModelEng,
      preformattedProviderEng,
      blankProfileEng,
    ]);

    const ws = makeWorkspace({
      id: "ws_bm",
      projectId: "prj_bm",
      projectRootPath: env.projectDir,
    });

    // 1. Blank custom model resolves host snapshot default (skipping unselectable defaults) and reuses snapshot for inline check
    const snapMock = createMockPaseo({
      workspaces: [ws],
      projects: [ws],
      agentProfiles: [
        { id: "prof_blank_model", name: "Codex Default Profile", provider: "codex" },
      ],
      providerSnapshot: [
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          source: "builtin",
          models: [
            { id: "gpt-retired", isDefault: true, isSelectable: false },
            { id: "gpt-6.3-astra", isDefault: true },
            { id: "gpt-6.2-sol", isDefault: false },
          ],
        },
      ],
    });
    let listModelsCalls = 0;
    snapMock.paseo.providers.listModels = async () => {
      listModelsCalls += 1;
      return { provider: "codex", models: [] };
    };

    const startedDefault = await startOrMessageEngineer(snapMock.paseo, {
      workspaceId: "ws_bm",
      engineerSlug: "codex-default",
      startOnly: true,
    });
    assert.equal(startedDefault.action, "started");
    assert.equal(snapMock.calls.agentsCreate[0].config.provider, "codex/gpt-6.3-astra");
    assert.equal(snapMock.calls.agentsCreate[0].prompt, undefined);
    assert.equal(snapMock.calls.providersSnapshot.length, 1);
    assert.deepEqual(snapMock.calls.providersSnapshot[0], { cwd: env.projectDir });
    assert.equal(listModelsCalls, 0);

    // Profile with blank model resolves the same host catalog default
    const resolvedProfile = await resolveEngineerAgentConfig(
      snapMock.paseo,
      blankProfileEng,
      env.projectDir,
    );
    assert.equal(resolvedProfile.config.provider, "codex/gpt-6.3-astra");
    assert.equal(resolvedProfile.rawProvider, "codex");

    // 2. Explicit models and pre-formatted provider/model specs are untouched and do not query listModels
    const resolvedExplicit = await resolveEngineerAgentConfig(
      snapMock.paseo,
      explicitModelEng,
      env.projectDir,
    );
    assert.equal(resolvedExplicit.config.provider, "codex/gpt-5.4");
    assert.equal(listModelsCalls, 0);

    const resolvedPreformatted = await resolveEngineerAgentConfig(
      snapMock.paseo,
      preformattedProviderEng,
      env.projectDir,
    );
    assert.equal(resolvedPreformatted.config.provider, "openrouter/anthropic/claude-sonnet-4");
    assert.equal(resolvedPreformatted.rawProvider, "openrouter");
    assert.equal(listModelsCalls, 0);

    // 3. Falls back to providers.listModels when snapshot has no models for the provider
    const fallbackMock = createMockPaseo({
      workspaces: [ws],
      providerSnapshot: [
        { provider: "codex", status: "loading", enabled: true, source: "builtin" },
      ],
    });
    const listModelsArgs = [];
    fallbackMock.paseo.providers.listModels = async (provider, options) => {
      listModelsArgs.push({ provider, options });
      return {
        provider,
        models: [
          { id: "gpt-6.2-sol", isDefault: false },
          { id: "gpt-6.3-astra", isDefault: true },
        ],
      };
    };

    const resolvedFallback = await resolveEngineerAgentConfig(
      fallbackMock.paseo,
      defaultModelEng,
      env.projectDir,
    );
    assert.equal(resolvedFallback.config.provider, "codex/gpt-6.3-astra");
    assert.deepEqual(listModelsArgs, [{ provider: "codex", options: { cwd: env.projectDir } }]);

    // 4. Never guesses when catalog has models without isDefault: true (or only unselectable defaults); throws actionable error
    const noDefaultMock = createMockPaseo({
      workspaces: [ws],
      providerSnapshot: [
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          models: [
            { id: "gpt-6.2-sol", isDefault: false },
            { id: "gpt-hidden", isDefault: true, isSelectable: false },
          ],
        },
      ],
    });
    noDefaultMock.paseo.providers.listModels = async () => ({
      provider: "codex",
      models: [{ id: "gpt-6.2-sol", isDefault: false }],
    });

    await assert.rejects(
      () => resolveEngineerAgentConfig(noDefaultMock.paseo, defaultModelEng, env.projectDir),
      /Codex Default.*@codex-default.*provider "codex" with no model selected.*host catalog has no default model.*Select an explicit model/i,
    );

    // 5. Surfaces diagnostic error when catalog lookup fails or reports a provider error
    const errorCatalogMock = createMockPaseo({
      providerSnapshot: [
        { provider: "codex", status: "error", enabled: true, error: "Codex CLI not authenticated" },
      ],
    });
    errorCatalogMock.paseo.providers.listModels = async () => ({
      provider: "codex",
      models: [],
      error: "Codex CLI not authenticated",
    });

    await assert.rejects(
      () => resolveEngineerAgentConfig(errorCatalogMock.paseo, defaultModelEng, env.projectDir),
      /no default model for "codex" \(Codex CLI not authenticated\).*Select an explicit model/i,
    );
  } finally {
    await env.cleanup();
  }
});

test("startOrMessageEngineer startOnly returns existing active tab, starts idle inline tab without prompt, and deduplicates concurrent starts", async () => {
  const env = await createTempEnv("paseo-engineers-startonly-");
  try {
    recordProviderAppendPromptSupport("synth-startonly-inline", false);
    const fe = makeEngineer({ slug: "fe", name: "Frontend", provider: "codex" });
    const be = makeEngineer({ slug: "be", name: "Backend", provider: "synth-startonly-inline" });
    await setupProject(env, [fe, be]);

    const ws = makeWorkspace({ id: "ws_so", projectRootPath: env.projectDir });
    const existingFe = makeAgent({
      id: "agent_fe_1",
      workspaceId: "ws_so",
      status: "idle",
      engineerSlug: "fe",
      engineerName: "Frontend",
    });

    let releaseCreate;
    const createGate = new Promise((resolve) => {
      releaseCreate = resolve;
    });
    let createCalls = 0;
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [ws],
      agents: [existingFe],
      onAgentCreate: async (workspaceId, payload) => {
        createCalls += 1;
        await createGate;
        return {
          id: `agent_be_${createCalls}`,
          workspaceId,
          title: payload.title,
          labels: payload.labels,
          metadata: payload.metadata,
        };
      },
    });

    // 1. Existing active tab returns "existing" without sending or creating.
    const existingRes = await startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_so",
      engineerSlug: "fe",
      startOnly: true,
      source: "ui",
    });
    assert.deepEqual(existingRes, {
      action: "existing",
      agentId: "agent_fe_1",
      engineerSlug: "fe",
      engineerName: "Frontend",
      workspaceId: "ws_so",
    });
    assert.equal(mock.calls.agentsSend.length, 0);
    assert.equal(mock.calls.agentsCreate.length, 0);

    // 2. Concurrent startOnly calls for an idle inline engineer dedup to one create with no prompt.
    const p1 = startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_so",
      engineerSlug: "be",
      startOnly: true,
      source: "ui",
    });
    const p2 = startOrMessageEngineer(mock.paseo, {
      workspaceId: "ws_so",
      engineerSlug: "be",
      startOnly: true,
      source: "ui",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseCreate();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(createCalls, 1);
    assert.deepEqual(r1, r2);
    assert.deepEqual(r1, {
      action: "started",
      agentId: "agent_be_1",
      engineerSlug: "be",
      engineerName: "Backend",
      workspaceId: "ws_so",
    });
    assert.equal(mock.calls.agentsSend.length, 0);
    assert.equal(mock.calls.agentsCreate[0].prompt, undefined);
    assert.equal(mock.calls.agentsCreate[0].metadata[ENGINEER_METADATA_KEY].inlineContextInjected, false);
    assert.equal(mock.calls.agentsCreate[0].metadata[ENGINEER_METADATA_KEY].pendingInlineContext, true);
  } finally {
    clearAllPendingInlineContextState();
    await env.cleanup();
  }
});

test("metadata identifies an active Engineer and exact handles take priority over display names", () => {
  const alias = makeEngineer({ slug: "alias", name: "Review" });
  const exact = makeEngineer({ slug: "review", name: "Quality Engineer" });
  const assigned = [alias, exact].map((engineer) => ({ engineer }));
  assert.equal(findEngineerByHandle(assigned, "@review").engineer, exact);
  assert.equal(findGlobalEngineerByHandle([alias, exact], "@review"), exact);
  assert.equal(findEngineerByHandle(assigned, "Quality Engineer").engineer, exact);
  const labels = { [ENGINEER_LABEL_KEY]: "alias" };
  assert.equal(extractAgentEngineerSlug({ labels }), "alias");
  assert.equal(extractAgentEngineerSlug(makeAgent({ labels, engineerSlug: "review" })), "review");
});

test("starts reject mismatched snapshots and unregistered projects before creating an agent", async () => {
  const env = await createTempEnv();
  try {
    await setupProject(env, [makeEngineer()]);
    const ws = makeWorkspace({ projectRootPath: env.projectDir });
    const mock = createMockPaseo({ workspaces: [ws], projects: [ws] });
    const team = await listWorkspaceTeam(mock.paseo, ws.id);
    const input = { team, workspaceId: ws.id, engineerSlug: "frontenddev", startOnly: true };
    await assert.rejects(
      startOrMessageEngineer(mock.paseo, { ...input, workspaceId: "different" }),
      /does not match the requested workspace/,
    );
    await assert.rejects(
      startOrMessageEngineer(mock.paseo, { ...input, team: { ...team, projectPath: env.root } }),
      /does not match the workspace project/,
    );
    const unbound = createMockPaseo({ workspaces: [ws], projects: [] });
    await assert.rejects(startOrMessageEngineer(unbound.paseo, input), /not bound/);
    assert.equal(mock.calls.agentsCreate.length + unbound.calls.agentsCreate.length, 0);
  } finally {
    await env.cleanup();
  }
});

test("pending first-turn context requires a bound workspace and a current exact assignment", async () => {
  const env = await createTempEnv();
  try {
    const removed = makeEngineer({ slug: "review", name: "Reviewer" });
    const alias = makeEngineer({ slug: "other", name: "Review" });
    await setupProject(env, [removed, alias], { other: {} });
    const ws = makeWorkspace({ projectRootPath: env.projectDir });
    const mock = createMockPaseo({ workspaces: [ws], projects: [ws] });
    for (const engineerSlug of ["review", "ghost"]) {
      const agent = makeHookAgent({
        id: "pending-" + engineerSlug,
        metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug, pendingInlineContext: true } },
      });
      assert.equal(await deliverPendingInlineContextOnFirstTurn(mock.paseo, agent, null), false);
    }
    assert.equal(mock.calls.agentsSend.length, 0);
    const unbound = createMockPaseo({ workspaces: [ws], projects: [] });
    const agent = makeHookAgent({
      metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "other", pendingInlineContext: true } },
    });
    assert.equal(await deliverPendingInlineContextOnFirstTurn(unbound.paseo, agent, null), false);
    assert.equal(unbound.calls.agentsSend.length, 0);
  } finally {
    clearAllPendingInlineContextState();
    await env.cleanup();
  }
});
