import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../../scripts/factory.mjs";
import {
  WORKER_LABEL_KEY,
  WORKER_METADATA_KEY,
  WORKER_NAME_LABEL_KEY,
  WORKER_TEAMS_LABEL_KEY,
  slugify,
} from "../../shared/types.ts";
import { invalidateWorkersCache } from "../../server/storage.ts";

export function makeWorker(overrides = {}) {
  return {
    slug: "frontenddev",
    name: "FrontendDev",
    teams: ["UX"],
    goal: "Build UI.",
    jobDescription: "Own frontend.",
    successCriteria: "",
    whenToCall: "UI work.",
    whatNotToDo: "",
    modelConfigMode: "custom",
    agentProfileId: "",
    provider: "codex",
    model: "gpt-5.4",
    modeId: "",
    thinkingOptionId: "",
    providerOptions: {},
    ...overrides,
    ...(overrides.teams ? { teams: [...overrides.teams] } : {}),
    ...(overrides.providerOptions
      ? { providerOptions: { ...overrides.providerOptions } }
      : {}),
  };
}

export function makeWorkspace(overrides = {}) {
  const projectRootPath = overrides.projectRootPath ?? "/tmp/demo-project";
  return {
    id: "ws_demo",
    name: "demo-ws",
    title: "demo-ws",
    projectId: "prj_demo",
    projectDisplayName: "demo-project",
    projectCustomName: null,
    projectRootPath,
    workspaceDirectory: overrides.workspaceDirectory ?? projectRootPath,
    ...overrides,
  };
}

export function makeAgent(overrides = {}) {
  const {
    workerSlug,
    workerName,
    workerTeams,
    inlineContextInjected,
    labels: inputLabels,
    metadata: inputMetadata,
    ...rest
  } = overrides;

  const labels = { ...(inputLabels ?? {}) };
  const metadata = { ...(inputMetadata ?? {}) };

  if (workerSlug) {
    const slug = slugify(workerSlug);
    const name = workerName ?? rest.title ?? workerSlug;
    const teams = workerTeams ? [...workerTeams] : [];
    if (!(WORKER_LABEL_KEY in labels)) {
      labels[WORKER_LABEL_KEY] = slug;
    }
    if (!(WORKER_NAME_LABEL_KEY in labels)) {
      labels[WORKER_NAME_LABEL_KEY] = name;
    }
    if (teams.length > 0 && !(WORKER_TEAMS_LABEL_KEY in labels)) {
      labels[WORKER_TEAMS_LABEL_KEY] = teams.map((g) => slugify(g)).filter(Boolean).join(",");
    }
    if (!(WORKER_METADATA_KEY in metadata)) {
      metadata[WORKER_METADATA_KEY] = {
        workerSlug: slug,
        workerName: name,
        teams,
        ...(inlineContextInjected !== undefined ? { inlineContextInjected } : {}),
      };
    }
  }

  return {
    id: "agent_1",
    workspaceId: "ws_demo",
    title: workerName ?? "FrontendDev",
    status: "idle",
    provider: "codex",
    model: "gpt-5.4",
    archivedAt: null,
    background: false,
    internal: false,
    labels,
    metadata,
    ...rest,
  };
}

export function makeHookAgent(overrides = {}) {
  return {
    id: "agent_caller",
    workspaceId: "ws_demo",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp/demo-project",
    title: "Main Tab",
    background: false,
    metadata: {},
    ...overrides,
  };
}

