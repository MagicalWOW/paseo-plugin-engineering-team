import assert from "node:assert/strict";
import test from "node:test";
import contribute from "../index.server.ts";
import { saveWorker, writeProjectWorkforce } from "../server/storage.ts";
import { INITIAL_WORKER_METADATA_KEY, WORKER_METADATA_KEY } from "../shared/types.ts";
import {
  createMockPaseo,
  createMockPluginServer,
  createTempEnv,
  makeWorker,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

const selection = { workerSlug: "review", projectId: "prj_demo" };

async function setup(t) {
  const env = await createTempEnv();
  const server = createMockPluginServer();
  const cleanup = contribute(server);
  t.after(async () => {
    cleanup();
    await env.cleanup();
  });

  const cwd = env.projectDir;
  await saveWorker(
    makeWorker({
      slug: "review",
      name: "Reviewer",
      goal: "Check keyboard access.",
      provider: "codex",
      model: "gpt-5.4",
      modeId: "read-only",
      thinkingOptionId: "high",
      providerOptions: { fast_mode: true },
    }),
  );
  await saveWorker(makeWorker({ slug: "design", name: "Designer" }));
  await writeProjectWorkforce(cwd, {
    version: 1,
    workers: { review: {}, design: {} },
  });

  const ws = makeWorkspace({ projectRootPath: cwd });
  const { paseo } = createMockPaseo({ workspaces: [ws], projects: [ws] });
  const invoke = (name, payload) => server.invokeHook(name, payload, { paseo, signal: t.signal });
  const initialAgent = {
    config: {
      cwd,
      provider: "claude",
      model: "old-model",
      modeId: "plan",
      thinkingOptionId: "medium",
      providerOptions: { effort: "high" },
    },
    metadata: { other: "keep" },
    labels: {},
    initialPrompt: "Review this draft",
  };
  async function createWorkspace(value, agent = initialAgent) {
    const requestMetadata = { other: "keep" };
    if (value !== undefined) requestMetadata[INITIAL_WORKER_METADATA_KEY] = value;
    const request = {
      source: { kind: "directory", projectId: ws.projectId, path: cwd },
      metadata: requestMetadata,
      ...(agent ? { agent } : {}),
    };
    const result = await invoke("workspace.create.before", { request });
    const metadata = result?.metadata ?? request.metadata;
    assert.equal(metadata.other, "keep");
    await invoke("workspace.create.after", {
      workspace: {
        id: ws.id,
        projectId: ws.projectId,
        cwd,
        name: ws.title,
        archivedAt: null,
        untrusted: false,
        metadata,
      },
    });
    return metadata;
  }

  // Paseo launches the original agent payload, even if workspace.create.before returned another.
  async function createAgent(agent = initialAgent) {
    const request = { workspaceId: ws.id, config: agent.config, metadata: agent.metadata };
    return (await invoke("agent.create.before", { request: structuredClone(request) })) ?? request;
  }
  return { cwd, invoke, createWorkspace, createAgent, initialAgent };
}

test("New workspace applies the selected Worker to the first chat only", async (t) => {
  const { cwd, invoke, createWorkspace, createAgent, initialAgent } = await setup(t);
  await createWorkspace(selection);
  const [first, concurrent] = await Promise.all([createAgent(), createAgent()]);
  assert.deepEqual(concurrent.metadata, initialAgent.metadata);
  const { workspaceId, config, metadata } = first;
  assert.equal(config.cwd, cwd);
  assert.equal(config.provider, "codex");
  assert.equal(config.model, "gpt-5.4");
  assert.equal(config.modeId, "read-only");
  assert.equal(config.thinkingOptionId, "high");
  assert.deepEqual(config.providerOptions, { fast_mode: true });
  assert.equal(metadata.other, "keep");
  assert.equal(metadata[WORKER_METADATA_KEY].projectId, selection.projectId);
  assert.equal(metadata[WORKER_METADATA_KEY].workerSlug, "review");
  assert.equal(metadata[WORKER_METADATA_KEY].workerName, "Reviewer");

  const agent = {
    id: "first",
    workspaceId,
    cwd,
    provider: config.provider,
    title: config.title ?? null,
    metadata,
    background: false,
    parentAgentId: null,
  };
  const opened = await invoke("agent.open.before", {
    request: {
      agentId: agent.id,
      workspaceId,
      cwd,
      provider: agent.provider,
      title: agent.title,
      metadata,
      reason: "create",
      purpose: "interactive",
      background: false,
      labels: {},
      capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
      tools: [],
      env: {},
      mcpServers: {},
    },
  });
  const prompt = opened.appendSystemPrompt.join("\n");
  assert.equal(prompt.match(/Worker Role: Reviewer/g)?.length, 1);
  assert.match(prompt, /Check keyboard access\./);
  await invoke("agent.create.after", { agent });
  const later = await createAgent();
  assert.deepEqual(later.config, initialAgent.config);
  assert.deepEqual(later.metadata, initialAgent.metadata);
});

test("An explicit agent selection wins and consumes the workspace selection", async (t) => {
  const { createWorkspace, createAgent, initialAgent } = await setup(t);
  const explicit = {
    ...initialAgent,
    metadata: { [WORKER_METADATA_KEY]: { workerSlug: "design" } },
  };
  await createWorkspace(selection, explicit);
  const first = await createAgent(explicit);
  assert.equal(first.metadata[WORKER_METADATA_KEY].workerSlug, "design");
  assert.deepEqual((await createAgent()).metadata, initialAgent.metadata);
});

test("None and terminal-only workspaces leave future chats unchanged", async (t) => {
  const { createWorkspace, createAgent, initialAgent } = await setup(t);
  await createWorkspace(null);
  const afterNull = await createAgent();
  assert.deepEqual(afterNull.config, initialAgent.config);
  assert.deepEqual(afterNull.metadata, initialAgent.metadata);

  await createWorkspace(undefined);
  const afterOmitted = await createAgent();
  assert.deepEqual(afterOmitted.config, initialAgent.config);
  assert.deepEqual(afterOmitted.metadata, initialAgent.metadata);

  const metadata = await createWorkspace(selection, null);
  assert.equal(metadata[INITIAL_WORKER_METADATA_KEY], undefined);
  const afterTerminalOnly = await createAgent();
  assert.deepEqual(afterTerminalOnly.config, initialAgent.config);
  assert.deepEqual(afterTerminalOnly.metadata, initialAgent.metadata);
});

test("Invalid, stale and newly unassigned workspace selections cannot launch", async (t) => {
  const { cwd, createWorkspace, createAgent } = await setup(t);
  await assert.rejects(createWorkspace({ workerSlug: 7 }), /invalid|selection/i);
  await createWorkspace({ ...selection, projectId: "different" });
  await assert.rejects(createAgent(), /project/i);
  await createWorkspace(selection);
  await writeProjectWorkforce(cwd, { version: 1, workers: { design: {} } });
  await assert.rejects(createAgent(), /not assigned/i);
  assert.equal((await createAgent()).metadata[WORKER_METADATA_KEY], undefined);
});
