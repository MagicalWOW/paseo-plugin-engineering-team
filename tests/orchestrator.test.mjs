import assert from "node:assert/strict";
import test from "node:test";
import {
  WORKER_LABEL_KEY,
  WORKER_METADATA_KEY,
  WORKER_NAME_LABEL_KEY,
  WORKER_TEAMS_LABEL_KEY,
} from "../shared/types.ts";
import { listAllWorkspaces } from "../server/project-binding.ts";
import {
  clearAllPendingInlineContextState,
  deliverPendingInlineContextOnFirstTurn,
  dispatchTarget,
  extractAgentWorkerSlug,
  findGlobalWorkerByHandle,
  findWorkerByHandle,
  inferNeedsInlineContext,
  listAllWorkspacesActiveWorkers,
  listWorkspaceWorkforce,
  messageTeam,
  previewRoleContext,
  recordProviderAppendPromptSupport,
  resolveWorkerAgentConfig,
  startOrMessageWorker,
} from "../server/orchestrator.ts";
import { saveWorker, writeProjectWorkforce } from "../server/storage.ts";
import {
  captureConsoleErrors,
  createMockPaseo,
  createTempEnv,
  makeAgent,
  makeHookAgent,
  makeWorker,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

async function setupProject(env, workers, assignments) {
  for (const worker of workers) {
    await saveWorker(worker);
  }
  await writeProjectWorkforce(env.projectDir, {
    version: 1,
    workers:
      assignments ??
      Object.fromEntries(workers.map((w) => [w.slug, {}])),
  });
}

test("startOrMessageWorker start path merges profile options, sets metadata/labels, honors inline vs native prompts, and validates errors", async () => {
  const env = await createTempEnv("paseo-factory-orch-start-");

  try {
    recordProviderAppendPromptSupport("synth-native-orch", true);
    recordProviderAppendPromptSupport("synth-inline-orch", false);

    const profileWorker = makeWorker({
      slug: "profile-worker",
      name: "Profile Worker",
      teams: ["Core", "UX"],
      modelConfigMode: "profile",
      agentProfileId: "prof_1",
      provider: "",
      model: "",
    });
    const inlineWorker = makeWorker({
      slug: "inline-worker",
      name: "Inline Worker",
      teams: ["Core"],
      provider: "synth-inline-orch",
      model: "m1",
      modeId: "auto",
      thinkingOptionId: "high",
      providerOptions: { fast_mode: true },
    });
    await setupProject(env, [profileWorker, inlineWorker]);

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
    const startedProfile = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_s",
      workerSlug: "profile-worker",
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
    assert.equal(call0.labels[WORKER_LABEL_KEY], "profile-worker");
    assert.equal(call0.labels[WORKER_NAME_LABEL_KEY], "Profile Worker");
    assert.equal(call0.labels[WORKER_TEAMS_LABEL_KEY], "core,ux");
    assert.equal(call0.metadata[WORKER_METADATA_KEY].inlineContextInjected, false);
    assert.equal(call0.metadata[WORKER_METADATA_KEY].projectId, "prj_s");
    assert.match(call0.prompt, /^\[Message from Lead/);
    assert.doesNotMatch(call0.prompt, /\[Factory Workforce Context\]/);

    // Native mode without message omits prompt completely
    await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_s",
      workerSlug: "profile-worker",
      forceNew: true,
    });
    assert.equal(mock.calls.agentsCreate[1].prompt, undefined);

    // Inline mode start without message injects [Factory Workforce Context] + acknowledgment
    await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_s",
      workerSlug: "inline-worker",
    });
    const call2 = mock.calls.agentsCreate[2];
    assert.equal(call2.metadata[WORKER_METADATA_KEY].inlineContextInjected, true);
    assert.match(call2.prompt, /\[Factory Workforce Context\]/);
    assert.match(call2.prompt, /Inline Worker/);
    assert.match(call2.prompt, /Acknowledge briefly/);

    // Error paths on resolveWorkerAgentConfig
    await assert.rejects(
      () => resolveWorkerAgentConfig(mock.paseo, makeWorker({ modelConfigMode: "profile", agentProfileId: "" })),
      /no Paseo agent profile selected/,
    );
    await assert.rejects(
      () => resolveWorkerAgentConfig(mock.paseo, makeWorker({ modelConfigMode: "profile", agentProfileId: "missing" })),
      /was not found in Paseo config/,
    );
    const { paseo: paseoEmptyProv } = createMockPaseo({
      agentProfiles: [{ id: "prof_empty", name: "Empty", provider: "   " }],
    });
    await assert.rejects(
      () => resolveWorkerAgentConfig(paseoEmptyProv, makeWorker({ modelConfigMode: "profile", agentProfileId: "prof_empty" })),
      /no provider configured/,
    );
    await assert.rejects(
      () => resolveWorkerAgentConfig(mock.paseo, makeWorker({ modelConfigMode: "custom", provider: "" })),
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
  const env = await createTempEnv("paseo-factory-orch-priority-");

  try {
    recordProviderAppendPromptSupport("synth-prio-native", true);
    const worker = makeWorker({ slug: "fe", name: "FE", provider: "synth-prio-native" });
    await setupProject(env, [worker]);
    const ws = makeWorkspace({ id: "ws_p", projectRootPath: env.projectDir });

    const agents = [
      makeAgent({ id: "a_err", workspaceId: "ws_p", status: "error", workerSlug: "fe", workerName: "FE" }),
      makeAgent({ id: "a_closed", workspaceId: "ws_p", status: "closed", workerSlug: "fe", workerName: "FE" }),
      makeAgent({ id: "a_init", workspaceId: "ws_p", status: "initializing", workerSlug: "fe", workerName: "FE" }),
      makeAgent({ id: "a_run", workspaceId: "ws_p", status: "running", workerSlug: "fe", workerName: "FE" }),
      makeAgent({ id: "a_idle", workspaceId: "ws_p", status: "idle", workerSlug: "fe", workerName: "FE" }),
    ];

    const mock = createMockPaseo({ workspaces: [ws], projects: [ws], agents });
    const workforce = await listWorkspaceWorkforce(mock.paseo, "ws_p");
    assert.deepEqual(
      workforce.assigned[0].activeInstances.map((i) => i.status),
      ["idle", "running", "initializing", "closed", "error"],
    );

    // Picks idle first; tool source passes sourceAgentId
    const res1 = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_p",
      workerSlug: "fe",
      message: "Ping",
      fromAgentId: "caller_1",
      source: "tool",
    });
    assert.equal(res1.agentId, "a_idle");
    assert.equal(mock.calls.agentsSend[0].options.sourceAgentId, "caller_1");

    // Skipping idle picks running; mention source omits sourceAgentId
    const res2 = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_p",
      workerSlug: "fe",
      message: "Ping 2",
      fromAgentId: "caller_1",
      skipAgentId: "a_idle",
      source: "mention",
    });
    assert.equal(res2.agentId, "a_run");
    assert.equal(mock.calls.agentsSend[1].options.sourceAgentId, undefined);

    // forceNew starts a brand new tab despite active instances
    const res3 = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_p",
      workerSlug: "fe",
      message: "Fresh tab",
      forceNew: true,
    });
    assert.equal(res3.action, "started");
    assert.equal(mock.calls.agentsCreate.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("messageTeam handles unknown team, empty message, inactive members, self-skip, multi-tab broadcast, and partial failure", async () => {
  const env = await createTempEnv("paseo-factory-orch-team-");

  try {
    await setupProject(env, [
      makeWorker({ slug: "w1", name: "W1", teams: ["UX"] }),
      makeWorker({ slug: "w2", name: "W2", teams: ["UX"] }),
      makeWorker({ slug: "w3", name: "W3", teams: ["Sleepers"] }),
    ]);
    const ws = makeWorkspace({ id: "ws_g", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a_w1_1", workspaceId: "ws_g", workerSlug: "w1", workerName: "W1", workerTeams: ["UX"] }),
      makeAgent({ id: "a_w1_2", workspaceId: "ws_g", workerSlug: "w1", workerName: "W1", workerTeams: ["UX"] }),
      makeAgent({ id: "a_w2_1", workspaceId: "ws_g", workerSlug: "w2", workerName: "W2", workerTeams: ["UX"] }),
    ];

    const mock = createMockPaseo({
      workspaces: [ws],
      agents,
      onAgentSend: async (agentId) => {
        if (agentId === "a_w2_1") throw new Error("send failed");
      },
    });

    const unknown = await messageTeam(mock.paseo, { workspaceId: "ws_g", team: "nope", message: "Hi" });
    assert.equal(unknown.deliveries.length, 0);
    assert.match(unknown.warnings[0], /No team matching "nope".*@ux/);

    const emptyMsg = await messageTeam(mock.paseo, { workspaceId: "ws_g", team: "ux", message: "   " });
    assert.equal(emptyMsg.deliveries.length, 0);
    assert.match(emptyMsg.warnings[0], /empty message/);

    const inactive = await messageTeam(mock.paseo, { workspaceId: "ws_g", team: "sleepers", message: "Wake up" });
    assert.equal(inactive.deliveries.length, 0);
    assert.match(inactive.warnings[0], /@w3/);

    // Skips fromAgentId (a_w1_1) and alreadyNotifiedAgentIds; delivers a_w1_2 and warns on a_w2_1
    const broadcast = await messageTeam(mock.paseo, {
      workspaceId: "ws_g",
      team: "ux",
      message: "Sync now",
      fromAgentId: "a_w1_1",
      fromLabel: "W1",
      alreadyNotifiedAgentIds: new Set(["already_done"]),
    });
    assert.deepEqual(
      broadcast.deliveries.map((d) => d.agentId),
      ["a_w1_2"],
    );
    assert.match(mock.calls.agentsSend[0].text, /Team broadcast: @ux/);
    assert.equal(broadcast.warnings.length, 1);
    assert.match(broadcast.warnings[0], /send failed/);
  } finally {
    await env.cleanup();
  }
});

test("dispatchTarget uses single workforce lookup, warns on empty team message, prefers worker over team, and reports missing targets", async () => {
  const env = await createTempEnv("paseo-factory-orch-dispatch-");

  try {
    await setupProject(env, [
      makeWorker({ slug: "qa", name: "QA Lead", teams: ["QA"] }),
      makeWorker({ slug: "dev", name: "Dev", teams: ["Engineering"] }),
    ]);
    await saveWorker(makeWorker({ slug: "unassigned", name: "Unassigned", teams: ["Ops"] }));

    const ws = makeWorkspace({ id: "ws_d", projectRootPath: env.projectDir });
    const agents = [
      makeAgent({ id: "a_qa", workspaceId: "ws_d", workerSlug: "qa", workerName: "QA Lead", workerTeams: ["QA"] }),
      makeAgent({ id: "a_dev", workspaceId: "ws_d", workerSlug: "dev", workerName: "Dev", workerTeams: ["Engineering"] }),
    ];

    // Worker wins over team when handle matches both ("qa") and lookup count = 1
    const mockWorker = createMockPaseo({ workspaces: [ws], agents });
    const workerRes = await dispatchTarget(mockWorker.paseo, {
      workspaceId: "ws_d",
      target: "@qa",
      message: "Run tests",
    });
    assert.equal(mockWorker.calls.workspacesRefresh.length, 1);
    assert.equal(mockWorker.calls.agentsList.length, 1);
    assert.equal(workerRes.deliveries[0].targetType, "worker");
    assert.equal(workerRes.deliveries[0].workerSlug, "qa");

    // Team with empty message returns warning without sending
    const mockTeamEmpty = createMockPaseo({ workspaces: [ws], agents });
    const teamEmpty = await dispatchTarget(mockTeamEmpty.paseo, {
      workspaceId: "ws_d",
      target: "@engineering",
      message: "   ",
    });
    assert.equal(teamEmpty.deliveries.length, 0);
    assert.match(teamEmpty.warnings[0], /Provide a message when notifying team @engineering/);
    assert.equal(mockTeamEmpty.calls.agentsSend.length, 0);

    // Team with message uses single lookup
    const mockTeamOk = createMockPaseo({ workspaces: [ws], agents });
    const teamOk = await dispatchTarget(mockTeamOk.paseo, {
      workspaceId: "ws_d",
      target: "@engineering",
      message: "Deploy check",
    });
    assert.equal(mockTeamOk.calls.workspacesRefresh.length, 1);
    assert.equal(mockTeamOk.calls.agentsList.length, 1);
    assert.equal(teamOk.deliveries[0].targetType, "team");

    // Unassigned global vs unknown target errors
    await assert.rejects(
      () => dispatchTarget(mockWorker.paseo, { workspaceId: "ws_d", target: "@unassigned", message: "Hi" }),
      /not assigned to project/,
    );
    await assert.rejects(
      () => dispatchTarget(mockWorker.paseo, { workspaceId: "ws_d", target: "@ghost", message: "Hi" }),
      /No assigned Worker or team matching "@ghost"/,
    );
  } finally {
    await env.cleanup();
  }
});

test("previewRoleContext covers assigned/unassigned and native/inline across custom, profile, and override modes", async () => {
  const env = await createTempEnv("paseo-factory-orch-preview-");

  try {
    recordProviderAppendPromptSupport("synth-prev-native", true);
    recordProviderAppendPromptSupport("synth-prev-inline", false);

    const workerNative = makeWorker({
      slug: "worker-native",
      name: "Native",
      provider: "synth-prev-native",
    });
    const workerProfile = makeWorker({
      slug: "worker-profile",
      name: "Profile",
      modelConfigMode: "profile",
      agentProfileId: "prof_inline",
      provider: "",
    });
    await setupProject(env, [workerNative, workerProfile]);
    await saveWorker(makeWorker({ slug: "outsider", name: "Outsider" }));

    const ws = makeWorkspace({ id: "ws_prev", projectId: "prj_prev", projectRootPath: env.projectDir });
    const mock = createMockPaseo({
      workspaces: [ws],
      projects: [{ projectId: "prj_prev", projectDisplayName: "PrevProj", projectRootPath: env.projectDir }],
      agentProfiles: [{ id: "prof_inline", name: "Inline Prof", provider: "synth-prev-inline/m1" }],
    });

    // Unassigned worker via projectPath
    const unassigned = await previewRoleContext(mock.paseo, {
      workerSlug: "outsider",
      projectPath: env.projectDir,
    });
    assert.equal(unassigned.needsInlineContext, false);
    assert.equal(unassigned.contextBlock, "");
    assert.equal(unassigned.workerSlug, "outsider");
    assert.equal(unassigned.assigned, false);
    assert.match(unassigned.contextFingerprint, /^[a-f0-9]{64}$/);

    // Assigned native via workspaceId
    const nativeRes = await previewRoleContext(mock.paseo, {
      workerSlug: "worker-native",
      workspaceId: "ws_prev",
    });
    assert.equal(nativeRes.assigned, true);
    assert.equal(nativeRes.needsInlineContext, false);
    assert.equal(nativeRes.contextBlock, "");
    assert.match(nativeRes.contextFingerprint, /^[a-f0-9]{64}$/);

    // Assigned profile resolving to inline provider via projectPath
    const profileRes = await previewRoleContext(mock.paseo, {
      workerSlug: "worker-profile",
      projectPath: env.projectDir,
    });
    assert.equal(profileRes.assigned, true);
    assert.equal(profileRes.needsInlineContext, true);
    assert.match(profileRes.contextBlock, /\[Factory Workforce Context\]/);
    assert.match(profileRes.contextBlock, /Worker Role: Profile \(@worker-profile\)/);
    assert.match(profileRes.contextFingerprint, /^[a-f0-9]{64}$/);

    // Explicit provider + modelConfigMode override
    const overrideRes = await previewRoleContext(mock.paseo, {
      workerSlug: "worker-native",
      projectPath: env.projectDir,
      modelConfigMode: "custom",
      provider: "synth-prev-inline/model-x",
    });
    assert.equal(overrideRes.needsInlineContext, true);
    assert.match(overrideRes.contextBlock, /Worker Role: Native \(@worker-native\)/);
  } finally {
    await env.cleanup();
  }
});

test("previewRoleContext includes caller Success Criteria after Job Description and omits teammate criteria", async () => {
  const env = await createTempEnv("paseo-factory-orch-prev-sc-");

  try {
    recordProviderAppendPromptSupport("synth-prev-sc-inline", false);

    const selfSentinel = "SELF_CRITERIA_SENTINEL: 0 flaky tests.";
    const teammateSentinel = "TEAMMATE_CRITERIA_SENTINEL: never leak into roster.";

    const withCriteria = makeWorker({
      slug: "worker-sc",
      name: "Criteria Worker",
      jobDescription: "Own verification.",
      successCriteria: selfSentinel,
      whenToCall: "After edits.",
      provider: "synth-prev-sc-inline",
    });
    const withoutCriteria = makeWorker({
      slug: "worker-no-sc",
      name: "No Criteria Worker",
      jobDescription: "Own ops.",
      successCriteria: "",
      whenToCall: "On incident.",
      provider: "synth-prev-sc-inline",
    });
    const teammate = makeWorker({
      slug: "worker-mate",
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
      workerSlug: "worker-sc",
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
      workerSlug: "worker-no-sc",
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
  const env = await createTempEnv("paseo-factory-orch-paging-");

  try {
    await setupProject(env, [makeWorker({ slug: "fe", name: "FE", teams: ["UX"] })]);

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

    // 2. listAllWorkspacesActiveWorkers paginates, filters archived/background/internal, resolves workspace names, and handles deleted global workers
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
              { agent: makeAgent({ id: "ok_1", workspaceId: "ws_1", workerSlug: "fe", workerName: "FE" }) },
              { agent: makeAgent({ id: "arch", workspaceId: "ws_1", archivedAt: "2026-01-01T00:00:00Z", workerSlug: "fe" }) },
              { agent: makeAgent({ id: "bg", workspaceId: "ws_1", background: true, workerSlug: "fe" }) },
              { agent: makeAgent({ id: "int", workspaceId: "ws_1", internal: true, workerSlug: "fe" }) },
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
                workerSlug: "retired",
                workerName: "Retired Worker",
                workerTeams: ["Legacy"],
              }),
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    });

    const crossWs = await listAllWorkspacesActiveWorkers(multiAgentMock.paseo);
    assert.deepEqual(
      crossWs.map((item) => ({
        slug: item.workerSlug,
        name: item.workerName,
        agentId: item.instance.agentId,
        wsName: item.instance.workspaceName,
      })),
      [
        { slug: "fe", name: "FE", agentId: "ok_1", wsName: "WS One" },
        { slug: "retired", name: "Retired Worker", agentId: "ok_2", wsName: "WS Two" },
      ],
    );

    // 3. listWorkspaceWorkforce caps agents.list at 5 pages, filters wrong workspaceId, and tolerates agents.list errors
    let calls5 = 0;
    const fivePageMock = createMockPaseo({
      workspaces: [ws1],
      onAgentsList: async () => {
        calls5 += 1;
        return {
          entries: [
            { agent: makeAgent({ id: `a_${calls5}`, workspaceId: "ws_1", workerSlug: "fe" }) },
            { agent: makeAgent({ id: `wrong_${calls5}`, workspaceId: "ws_other", workerSlug: "fe" }) },
          ],
          pageInfo: { hasMore: true, nextCursor: `c_${calls5}` },
        };
      },
    });
    const workforce5 = await listWorkspaceWorkforce(fivePageMock.paseo, "ws_1");
    assert.equal(calls5, 5);
    assert.equal(workforce5.assigned[0].activeInstances.length, 5);

    const errMock = createMockPaseo({
      workspaces: [ws1],
      onAgentsList: async () => {
        throw new Error("agents down");
      },
    });
    const errRes = await captureConsoleErrors(() => listWorkspaceWorkforce(errMock.paseo, "ws_1"));
    assert.deepEqual(errRes.result.activeAgents, []);
    assert.equal(errRes.errors.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("resolveWorkerAgentConfig and startOrMessageWorker resolve blank model from host catalog default without guessing or altering explicit models", async () => {
  const env = await createTempEnv("paseo-factory-orch-blank-model-");

  try {
    const defaultModelWorker = makeWorker({
      slug: "codex-default",
      name: "Codex Default",
      provider: "codex",
      model: "",
    });
    const explicitModelWorker = makeWorker({
      slug: "codex-explicit",
      name: "Codex Explicit",
      provider: "codex",
      model: "gpt-5.4",
    });
    const preformattedProviderWorker = makeWorker({
      slug: "preformatted",
      name: "Preformatted",
      provider: "openrouter/anthropic/claude-sonnet-4",
      model: "",
    });
    const blankProfileWorker = makeWorker({
      slug: "profile-default",
      name: "Profile Default",
      modelConfigMode: "profile",
      agentProfileId: "prof_blank_model",
      provider: "",
      model: "",
    });
    await setupProject(env, [
      defaultModelWorker,
      explicitModelWorker,
      preformattedProviderWorker,
      blankProfileWorker,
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

    const startedDefault = await startOrMessageWorker(snapMock.paseo, {
      workspaceId: "ws_bm",
      workerSlug: "codex-default",
      startOnly: true,
    });
    assert.equal(startedDefault.action, "started");
    assert.equal(snapMock.calls.agentsCreate[0].config.provider, "codex/gpt-6.3-astra");
    assert.equal(snapMock.calls.agentsCreate[0].prompt, undefined);
    assert.equal(snapMock.calls.providersSnapshot.length, 1);
    assert.deepEqual(snapMock.calls.providersSnapshot[0], { cwd: env.projectDir });
    assert.equal(listModelsCalls, 0);

    // Profile with blank model resolves the same host catalog default
    const resolvedProfile = await resolveWorkerAgentConfig(
      snapMock.paseo,
      blankProfileWorker,
      env.projectDir,
    );
    assert.equal(resolvedProfile.config.provider, "codex/gpt-6.3-astra");
    assert.equal(resolvedProfile.rawProvider, "codex");

    // 2. Explicit models and pre-formatted provider/model specs are untouched and do not query listModels
    const resolvedExplicit = await resolveWorkerAgentConfig(
      snapMock.paseo,
      explicitModelWorker,
      env.projectDir,
    );
    assert.equal(resolvedExplicit.config.provider, "codex/gpt-5.4");
    assert.equal(listModelsCalls, 0);

    const resolvedPreformatted = await resolveWorkerAgentConfig(
      snapMock.paseo,
      preformattedProviderWorker,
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

    const resolvedFallback = await resolveWorkerAgentConfig(
      fallbackMock.paseo,
      defaultModelWorker,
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
      () => resolveWorkerAgentConfig(noDefaultMock.paseo, defaultModelWorker, env.projectDir),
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
      () => resolveWorkerAgentConfig(errorCatalogMock.paseo, defaultModelWorker, env.projectDir),
      /no default model for "codex" \(Codex CLI not authenticated\).*Select an explicit model/i,
    );
  } finally {
    await env.cleanup();
  }
});

test("startOrMessageWorker startOnly returns existing active tab, starts idle inline tab without prompt, and deduplicates concurrent starts", async () => {
  const env = await createTempEnv("paseo-factory-startonly-");
  try {
    recordProviderAppendPromptSupport("synth-startonly-inline", false);
    const fe = makeWorker({ slug: "fe", name: "Frontend", provider: "codex" });
    const be = makeWorker({ slug: "be", name: "Backend", provider: "synth-startonly-inline" });
    await setupProject(env, [fe, be]);

    const ws = makeWorkspace({ id: "ws_so", projectRootPath: env.projectDir });
    const existingFe = makeAgent({
      id: "agent_fe_1",
      workspaceId: "ws_so",
      status: "idle",
      workerSlug: "fe",
      workerName: "Frontend",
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
    const existingRes = await startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_so",
      workerSlug: "fe",
      startOnly: true,
      source: "ui",
    });
    assert.deepEqual(existingRes, {
      action: "existing",
      agentId: "agent_fe_1",
      workerSlug: "fe",
      workerName: "Frontend",
      workspaceId: "ws_so",
    });
    assert.equal(mock.calls.agentsSend.length, 0);
    assert.equal(mock.calls.agentsCreate.length, 0);

    // 2. Concurrent startOnly calls for an idle inline worker dedup to one create with no prompt.
    const p1 = startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_so",
      workerSlug: "be",
      startOnly: true,
      source: "ui",
    });
    const p2 = startOrMessageWorker(mock.paseo, {
      workspaceId: "ws_so",
      workerSlug: "be",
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
      workerSlug: "be",
      workerName: "Backend",
      workspaceId: "ws_so",
    });
    assert.equal(mock.calls.agentsSend.length, 0);
    assert.equal(mock.calls.agentsCreate[0].prompt, undefined);
    assert.equal(mock.calls.agentsCreate[0].metadata[WORKER_METADATA_KEY].inlineContextInjected, false);
    assert.equal(mock.calls.agentsCreate[0].metadata[WORKER_METADATA_KEY].pendingInlineContext, true);
  } finally {
    clearAllPendingInlineContextState();
    await env.cleanup();
  }
});

test("metadata identifies an active Worker and exact handles take priority over display names", () => {
  const alias = makeWorker({ slug: "alias", name: "Review" });
  const exact = makeWorker({ slug: "review", name: "Quality Worker" });
  const assigned = [alias, exact].map((worker) => ({ worker }));
  assert.equal(findWorkerByHandle(assigned, "@review").worker, exact);
  assert.equal(findGlobalWorkerByHandle([alias, exact], "@review"), exact);
  assert.equal(findWorkerByHandle(assigned, "Quality Worker").worker, exact);
  const labels = { [WORKER_LABEL_KEY]: "alias" };
  assert.equal(extractAgentWorkerSlug({ labels }), "alias");
  assert.equal(extractAgentWorkerSlug(makeAgent({ labels, workerSlug: "review" })), "review");
});

test("starts reject mismatched snapshots and unregistered projects before creating an agent", async () => {
  const env = await createTempEnv();
  try {
    await setupProject(env, [makeWorker()]);
    const ws = makeWorkspace({ projectRootPath: env.projectDir });
    const mock = createMockPaseo({ workspaces: [ws], projects: [ws] });
    const workforce = await listWorkspaceWorkforce(mock.paseo, ws.id);
    const input = { workforce, workspaceId: ws.id, workerSlug: "frontenddev", startOnly: true };
    await assert.rejects(
      startOrMessageWorker(mock.paseo, { ...input, workspaceId: "different" }),
      /does not match the requested workspace/,
    );
    await assert.rejects(
      startOrMessageWorker(mock.paseo, { ...input, workforce: { ...workforce, projectPath: env.root } }),
      /does not match the workspace project/,
    );
    const unbound = createMockPaseo({ workspaces: [ws], projects: [] });
    await assert.rejects(startOrMessageWorker(unbound.paseo, input), /not bound/);
    assert.equal(mock.calls.agentsCreate.length + unbound.calls.agentsCreate.length, 0);
  } finally {
    await env.cleanup();
  }
});

test("pending first-turn context requires a bound workspace and a current exact assignment", async () => {
  const env = await createTempEnv();
  try {
    const removed = makeWorker({ slug: "review", name: "Reviewer" });
    const alias = makeWorker({ slug: "other", name: "Review" });
    await setupProject(env, [removed, alias], { other: {} });
    const ws = makeWorkspace({ projectRootPath: env.projectDir });
    const mock = createMockPaseo({ workspaces: [ws], projects: [ws] });
    for (const workerSlug of ["review", "ghost"]) {
      const agent = makeHookAgent({
        id: "pending-" + workerSlug,
        metadata: { [WORKER_METADATA_KEY]: { workerSlug, pendingInlineContext: true } },
      });
      assert.equal(await deliverPendingInlineContextOnFirstTurn(mock.paseo, agent, null), false);
    }
    assert.equal(mock.calls.agentsSend.length, 0);
    const unbound = createMockPaseo({ workspaces: [ws], projects: [] });
    const agent = makeHookAgent({
      metadata: { [WORKER_METADATA_KEY]: { workerSlug: "other", pendingInlineContext: true } },
    });
    assert.equal(await deliverPendingInlineContextOnFirstTurn(unbound.paseo, agent, null), false);
    assert.equal(unbound.calls.agentsSend.length, 0);
  } finally {
    clearAllPendingInlineContextState();
    await env.cleanup();
  }
});
