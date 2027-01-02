import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import {
  WORKER_METADATA_KEY,
  WorkerAgentMetadataSchema,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isProjectMemoryEnabled,
  slugify,
} from "./shared/types";
import {
  contextDriftRpc,
  deleteWorkerRpc,
  dispatchTargetRpc,
  dreamSettingsGetRpc,
  dreamSettingsSaveRpc,
  dreamStartRpc,
  factoryChangedSubscription,
  getProjectWorkforceRpc,
  journalGetRpc,
  journalListRpc,
  journalUndoRpc,
  knowledgeDeleteRpc,
  knowledgeListRpc,
  knowledgeReadRpc,
  knowledgeWriteRpc,
  learnRpc,
  listProjectSummariesRpc,
  listWorkersRpc,
  listWorkspaceWorkforceRpc,
  messageTeamRpc,
  previewRoleContextRpc,
  saveProjectWorkforceRpc,
  saveWorkerRpc,
  startOrMessageWorkerRpc,
} from "./shared/rpc";
import {
  checkAgentContextDrift,
  recordAgentContextFingerprint,
  removeAgentContextFingerprint,
  resolveWorkerContext,
} from "./server/context-resolver";
import {
  cancelAllActiveDreams,
  cancelDreamsForTarget,
  cancelDreamsForWorker,
  cancelGlobalDreamsForMutedProject,
  ensureDreamRecovered,
  flushAbandonedDreamHelpers,
  getDreamSettings,
  getDreamStateForTarget,
  maybeQueueAutomaticDreamsAfterTurn,
  saveDreamSettings,
  startManualDream,
} from "./server/dreaming";
import { initialSessionConfig, registerInitialWorker } from "./server/initial-worker";
import {
  clearAllTurnBaselines,
  deleteKnowledgeFileUi,
  dropTargetBaseline,
  dropTargetBaselinesForWorker,
  ensureJournalRecovered,
  getJournalEntry,
  listJournalEntries,
  observeTurnAfterForTargets,
  observeTurnBeforeForTargets,
  pruneAgentTurns,
  undoJournalEntry,
  writeKnowledgeFileUi,
} from "./server/journal";
import {
  buildBoundKnowledgeTarget,
  extractAgentWorkerMetadata,
  extractAgentWorkerSlug,
  isDreamAgent,
  listKnowledgeItemsForTarget,
  readKnowledgeFileWithRevision,
  resolveAssignedAgentFromContext,
  resolveKnowledgeTarget,
  type ResolvedKnowledgeTarget,
} from "./server/knowledge";
import { handleTurnMentions } from "./server/mentions";
import {
  clearAllPendingInlineContextState,
  clearPendingInlineContextAgent,
  deliverPendingInlineContextOnFirstTurn,
  dispatchTarget,
  listWorkspaceWorkforce,
  markInlineContextDelivered,
  messageTeam,
  previewRoleContext,
  recordProviderAppendPromptSupport,
  resolveBoundWorkforce,
  resolveWorkerAgentConfig,
  startOrMessageWorker,
} from "./server/orchestrator";
import { resolveBoundProjectPath, resolveBoundWorkspace } from "./server/project-binding";
import { listProjectSummaries } from "./server/project-summaries";
import { triggerLearnInAgent } from "./server/skills";
import {
  deleteWorker,
  emitFactoryChange,
  getWorker,
  getWorkersDir,
  listWorkers,
  onFactoryChange,
  readProjectWorkforce,
  saveWorker,
  startWatchingWorkersDir,
  writeProjectWorkforce,
} from "./server/storage";
import { createFactoryTools } from "./server/tools";

type PaseoApi = PluginHandlerContext["paseo"];

const LIFECYCLE_CHANGE_DEBOUNCE_MS = 150;

async function requireAssignedWorker(
  paseo: PaseoApi,
  workspaceId: string | null,
  slug: string,
  expectedProjectId?: string,
) {
  if (!workspaceId) {
    throw new Error("A project workspace is required to start a Worker.");
  }
  const bound = await resolveBoundWorkspace(paseo, workspaceId);
  if (expectedProjectId && bound.projectId !== expectedProjectId) {
    throw new Error("The selected Worker belongs to a different project.");
  }
  const [workforce, worker] = await Promise.all([
    readProjectWorkforce(bound.projectPath, bound.projectRootPath),
    getWorker(slug),
  ]);
  if (workforce.parseError || !worker || !Object.hasOwn(workforce.config.workers, worker.slug)) {
    throw new Error(`Worker "@${slug}" is not assigned to this project or is unavailable.`);
  }
  return worker;
}

