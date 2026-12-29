import assert from "node:assert/strict";
import test from "node:test";
import contribute from "../index.server.ts";
import { saveEngineer, writeProjectTeam } from "../server/storage.ts";
import { ENGINEER_METADATA_KEY, INITIAL_ENGINEER_METADATA_KEY } from "../shared/types.ts";
import {
  createMockPaseo, createMockPluginServer, createTempEnv, makeEngineer, makeWorkspace,
} from "./helpers/mock-paseo.mjs";

const selection = { engineerSlug: "review", projectId: "prj_demo" };

async function setup(t) {
  const env = await createTempEnv();
  const server = createMockPluginServer();
  const cleanup = contribute(server);
  t.after(async () => {
    cleanup();
    await env.cleanup();
  });

  const cwd = env.projectDir;
  await saveEngineer(makeEngineer({
    slug: "review", name: "Reviewer", provider: "codex", model: "gpt-5.4",
    modeId: "read-only", thinkingOptionId: "high", providerOptions: { fast_mode: true },
  }));
  await saveEngineer(makeEngineer({ slug: "design", name: "Designer" }));
  await writeProjectTeam(cwd, {
    version: 1, engineers: { review: { instructions: "Check keyboard access." }, design: {} },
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
    metadata: { other: "keep" }, labels: {}, initialPrompt: "Review this draft",
  };
  async function createWorkspace(value, agent = initialAgent) {
    const requestMetadata = { other: "keep" };
    if (value !== undefined) requestMetadata[INITIAL_ENGINEER_METADATA_KEY] = value;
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
        id: ws.id, projectId: ws.projectId, cwd, name: ws.title, archivedAt: null,
        untrusted: false, metadata,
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

test("New workspace applies the selected Engineer to the first chat only", async (t) => {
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
  assert.equal(metadata[ENGINEER_METADATA_KEY].projectId, selection.projectId);
  assert.equal(metadata[ENGINEER_METADATA_KEY].engineerSlug, "review");
  assert.equal(metadata[ENGINEER_METADATA_KEY].engineerName, "Reviewer");

  const agent = {
    id: "first", workspaceId, cwd, provider: config.provider, title: config.title ?? null,
    metadata, background: false, parentAgentId: null,
  };
  const opened = await invoke("agent.open.before", {
    request: {
      agentId: agent.id, workspaceId, cwd, provider: agent.provider, title: agent.title,
      metadata, reason: "create", purpose: "interactive", background: false, labels: {},
      capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
      tools: [], env: {}, mcpServers: {},
    },
  });
  const prompt = opened.appendSystemPrompt.join("\n");
  assert.equal(prompt.match(/Engineer Role: Reviewer/g)?.length, 1);
  assert.match(prompt, /Check keyboard access\./);
  await invoke("agent.create.after", { agent });
  const later = await createAgent();
  assert.deepEqual(later.config, initialAgent.config);
  assert.deepEqual(later.metadata, initialAgent.metadata);
});

test("An explicit agent selection wins and consumes the workspace selection", async (t) => {
  const { createWorkspace, createAgent, initialAgent } = await setup(t);
  const explicit = { ...initialAgent, metadata: { [ENGINEER_METADATA_KEY]: { engineerSlug: "design" } } };
  await createWorkspace(selection, explicit);
  const first = await createAgent(explicit);
  assert.equal(first.metadata[ENGINEER_METADATA_KEY].engineerSlug, "design");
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
  assert.equal(metadata[INITIAL_ENGINEER_METADATA_KEY], undefined);
  const afterTerminalOnly = await createAgent();
  assert.deepEqual(afterTerminalOnly.config, initialAgent.config);
  assert.deepEqual(afterTerminalOnly.metadata, initialAgent.metadata);
});

test("Invalid, stale and newly unassigned workspace selections cannot launch", async (t) => {
  const { cwd, createWorkspace, createAgent } = await setup(t);
  await assert.rejects(createWorkspace({ engineerSlug: 7 }), /invalid|selection/i);
  await createWorkspace({ ...selection, projectId: "different" });
  await assert.rejects(createAgent(), /project/i);
  await createWorkspace(selection);
  await writeProjectTeam(cwd, { version: 1, engineers: { design: {} } });
  await assert.rejects(createAgent(), /not assigned/i);
  assert.equal((await createAgent()).metadata[ENGINEER_METADATA_KEY], undefined);
});
