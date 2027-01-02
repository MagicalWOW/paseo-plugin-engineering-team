import assert from "node:assert/strict";
import test from "node:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createFactoryTools } from "../server/tools.ts";
import { saveWorker, writeProjectWorkforce } from "../server/storage.ts";
import {
  createMockPaseo,
  createTempEnv,
  makeAgent,
  makeToolContext,
  makeWorker,
  makeWorkspace,
} from "./helpers/mock-paseo.mjs";

test("factory_call requires the destination identity on both rosters, including forceNew", async () => {
  const env = await createTempEnv();
  try {
    const other = path.join(env.root, "other");
    const worktree = path.join(env.root, "worktree");
    await mkdir(other);
    await mkdir(worktree);
    await saveWorker(makeWorker({ slug: "review", name: "Local Reviewer" }));
    await saveWorker(makeWorker({ slug: "external", name: "Review" }));
    await writeProjectWorkforce(env.projectDir, { version: 1, workers: { review: {} } });
    await writeProjectWorkforce(other, { version: 1, workers: { external: {} } });
    const { paseo, calls } = createMockPaseo({
      projects: [
        { projectId: "prj_demo", projectRootPath: env.projectDir },
        { projectId: "other", projectRootPath: other },
      ],
      workspaces: [
        makeWorkspace({ id: "home", projectRootPath: env.projectDir }),
        makeWorkspace({ id: "tree", projectRootPath: env.projectDir, workspaceDirectory: worktree }),
        makeWorkspace({ id: "remote", projectId: "other", projectRootPath: other }),
      ],
      agents: [makeAgent({ id: "active", workspaceId: "remote", workerSlug: "external" })],
    });
    const call = createFactoryTools().find((tool) => tool.name === "factory_call");
    const ctx = makeToolContext(paseo, { workspaceId: "home", cwd: env.projectDir });
    const input = { workspaceId: "remote", worker: "Review", message: "Please review" };
    for (const forceNew of [false, true]) {
      const denied = await call.execute({ ...input, forceNew }, ctx);
      assert.equal(denied.isError, true);
      assert.match(denied.text, /assigned to both/);
    }
    const local = { ...input, workspaceId: "tree", worker: "@review" };
    for (const workspaceId of [null, "missing"]) {
      const unknown = makeToolContext(paseo, { workspaceId, cwd: env.projectDir });
      assert.equal((await call.execute(local, unknown)).isError, true);
    }
    assert.equal((await call.execute({ ...input, worker: "Local Reviewer" }, ctx)).isError, true);
    assert.equal(calls.agentsCreate.length, 0);
    assert.equal(calls.agentsSend.length, 0);

    const allowed = await call.execute(local, ctx);
    assert.match(allowed.text, /Started Local Reviewer/);
    assert.equal(calls.agentsCreate.length, 1);

    await writeProjectWorkforce(other, { version: 1, workers: { review: {} } });
    const shared = await call.execute({ ...input, worker: "@review" }, ctx);
    assert.match(shared.text, /Started Local Reviewer/);
    assert.equal(calls.agentsCreate.length, 2);
  } finally {
    await env.cleanup();
  }
});

test("factory_call cannot borrow a roster through cwd or an unregistered workspace", async () => {
  const env = await createTempEnv();
  try {
    await saveWorker(makeWorker({ slug: "review", name: "Reviewer" }));
    await writeProjectWorkforce(env.projectDir, { version: 1, workers: { review: {} } });
    const home = makeWorkspace({ id: "home", projectRootPath: env.projectDir });
    const { paseo, calls } = createMockPaseo({
      projects: [home],
      agents: [makeAgent({ id: "active", workspaceId: "stale", workerSlug: "review" })],
      workspaces: [
        home,
        { ...home, id: "stale", projectId: "removed" },
        { ...home, id: "orphan", projectId: null, projectRootPath: null, workspaceDirectory: null },
      ],
    });
    const call = createFactoryTools().find((tool) => tool.name === "factory_call");
    const input = { worker: "@review", message: "Review", forceNew: true };
    const ctx = makeToolContext(paseo, { workspaceId: home.id, cwd: env.projectDir });
    const active = await call.execute({ ...input, workspaceId: "stale", forceNew: false }, ctx);
    assert.equal(active.isError, true);
    for (const workspaceId of ["stale", "orphan", "missing"]) {
      const unknown = makeToolContext(paseo, { workspaceId, cwd: env.projectDir });
      assert.equal((await call.execute(input, unknown)).isError, true);
      assert.equal((await call.execute({ ...input, workspaceId: home.id }, unknown)).isError, true);
      assert.equal((await call.execute({ ...input, workspaceId }, ctx)).isError, true);
    }
    assert.equal(calls.agentsCreate.length, 0);
    assert.equal(calls.agentsSend.length, 0);
  } finally {
    await env.cleanup();
  }
});