async function resolveEnabledMemoryTargetsForTurn(
  paseo: PaseoApi,
  agent: PluginHookAgent,
): Promise<{
  targets: ResolvedKnowledgeTarget[];
  boundProjectPath: string | null;
}> {
  if (agent.background || isDreamAgent(agent) || !agent.workspaceId) {
    return { targets: [], boundProjectPath: null };
  }
  const resolved = await resolveAssignedAgentFromContext(paseo, agent).catch(() => null);
  if (!resolved) return { targets: [], boundProjectPath: null };

  const { worker, assignment, bound } = resolved;
  const targets: ResolvedKnowledgeTarget[] = [];
  if (isProjectMemoryEnabled(assignment)) {
    targets.push(
      buildBoundKnowledgeTarget({
        scope: "project",
        projectPath: bound.projectPath,
        workerSlug: worker.slug,
        worker,
        assignment,
        projectRootPath: bound.projectRootPath,
        projectName: bound.projectName,
      }),
    );
  }
  if (isGlobalMemoryEnabled(worker) && isGlobalMemoryIncluded(assignment)) {
    targets.push(
      buildBoundKnowledgeTarget({
        scope: "global",
        workerSlug: worker.slug,
        worker,
      }),
    );
  }

  return { targets, boundProjectPath: bound.projectPath };
}