export async function createTempEnv(prefix = "factory-test-") {
  const rawRoot = await mkdtemp(path.join(tmpdir(), prefix));
  const root = await realpath(rawRoot);
  const workersDir = path.join(root, "workers");
  const projectDir = path.join(root, "project");
  await mkdir(workersDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const prevEnv = process.env.PASEO_FACTORY_DIR;
  const prevDataDir = process.env.PASEO_FACTORY_DATA_DIR;
  const dataDir = path.join(root, "plugin-data");
  await mkdir(dataDir, { recursive: true });
  process.env.PASEO_FACTORY_DIR = workersDir;
  process.env.PASEO_FACTORY_DATA_DIR = dataDir;
  invalidateWorkersCache();

  return {
    root,
    workersDir,
    projectDir,
    dataDir,
    async cleanup() {
      if (prevEnv === undefined) {
        delete process.env.PASEO_FACTORY_DIR;
      } else {
        process.env.PASEO_FACTORY_DIR = prevEnv;
      }
      if (prevDataDir === undefined) {
        delete process.env.PASEO_FACTORY_DATA_DIR;
      } else {
        process.env.PASEO_FACTORY_DATA_DIR = prevDataDir;
      }
      invalidateWorkersCache();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function makeToolContext(paseo, agentOverrides = {}) {
  return {
    paseo,
    agent: makeHookAgent(agentOverrides),
    notifications: {},
    signal: new AbortController().signal,
  };
}

export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function withIsolatedTempDir(prefix, fn) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const paseoHome = path.join(root, "paseo-home");
  const workersDir = path.join(paseoHome, "factory", "workers");
  const projectDir = path.join(root, "project");
  await Promise.all([
    mkdir(workersDir, { recursive: true }),
    mkdir(projectDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, paseoHome, workersDir, projectDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export function invokeCli(argv, { workersDir, cwd, env } = {}) {
  let stdout = "";
  let stderr = "";
  const code = runCli(argv, {
    workersDir,
    cwd,
    env: env ?? {},
    stdout: {
      write(chunk) {
        stdout += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk);
      },
    },
  });
  return { code, stdout, stderr };
}

export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 2 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function captureConsoleErrors(fn) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  try {
    const result = await fn();
    return { result, errors };
  } finally {
    console.error = original;
  }
}

export function createMockPaseo(options = {}) {
  const workspacesList = Array.isArray(options.workspaces)
    ? [...options.workspaces]
    : options.workspaces instanceof Map
      ? [...options.workspaces.values()]
      : [];
  const workspacesById = new Map(workspacesList.map((ws) => [ws.id, ws]));
  const workspacePages = options.workspacePages ?? null;
  const projects = options.projects ? [...options.projects] : [];
  const agents = options.agents ? [...options.agents] : [];
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const agentPages = options.agentPages ?? null;
  const agentProfiles = options.agentProfiles ? [...options.agentProfiles] : [];
  const providerSnapshot = options.providerSnapshot ? [...options.providerSnapshot] : [];
  const timelines = new Map(
    options.timelines instanceof Map
      ? options.timelines.entries()
      : Object.entries(options.timelines ?? {}),
  );

  let createCounter = 0;
  let workspacePageCursorIdx = 0;
  let agentPageCursorIdx = 0;

  const calls = {
    workspacesRefresh: [],
    workspacesList: [],
    projectsList: [],
    agentsList: [],
    agentsCreate: [],
    standaloneAgentsCreate: [],
    agentRuns: [],
    agentsArchive: [],
    agentsSend: [],
    agentsSetMetadata: [],
    agentsRefresh: [],
    timelineRefetch: [],
    timelineAppend: [],
    configGet: [],
    providersSnapshot: [],
  };

  function resolvePage(pages, params, cursorIdxFallback) {
    const cursor = params?.page?.cursor;
    if (cursor !== undefined) {
      const parsedIdx = Number(cursor);
      if (Number.isInteger(parsedIdx) && parsedIdx >= 0 && parsedIdx < pages.length) {
        return pages[parsedIdx];
      }
      const byCursorMatch = pages.find((p) => p.cursor === cursor);
      if (byCursorMatch) return byCursorMatch;
    }
    return pages[Math.min(cursorIdxFallback, pages.length - 1)] ?? {
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null },
    };
  }

  const paseo = {
    workspaces: {
      ref(workspaceId) {
        return {
          async refresh() {
            calls.workspacesRefresh.push({ workspaceId });
            if (options.onWorkspaceRefresh) {
              return options.onWorkspaceRefresh(workspaceId, workspacesById.get(workspaceId) ?? null);
            }
            const ws = workspacesById.get(workspaceId);
            if (!ws) {
              throw new Error(`Workspace not found: ${workspaceId}`);
            }
            return ws;
          },
          agents: {
            async create(payload) {
              calls.agentsCreate.push({ workspaceId, ...payload });
              if (options.onAgentCreate) {
                return options.onAgentCreate(workspaceId, payload);
              }
              createCounter += 1;
              return {
                id: `agent_created_${createCounter}`,
                workspaceId,
                title: payload.title ?? null,
                labels: payload.labels ?? {},
                metadata: payload.metadata ?? {},
              };
            },
          },
        };
      },
      async list(params) {
        calls.workspacesList.push(params ?? {});
        if (options.onWorkspacesList) {
          return options.onWorkspacesList(params);
        }
        if (workspacePages) {
          const page = resolvePage(workspacePages, params, workspacePageCursorIdx);
          workspacePageCursorIdx += 1;
          return {
            entries: page.entries,
            pageInfo: page.pageInfo ?? { hasMore: false, nextCursor: null },
          };
        }
        return {
          entries: workspacesList,
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    projects: {
      async list(params) {
        calls.projectsList.push(params ?? {});
        if (options.onProjectsList) {
          return options.onProjectsList(params);
        }
        return { projects };
      },
    },
    agents: {
      async create(payload) {
        calls.standaloneAgentsCreate.push(payload);
        if (options.onStandaloneAgentCreate) {
          return options.onStandaloneAgentCreate(payload);
        }
        createCounter += 1;
        const id = `dream_helper_${createCounter}`;
        return {
          id,
          cwd: payload.cwd,
          metadata: payload.metadata ?? {},
          async run(prompt, runOptions) {
            calls.agentRuns.push({ agentId: id, prompt, options: runOptions, payload });
            if (options.onAgentRun) {
              return options.onAgentRun(id, prompt, runOptions, payload);
            }
            return { status: "idle", lastMessage: "{}" };
          },
        };
      },
      async list(params) {
        calls.agentsList.push(params ?? {});
        if (options.onAgentsList) {
          return options.onAgentsList(params);
        }
        if (agentPages) {
          const page = resolvePage(agentPages, params, agentPageCursorIdx);
          agentPageCursorIdx += 1;
          return {
            entries: page.entries.map((item) => ("agent" in item ? item : { agent: item })),
            pageInfo: page.pageInfo ?? { hasMore: false, nextCursor: null },
          };
        }
        const filterWs = params?.filter?.workspaceId;
        const filtered = filterWs
          ? agents.filter((agent) => !agent.workspaceId || agent.workspaceId === filterWs)
          : agents;
        return {
          entries: filtered.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(agentId) {
        return {
          async send(text, sendOptions) {
            calls.agentsSend.push({ agentId, text, options: sendOptions });
            if (options.onAgentSend) {
              return options.onAgentSend(agentId, text, sendOptions);
            }
          },
          async setMetadata(metadata) {
            calls.agentsSetMetadata.push({ agentId, metadata });
            const existing = agentsById.get(agentId);
            if (existing && metadata && typeof metadata === "object") {
              existing.metadata = { ...(existing.metadata ?? {}), ...metadata };
            }
            if (options.onAgentSetMetadata) {
              return options.onAgentSetMetadata(agentId, metadata);
            }
          },
          async archive() {
            calls.agentsArchive.push({ agentId });
            if (options.onAgentArchive) {
              return options.onAgentArchive(agentId);
            }
          },
          async refresh() {
            calls.agentsRefresh.push({ agentId });
            if (options.onAgentRefresh) {
              return options.onAgentRefresh(agentId, agentsById.get(agentId) ?? null);
            }
            const agent = agentsById.get(agentId);
            if (!agent) {
              throw new Error(`Agent not found: ${agentId}`);
            }
            return { agent };
          },
          timeline: {
            async refetch(refetchParams) {
              calls.timelineRefetch.push({ agentId, params: refetchParams });
              if (options.onTimelineRefetch) {
                return options.onTimelineRefetch(agentId, refetchParams);
              }
              return { entries: timelines.get(agentId) ?? [] };
            },
            async append(entry) {
              calls.timelineAppend.push({ agentId, entry });
              if (options.onTimelineAppend) {
                return options.onTimelineAppend(agentId, entry);
              }
            },
          },
        };
      },
    },
    config: {
      async get() {
        calls.configGet.push({});
        if (options.onConfigGet) {
          return options.onConfigGet();
        }
        return { config: { agentProfiles } };
      },
    },
    providers: {
      async snapshot(params) {
        calls.providersSnapshot.push(params ?? {});
        if (options.onProvidersSnapshot) {
          return options.onProvidersSnapshot(params);
        }
        return { entries: providerSnapshot };
      },
    },
  };

  return { paseo, calls };
}

export function createMockPluginServer() {
  const rpcHandlers = new Map();
  const hooks = new Map();

  return {
    handle(contract, handler) {
      rpcHandlers.set(contract.name, { contract, handler });
    },
    addHook(name, handler) {
      let list = hooks.get(name);
      if (!list) {
        list = [];
        hooks.set(name, list);
      }
      list.push(handler);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        const current = hooks.get(name);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx !== -1) current.splice(idx, 1);
      };
    },
    async invokeRpc(contract, input, context = {}) {
      const entry = rpcHandlers.get(contract.name);
      if (!entry) {
        throw new Error(`No handler registered for RPC "${contract.name}"`);
      }
      return entry.handler(input, context);
    },
    async invokeHook(name, payload, context = {}) {
      const list = [...(hooks.get(name) ?? [])];
      let lastResult = undefined;
      for (const handler of list) {
        const result = await handler(payload, context);
        if (result !== undefined) {
          lastResult = result;
        }
      }
      return lastResult;
    },
    subscribe(contract, input, context = {}) {
      const entry = rpcHandlers.get(contract.name);
      if (!entry) {
        throw new Error(`No handler registered for subscription "${contract.name}"`);
      }
      return entry.handler(input, context);
    },
    hookCount(name) {
      if (name !== undefined) {
        return (hooks.get(name) ?? []).length;
      }
      let total = 0;
      for (const list of hooks.values()) {
        total += list.length;
      }
      return total;
    },
    rpcNames() {
      return [...rpcHandlers.keys()];
    },
  };
}