export default function contribute(server: PluginServerContext) {
  const stopWatching = startWatchingWorkersDir();
  const factoryTools = createFactoryTools();

  void ensureJournalRecovered().catch((error) => {
    console.error("[factory] Failed to recover pending journal batches on startup:", error);
  });
  void ensureDreamRecovered().catch((error) => {
    console.error("[factory] Failed to recover abandoned dream jobs on startup:", error);
  });

  let lifecycleDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingLifecycleWorkspaceId: string | undefined;

  function scheduleAgentLifecycleChange(workspaceId?: string | null): void {
    const normalizedWorkspaceId = workspaceId?.trim() || undefined;
    if (!lifecycleDebounceTimer) {
      pendingLifecycleWorkspaceId = normalizedWorkspaceId;
    } else if (pendingLifecycleWorkspaceId !== normalizedWorkspaceId) {
      pendingLifecycleWorkspaceId = undefined;
    }

    if (lifecycleDebounceTimer) clearTimeout(lifecycleDebounceTimer);
    lifecycleDebounceTimer = setTimeout(() => {
      const targetWorkspaceId = pendingLifecycleWorkspaceId;
      lifecycleDebounceTimer = null;
      pendingLifecycleWorkspaceId = undefined;
      emitFactoryChange("agent_lifecycle", targetWorkspaceId);
    }, LIFECYCLE_CHANGE_DEBOUNCE_MS);
  }

  server.handle(listWorkersRpc, async () => ({
    workers: await listWorkers(),
    storageDir: getWorkersDir(),
  }));

  server.handle(saveWorkerRpc, async ({ worker, previousSlug }) => {
    const nextSlug = slugify(worker.slug);
    const prevSlug = previousSlug?.trim().toLowerCase() || nextSlug;
    const prev = prevSlug ? await getWorker(prevSlug).catch(() => null) : null;
    const result = await saveWorker(worker, previousSlug);

    if (prev && isGlobalMemoryEnabled(prev) && !isGlobalMemoryEnabled(result.worker)) {
      const targetKey = `global:${result.worker.slug}`;
      dropTargetBaseline(targetKey);
      await cancelDreamsForTarget(targetKey);
    }
    if (prevSlug && prevSlug !== result.worker.slug) {
      dropTargetBaselinesForWorker(prevSlug);
      await cancelDreamsForWorker(prevSlug);
    }
    return result;
  });

  server.handle(deleteWorkerRpc, async ({ slug }) => {
    const normalized = slug.trim().toLowerCase();
    const result = await deleteWorker(slug);
    if (result.deleted && normalized) {
      dropTargetBaselinesForWorker(normalized);
      await cancelDreamsForWorker(normalized);
    }
    return result;
  });

  server.handle(getProjectWorkforceRpc, async ({ projectPath }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const bound = await resolveBoundProjectPath(paseo, projectPath);
    return readProjectWorkforce(bound.projectPath, bound.projectRootPath);
  });

  server.handle(saveProjectWorkforceRpc, async ({ projectPath, config, force }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const bound = await resolveBoundProjectPath(paseo, projectPath);
    const prevRead = await readProjectWorkforce(bound.projectPath, bound.projectRootPath).catch(
      () => null,
    );
    const result = await writeProjectWorkforce(bound.projectPath, config, { force });

    const prevMap = prevRead && !prevRead.parseError ? prevRead.config.workers : null;
    if (prevMap) {
      for (const [slug, prevAssignment] of Object.entries(prevMap)) {
        const nextAssignment = Object.hasOwn(result.config.workers, slug)
          ? result.config.workers[slug]
          : undefined;
        if (
          isProjectMemoryEnabled(prevAssignment) &&
          (!nextAssignment || !isProjectMemoryEnabled(nextAssignment))
        ) {
          const targetKey = `project:${bound.projectPath}:${slug}`;
          dropTargetBaseline(targetKey);
          await cancelDreamsForTarget(targetKey);
        }
        if (
          isGlobalMemoryIncluded(prevAssignment) &&
          nextAssignment &&
          !isGlobalMemoryIncluded(nextAssignment)
        ) {
          await cancelGlobalDreamsForMutedProject(bound.projectPath, slug);
        }
      }
    }

    for (const [slug, nextAssignment] of Object.entries(result.config.workers)) {
      if (!(prevMap && Object.hasOwn(prevMap, slug)) && !isGlobalMemoryIncluded(nextAssignment)) {
        await cancelGlobalDreamsForMutedProject(bound.projectPath, slug);
      }
    }

    return result;
  });

  server.handle(listProjectSummariesRpc, async (_input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return { summaries: await listProjectSummaries(paseo) };
  });

  server.handle(previewRoleContextRpc, async (input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return previewRoleContext(paseo, input);
  });

  server.handle(listWorkspaceWorkforceRpc, async ({ workspaceId }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const snapshot = await listWorkspaceWorkforce(paseo, workspaceId);
    return {
      workspaceId: snapshot.workspaceId,
      projectId: snapshot.projectId,
      projectName: snapshot.projectName,
      projectPath: snapshot.projectPath,
      assigned: snapshot.assigned,
      teams: snapshot.teams,
      ...(snapshot.parseError ? { parseError: snapshot.parseError } : {}),
    };
  });

  server.handle(startOrMessageWorkerRpc, async (input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return startOrMessageWorker(paseo, input);
  });

  server.handle(messageTeamRpc, (input, { paseo }) => messageTeam(paseo, input));
  server.handle(dispatchTargetRpc, (input, { paseo }) => dispatchTarget(paseo, input));

  // Knowledge, Skills, Journal, Dreaming & Context Drift RPCs
  server.handle(knowledgeListRpc, async ({ target }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    await ensureJournalRecovered();
    const resolved = await resolveKnowledgeTarget(paseo, target);
    const [items, dream] = await Promise.all([
      listKnowledgeItemsForTarget(resolved),
      getDreamStateForTarget(resolved.target, resolved.targetKey),
    ]);
    return {
      items,
      memoryEnabled: resolved.memoryEnabled,
      skillsEnabled: resolved.skillsEnabled,
      dream,
    };
  });

  server.handle(knowledgeReadRpc, async ({ target, file }, { paseo }) => {
    await ensureJournalRecovered();
    return readKnowledgeFileWithRevision(await resolveKnowledgeTarget(paseo, target), file);
  });

  server.handle(knowledgeWriteRpc, (input, { paseo }) => writeKnowledgeFileUi(paseo, input));
  server.handle(knowledgeDeleteRpc, (input, { paseo }) => deleteKnowledgeFileUi(paseo, input));
  server.handle(journalListRpc, ({ target, cursor }, { paseo }) =>
    listJournalEntries(paseo, target, cursor),
  );
  server.handle(journalGetRpc, ({ target, id }, { paseo }) => getJournalEntry(paseo, target, id));
  server.handle(journalUndoRpc, ({ target, id }, { paseo }) => undoJournalEntry(paseo, target, id));
  server.handle(dreamSettingsGetRpc, () => getDreamSettings());
  server.handle(dreamSettingsSaveRpc, (input) => saveDreamSettings(input));
  server.handle(dreamStartRpc, async (input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return startManualDream(paseo, input);
  });
  server.handle(learnRpc, (input, { paseo }) => triggerLearnInAgent(paseo, input));
  server.handle(contextDriftRpc, (input, { paseo }) => checkAgentContextDrift(paseo, input));

  server.handle(factoryChangedSubscription, (_input, context) =>
    onFactoryChange((event) => {
      if (!context.signal.aborted) void context.push(event).catch(() => {});
    }),
  );

  // Lifecycle Hooks
  const initialWorker = registerInitialWorker(server);
  const removeCreateBeforeHook = server.addHook(
    "agent.create.before",
    async ({ request }, { paseo }) => {
      const selection = initialWorker.consume(request.workspaceId);
      const rawMeta = request.metadata?.[WORKER_METADATA_KEY];
      if (isDreamAgent(request)) {
        if (rawMeta != null) throw new Error("Dream helpers cannot carry a Worker identity.");
        return;
      }

      const initial = rawMeta == null ? selection : undefined;
      if (!rawMeta && !initial) return;
      const parsed = WorkerAgentMetadataSchema.safeParse(rawMeta ?? initial);
      if (!parsed.success) return;

      const worker = await requireAssignedWorker(
        paseo,
        request.workspaceId,
        parsed.data.workerSlug,
        initial?.projectId,
      );
      const launch = initial
        ? await resolveWorkerAgentConfig(paseo, worker, request.config.cwd)
        : null;

      return {
        ...request,
        config: {
          ...(launch ? initialSessionConfig(request.config, launch) : request.config),
          title: request.config.title?.trim() ? request.config.title : worker.name,
        },
        metadata: {
          ...(request.metadata ?? {}),
          [WORKER_METADATA_KEY]: {
            ...parsed.data,
            ...(launch?.needsInlineContext ? { pendingInlineContext: true } : {}),
            workerSlug: worker.slug,
            workerName: worker.name,
            teams: worker.teams,
          },
        },
      };
    },
  );

  const removeOpenBeforeHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    recordProviderAppendPromptSupport(request.provider, request.capabilities.appendSystemPrompt);

    if (request.purpose === "history") return;

    const labelSlug = extractAgentWorkerSlug({ labels: request.labels });
    if (isDreamAgent(request)) {
      if (labelSlug || request.metadata?.[WORKER_METADATA_KEY] != null) {
        throw new Error("Dream helpers cannot carry a Worker identity.");
      }
      return;
    }

    if (request.reason === "create" && labelSlug) {
      const metadataSlug = extractAgentWorkerSlug({ metadata: request.metadata });
      if (!metadataSlug) throw new Error("New Worker launches require Worker metadata.");
      if (metadataSlug !== labelSlug) {
        throw new Error("Worker label and metadata must identify the same Worker.");
      }
    }

    if (request.background) return;

    const workerMeta = extractAgentWorkerMetadata({
      labels: request.labels,
      metadata: request.metadata,
    });

    const addedPrompts: string[] = [];
    const skipDueToInlineOnCreate = Boolean(
      workerMeta?.inlineContextInjected && request.reason === "create",
    );

    if (skipDueToInlineOnCreate && workerMeta?.contextFingerprint) {
      await recordAgentContextFingerprint(
        request.agentId,
        workerMeta.workerSlug,
        workerMeta.contextFingerprint,
      ).catch(() => {});
    }

    if (request.capabilities.appendSystemPrompt && !skipDueToInlineOnCreate) {
      const workforce = request.workspaceId
        ? await listWorkspaceWorkforce(paseo, request.workspaceId, request.cwd, {
            includeActiveAgents: false,
          }).catch((error) => {
            console.error(
              `[factory] Failed to load workspace workforce in agent.open.before for "${request.workspaceId}":`,
              error,
            );
            return null;
          })
        : null;

      const boundWorkspace = workforce
        ? await resolveBoundWorkforce(paseo, workforce).catch(() => null)
        : null;
      const assignedEntry =
        workerMeta && boundWorkspace
          ? workforce?.assigned.find(({ worker }) => worker.slug === workerMeta.workerSlug)
          : null;
      const worker = assignedEntry?.worker ?? null;

      const resolvedContext = await resolveWorkerContext({
        paseo,
        worker,
        assigned: workforce?.assigned ?? [],
        assignment:
          assignedEntry && workforce && worker ? (workforce.assignments[worker.slug] ?? {}) : null,
        projectPath: worker && boundWorkspace ? boundWorkspace.projectPath : null,
        projectName: workforce?.projectName ?? boundWorkspace?.projectName ?? null,
        isAssignedWorker: Boolean(worker),
      });

      addedPrompts.push(...resolvedContext.appendPrompts);

      if (workerMeta && worker) {
        await recordAgentContextFingerprint(
          request.agentId,
          workerMeta.workerSlug,
          resolvedContext.contextFingerprint,
        ).catch(() => {});
        if (workerMeta.pendingInlineContext) {
          markInlineContextDelivered(request.agentId);
          // Never await setMetadata inside agent.open.before (would wait for open and time out).
          void paseo.agents
            .ref(request.agentId)
            .setMetadata({
              [WORKER_METADATA_KEY]: {
                workerSlug: workerMeta.workerSlug,
                ...(workerMeta.workerName ? { workerName: workerMeta.workerName } : {}),
                teams: workerMeta.teams,
                ...(workerMeta.projectId !== undefined ? { projectId: workerMeta.projectId } : {}),
                inlineContextInjected: false,
                pendingInlineContext: false,
                contextFingerprint: resolvedContext.contextFingerprint,
              },
            })
            .catch(() => {});
        }
      }
    }

    const addedTools = request.capabilities.tools
      ? factoryTools.filter((tool) => !request.capabilities.disabledTools.includes(tool.name))
      : [];

    if (addedPrompts.length === 0 && addedTools.length === 0) return;

    return {
      ...request,
      ...(addedPrompts.length > 0
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...addedPrompts] }
        : {}),
      ...(addedTools.length > 0 ? { tools: [...request.tools, ...addedTools] } : {}),
    };
  });

  const removeCreateAfterHook = server.addHook("agent.create.after", async ({ agent }) => {
    if (agent.background || isDreamAgent(agent)) return;
    const workerMeta = extractAgentWorkerMetadata({ metadata: agent.metadata });
    if (workerMeta?.contextFingerprint) {
      await recordAgentContextFingerprint(
        agent.id,
        workerMeta.workerSlug,
        workerMeta.contextFingerprint,
      ).catch(() => {});
    }
    scheduleAgentLifecycleChange(agent.workspaceId);
  });

  const removeCloseAfterHook = server.addHook("agent.close.after", async ({ agent }) => {
    if (agent.background || isDreamAgent(agent)) return;
    await pruneAgentTurns(agent.id).catch(() => {});
    scheduleAgentLifecycleChange(agent.workspaceId);
  });

  const removeArchiveAfterHook = server.addHook("agent.archive.after", async ({ agent }) => {
    if (agent.background || isDreamAgent(agent)) return;
    clearPendingInlineContextAgent(agent.id);
    await Promise.all([
      pruneAgentTurns(agent.id).catch(() => {}),
      removeAgentContextFingerprint(agent.id).catch(() => {}),
    ]);
    scheduleAgentLifecycleChange(agent.workspaceId);
  });

  const removeTurnBeforeHook = server.addHook("agent.turn.before", async (event, { paseo }) => {
    if (event.agent.background || isDreamAgent(event.agent)) return;
    try {
      await deliverPendingInlineContextOnFirstTurn(paseo, event.agent, event.turnId);
    } catch (error) {
      console.error(
        "[factory] Error delivering pending inline role context in agent.turn.before:",
        error,
      );
    }

    try {
      const { targets } = await resolveEnabledMemoryTargetsForTurn(paseo, event.agent);
      if (targets.length > 0) {
        await observeTurnBeforeForTargets(targets, event.agent.id, event.turnId);
      }
    } catch (error) {
      console.error("[factory] Error observing memory baseline in agent.turn.before:", error);
    }

    try {
      await handleTurnMentions(paseo, event.agent, event.turnId);
    } catch (error) {
      console.error("[factory] Error handling mentions in agent.turn.before:", error);
    }
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (event, { paseo }) => {
    if (event.agent.background || isDreamAgent(event.agent)) return;
    try {
      await handleTurnMentions(paseo, event.agent, event.turnId);
    } catch (error) {
      console.error("[factory] Error handling mentions in agent.turn.after:", error);
    }

    try {
      const { targets, boundProjectPath } = await resolveEnabledMemoryTargetsForTurn(
        paseo,
        event.agent,
      );
      const postTurnTexts = await observeTurnAfterForTargets(
        targets,
        event.agent.id,
        event.turnId,
      );
      if (targets.length > 0) {
        await maybeQueueAutomaticDreamsAfterTurn(paseo, targets, boundProjectPath, postTurnTexts);
      }
    } catch (error) {
      console.error("[factory] Error observing memory / queueing dream in agent.turn.after:", error);
    }
  });

  return async () => {
    stopWatching();
    clearAllTurnBaselines();
    clearAllPendingInlineContextState();
    if (lifecycleDebounceTimer) {
      clearTimeout(lifecycleDebounceTimer);
      lifecycleDebounceTimer = null;
      pendingLifecycleWorkspaceId = undefined;
    }
    initialWorker.dispose();
    removeCreateBeforeHook();
    removeOpenBeforeHook();
    removeCreateAfterHook();
    removeCloseAfterHook();
    removeArchiveAfterHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    await cancelAllActiveDreams().catch((error) => {
      console.error("[factory] Error canceling active dreams during teardown:", error);
    });
  };
}
