import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import {
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isProjectMemoryEnabled,
  slugify,
} from "./shared/types";
import {
  contextDriftRpc,
  deleteEngineerRpc,
  dispatchTargetRpc,
  dreamSettingsGetRpc,
  dreamSettingsSaveRpc,
  dreamStartRpc,
  getProjectTeamRpc,
  journalGetRpc,
  journalListRpc,
  journalUndoRpc,
  knowledgeDeleteRpc,
  knowledgeListRpc,
  knowledgeReadRpc,
  knowledgeWriteRpc,
  learnRpc,
  listEngineersRpc,
  listProjectSummariesRpc,
  listWorkspaceTeamRpc,
  messageGuildRpc,
  previewRoleContextRpc,
  saveEngineerRpc,
  saveProjectTeamRpc,
  sharedSkillSetEnabledRpc,
  startOrMessageEngineerRpc,
  teamChangedSubscription,
} from "./shared/rpc";
import {
  checkAgentContextDrift,
  recordAgentContextFingerprint,
  removeAgentContextFingerprint,
  resolveEngineerContext,
} from "./server/context-resolver";
import {
  cancelAllActiveDreams,
  cancelDreamsForEngineer,
  cancelDreamsForTarget,
  cancelGlobalDreamsForMutedProject,
  ensureDreamRecovered,
  flushAbandonedDreamHelpers,
  getDreamSettings,
  getDreamStateForTarget,
  maybeQueueAutomaticDreamsAfterTurn,
  saveDreamSettings,
  startManualDream,
} from "./server/dreaming";
import {
  clearAllTurnBaselines,
  deleteKnowledgeFileUi,
  dropTargetBaseline,
  dropTargetBaselinesForEngineer,
  ensureJournalRecovered,
  getJournalEntry,
  listJournalEntries,
  observeTurnAfterForTargets,
  observeTurnBeforeForTargets,
  pruneAgentTurns,
  setSharedSkillEnabledUi,
  undoJournalEntry,
  writeKnowledgeFileUi,
} from "./server/journal";
import {
  buildBoundKnowledgeTarget,
  isDreamAgent,
  listKnowledgeItemsForTarget,
  readKnowledgeFileWithRevision,
  resolveKnowledgeTarget,
  type ResolvedKnowledgeTarget,
} from "./server/knowledge";
import { initialSessionConfig, registerInitialEngineer } from "./server/initial-engineer";
import { handleTurnMentions } from "./server/mentions";
import {
  clearAllPendingInlineContextState,
  clearPendingInlineContextAgent,
  deliverPendingInlineContextOnFirstTurn,
  dispatchTarget,
  extractAgentEngineerMetadata,
  extractAgentEngineerSlug,
  listWorkspaceTeam,
  markInlineContextDelivered,
  messageGuild,
  previewRoleContext,
  recordProviderAppendPromptSupport,
  resolveBoundTeam,
  resolveEngineerAgentConfig,
  startOrMessageEngineer,
} from "./server/orchestrator";
import { resolveBoundProjectPath, resolveBoundWorkspace } from "./server/project-binding";
import { listProjectSummaries } from "./server/project-summaries";
import { ensureBuiltinSkillsSeeded, triggerLearnInAgent } from "./server/skills";
import {
  deleteEngineer,
  emitTeamChange,
  getEngineer,
  getEngineersDir,
  listEngineers,
  onTeamChange,
  readProjectTeam,
  saveEngineer,
  startWatchingEngineersDir,
  writeProjectTeam,
} from "./server/storage";
import { createEngineerTools } from "./server/tools";

type PaseoApi = PluginHandlerContext["paseo"];

const LIFECYCLE_CHANGE_DEBOUNCE_MS = 150;

async function requireAssignedEngineer(
  paseo: PaseoApi,
  workspaceId: string | null,
  slug: string,
  expectedProjectId?: string,
) {
  if (!workspaceId) {
    throw new Error("A project workspace is required to start an Engineer.");
  }
  const bound = await resolveBoundWorkspace(paseo, workspaceId);
  if (expectedProjectId && bound.projectId !== expectedProjectId) {
    throw new Error("The selected Engineer belongs to a different project.");
  }
  const [team, engineer] = await Promise.all([
    readProjectTeam(bound.projectPath, bound.projectRootPath),
    getEngineer(slug),
  ]);
  if (team.parseError || !engineer || !Object.hasOwn(team.config.engineers, engineer.slug)) {
    throw new Error(`Engineer "@${slug}" is not assigned to this project or is unavailable.`);
  }
  return engineer;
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

  let engineerMeta = extractAgentEngineerMetadata({ metadata: agent.metadata });
  if (!engineerMeta) {
    const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
    if (refreshed?.agent) {
      if (refreshed.agent.background || isDreamAgent(refreshed.agent)) {
        return { targets: [], boundProjectPath: null };
      }
      engineerMeta = extractAgentEngineerMetadata({
        labels: refreshed.agent.labels,
        metadata: refreshed.agent.metadata,
      });
    }
  }
  if (!engineerMeta) {
    return { targets: [], boundProjectPath: null };
  }

  const bound = await resolveBoundWorkspace(paseo, agent.workspaceId).catch(() => null);
  if (!bound) {
    return { targets: [], boundProjectPath: null };
  }

  const [engineer, teamRead] = await Promise.all([
    getEngineer(engineerMeta.engineerSlug).catch(() => null),
    readProjectTeam(bound.projectPath, bound.projectRootPath).catch(() => null),
  ]);
  if (!engineer || !teamRead || teamRead.parseError) {
    return { targets: [], boundProjectPath: bound.projectPath };
  }

  const assignment = teamRead.config.engineers[engineer.slug];
  if (!assignment) {
    return { targets: [], boundProjectPath: bound.projectPath };
  }

  const targets: ResolvedKnowledgeTarget[] = [];
  if (isProjectMemoryEnabled(assignment)) {
    targets.push(
      buildBoundKnowledgeTarget({
        scope: "project",
        projectPath: bound.projectPath,
        engineerSlug: engineer.slug,
        engineer,
        assignment,
        projectRootPath: bound.projectRootPath,
        projectName: bound.projectName,
      }),
    );
  }
  if (isGlobalMemoryEnabled(engineer) && isGlobalMemoryIncluded(assignment)) {
    targets.push(
      buildBoundKnowledgeTarget({
        scope: "global",
        engineerSlug: engineer.slug,
        engineer,
      }),
    );
  }

  return { targets, boundProjectPath: bound.projectPath };
}

export default function contribute(server: PluginServerContext) {
  const stopWatching = startWatchingEngineersDir();
  const engineerTools = createEngineerTools();

  // Startup initialization: one-time built-in skill seed + memoized crash/reload recovery.
  void ensureBuiltinSkillsSeeded().catch((error) => {
    console.error("[paseo-engineers] Failed to seed built-in skills on startup:", error);
  });
  void ensureJournalRecovered().catch((error) => {
    console.error("[paseo-engineers] Failed to recover pending journal batches on startup:", error);
  });
  void ensureDreamRecovered().catch((error) => {
    console.error("[paseo-engineers] Failed to recover abandoned dream jobs on startup:", error);
  });

  let lifecycleDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingLifecycleWorkspaceId: string | undefined;

  function scheduleAgentLifecycleChange(workspaceId?: string | null): void {
    const normalizedWorkspaceId = workspaceId?.trim() || undefined;
    if (!lifecycleDebounceTimer) {
      pendingLifecycleWorkspaceId = normalizedWorkspaceId;
    } else if (pendingLifecycleWorkspaceId !== normalizedWorkspaceId) {
      // Multiple workspaces changed within the debounce window -> broadcast globally.
      pendingLifecycleWorkspaceId = undefined;
    }

    if (lifecycleDebounceTimer) {
      clearTimeout(lifecycleDebounceTimer);
    }
    lifecycleDebounceTimer = setTimeout(() => {
      const targetWorkspaceId = pendingLifecycleWorkspaceId;
      lifecycleDebounceTimer = null;
      pendingLifecycleWorkspaceId = undefined;
      emitTeamChange("agent_lifecycle", targetWorkspaceId);
    }, LIFECYCLE_CHANGE_DEBOUNCE_MS);
  }

  server.handle(listEngineersRpc, async () => {
    const engineers = await listEngineers();
    return {
      engineers,
      storageDir: getEngineersDir(),
    };
  });

  server.handle(saveEngineerRpc, async ({ engineer, previousSlug }) => {
    const nextSlug = slugify(engineer.slug);
    const prevSlug = previousSlug?.trim().toLowerCase() || nextSlug;
    const prev = prevSlug ? await getEngineer(prevSlug).catch(() => null) : null;

    const result = await saveEngineer(engineer, previousSlug);

    // If global memory was turned off or engineer renamed, cancel active dreams and drop baselines.
    const turnedOff = Boolean(
      prev && isGlobalMemoryEnabled(prev) && !isGlobalMemoryEnabled(result.engineer),
    );
    const renamed = Boolean(prevSlug && prevSlug !== result.engineer.slug);
    if (turnedOff) {
      const targetKey = `global:${result.engineer.slug}`;
      dropTargetBaseline(targetKey);
      await cancelDreamsForTarget(targetKey);
    }
    if (renamed) {
      dropTargetBaselinesForEngineer(prevSlug);
      await cancelDreamsForEngineer(prevSlug);
    }

    return result;
  });

  server.handle(deleteEngineerRpc, async ({ slug }) => {
    const normalized = slug.trim().toLowerCase();
    const result = await deleteEngineer(slug);
    if (result.deleted && normalized) {
      dropTargetBaselinesForEngineer(normalized);
      await cancelDreamsForEngineer(normalized);
    }
    return result;
  });

  server.handle(getProjectTeamRpc, async ({ projectPath }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const bound = await resolveBoundProjectPath(paseo, projectPath);
    return readProjectTeam(bound.projectPath, bound.projectRootPath);
  });

  server.handle(saveProjectTeamRpc, async ({ projectPath, config, force }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const bound = await resolveBoundProjectPath(paseo, projectPath);
    const prevRead = await readProjectTeam(bound.projectPath, bound.projectRootPath).catch(() => null);
    const result = await writeProjectTeam(bound.projectPath, config, { force });

    if (prevRead && !prevRead.parseError) {
      for (const [slug, prevAssignment] of Object.entries(prevRead.config.engineers)) {
        const nextAssignment = result.config.engineers[slug];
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

    // Also handle newly added assignments that already enable muteGlobalMemory.
    for (const [slug, nextAssignment] of Object.entries(result.config.engineers)) {
      const prevAssignment = prevRead && !prevRead.parseError ? prevRead.config.engineers[slug] : undefined;
      if (!prevAssignment && !isGlobalMemoryIncluded(nextAssignment)) {
        await cancelGlobalDreamsForMutedProject(bound.projectPath, slug);
      }
    }

    return result;
  });

  server.handle(listProjectSummariesRpc, async (_input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const summaries = await listProjectSummaries(paseo);
    return { summaries };
  });

  server.handle(previewRoleContextRpc, async (input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return previewRoleContext(paseo, input);
  });

  server.handle(listWorkspaceTeamRpc, async ({ workspaceId }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    const snapshot = await listWorkspaceTeam(paseo, workspaceId);
    return {
      workspaceId: snapshot.workspaceId,
      projectId: snapshot.projectId,
      projectName: snapshot.projectName,
      projectPath: snapshot.projectPath,
      assigned: snapshot.assigned,
      guilds: snapshot.guilds,
      ...(snapshot.parseError ? { parseError: snapshot.parseError } : {}),
    };
  });

  server.handle(startOrMessageEngineerRpc, async (input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return startOrMessageEngineer(paseo, input);
  });

  server.handle(messageGuildRpc, async (input, { paseo }) => {
    return messageGuild(paseo, input);
  });

  server.handle(dispatchTargetRpc, async (input, { paseo }) => {
    return dispatchTarget(paseo, input);
  });

  // ==========================================================================
  // Knowledge, Skills, Journal, Dreaming & Context Drift RPCs
  // ==========================================================================

  server.handle(knowledgeListRpc, async ({ target }, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    await ensureJournalRecovered();
    if (target.scope === "shared") {
      await ensureBuiltinSkillsSeeded();
    }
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
    if (target.scope === "shared") {
      await ensureBuiltinSkillsSeeded();
    }
    const resolved = await resolveKnowledgeTarget(paseo, target);
    return readKnowledgeFileWithRevision(resolved, file);
  });

  server.handle(knowledgeWriteRpc, async (input, { paseo }) => {
    if (input.target.scope === "shared") {
      await ensureBuiltinSkillsSeeded();
    }
    return writeKnowledgeFileUi(paseo, input);
  });

  server.handle(knowledgeDeleteRpc, async (input, { paseo }) => {
    if (input.target.scope === "shared") {
      await ensureBuiltinSkillsSeeded();
    }
    return deleteKnowledgeFileUi(paseo, input);
  });

  server.handle(sharedSkillSetEnabledRpc, async (input) => {
    await ensureBuiltinSkillsSeeded();
    return setSharedSkillEnabledUi(input);
  });

  server.handle(journalListRpc, async ({ target, cursor }, { paseo }) => {
    return listJournalEntries(paseo, target, cursor);
  });

  server.handle(journalGetRpc, async ({ target, id }, { paseo }) => {
    return getJournalEntry(paseo, target, id);
  });

  server.handle(journalUndoRpc, async ({ target, id }, { paseo }) => {
    return undoJournalEntry(paseo, target, id);
  });

  server.handle(dreamSettingsGetRpc, async () => {
    return getDreamSettings();
  });

  server.handle(dreamSettingsSaveRpc, async (input) => {
    return saveDreamSettings(input);
  });

  server.handle(dreamStartRpc, async (input, { paseo }) => {
    void flushAbandonedDreamHelpers(paseo);
    return startManualDream(paseo, input);
  });

  server.handle(learnRpc, async (input, { paseo }) => {
    return triggerLearnInAgent(paseo, input);
  });

  server.handle(contextDriftRpc, async (input, { paseo }) => {
    return checkAgentContextDrift(paseo, input);
  });

  server.handle(teamChangedSubscription, (_input, context) => {
    const unsubscribe = onTeamChange((event) => {
      if (context.signal.aborted) return;
      void context.push(event).catch(() => {});
    });
    return () => {
      unsubscribe();
    };
  });

  // ==========================================================================
  // Lifecycle Hooks
  // ==========================================================================

  const initialEngineer = registerInitialEngineer(server);
  const removeCreateBeforeHook = server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    const selection = initialEngineer.consume(request.workspaceId);
    const rawMeta = request.metadata?.[ENGINEER_METADATA_KEY];
    if (isDreamAgent(request)) {
      if (rawMeta != null) throw new Error("Dream helpers cannot carry an Engineer identity.");
      return;
    }

    const initial = rawMeta == null ? selection : undefined;
    if (!rawMeta && !initial) return;
    const parsed = EngineerAgentMetadataSchema.safeParse(rawMeta ?? initial);
    if (!parsed.success) return;

    const engineer = await requireAssignedEngineer(
      paseo, request.workspaceId, parsed.data.engineerSlug, initial?.projectId,
    );
    const launch = initial
      ? await resolveEngineerAgentConfig(paseo, engineer, request.config.cwd)
      : null;

    return {
      ...request,
      config: {
        ...(launch ? initialSessionConfig(request.config, launch) : request.config),
        title: request.config.title?.trim() ? request.config.title : engineer.name,
      },
      metadata: {
        ...(request.metadata ?? {}),
        [ENGINEER_METADATA_KEY]: {
          ...parsed.data,
          ...(launch?.needsInlineContext ? { pendingInlineContext: true } : {}),
          engineerSlug: engineer.slug,
          engineerName: engineer.name,
          guilds: engineer.guilds,
        },
      },
    };
  });

  const removeOpenBeforeHook = server.addHook(
    "agent.open.before",
    async ({ request }, { paseo }) => {
      void flushAbandonedDreamHelpers(paseo);
      recordProviderAppendPromptSupport(request.provider, request.capabilities.appendSystemPrompt);

      if (request.purpose === "history") return;

      // Labels first become visible here. New launches need metadata validated at creation.
      const labelSlug = extractAgentEngineerSlug({ labels: request.labels });
      if (isDreamAgent(request)) {
        if (labelSlug || request.metadata?.[ENGINEER_METADATA_KEY] != null) {
          throw new Error("Dream helpers cannot carry an Engineer identity.");
        }
        return;
      }

      if (request.reason === "create" && labelSlug) {
        const metadataSlug = extractAgentEngineerSlug({ metadata: request.metadata });
        if (!metadataSlug) throw new Error("New Engineer launches require Engineer metadata.");
        if (metadataSlug !== labelSlug) {
          throw new Error("Engineer label and metadata must identify the same Engineer.");
        }
      }

      if (request.background) return;

      const engineerMeta = extractAgentEngineerMetadata({
        labels: request.labels,
        metadata: request.metadata,
      });

      const addedPrompts: string[] = [];
      const skipDueToInlineOnCreate = Boolean(
        engineerMeta?.inlineContextInjected && request.reason === "create",
      );

      if (skipDueToInlineOnCreate && engineerMeta?.contextFingerprint) {
        await recordAgentContextFingerprint(
          request.agentId,
          engineerMeta.engineerSlug,
          engineerMeta.contextFingerprint,
        ).catch(() => {});
      }

      if (request.capabilities.appendSystemPrompt && !skipDueToInlineOnCreate) {
        const team = request.workspaceId
          ? await listWorkspaceTeam(paseo, request.workspaceId, request.cwd).catch((error) => {
              console.error(
                `[paseo-engineers] Failed to load workspace team in agent.open.before for "${request.workspaceId}":`,
                error,
              );
              return null;
            })
          : null;

        const boundWorkspace = team ? await resolveBoundTeam(paseo, team).catch(() => null) : null;

        const assignedEntry = engineerMeta && boundWorkspace
          ? team?.assigned.find(({ engineer }) => engineer.slug === engineerMeta.engineerSlug)
          : null;
        const engineer = assignedEntry?.engineer ?? null;

        const resolvedContext = await resolveEngineerContext({
          paseo,
          engineer,
          assigned: team?.assigned ?? [],
          assignment:
            assignedEntry && team && engineer
              ? (team.assignments[engineer.slug] ?? {
                  instructions: assignedEntry.projectInstructions ?? "",
                })
              : null,
          projectPath: engineer && boundWorkspace ? boundWorkspace.projectPath : null,
          projectName: team?.projectName ?? boundWorkspace?.projectName ?? null,
          isAssignedEngineer: Boolean(engineer),
        });

        addedPrompts.push(...resolvedContext.appendPrompts);

        if (engineerMeta && engineer) {
          await recordAgentContextFingerprint(
            request.agentId,
            engineerMeta.engineerSlug,
            resolvedContext.contextFingerprint,
          ).catch(() => {});
          if (engineerMeta.pendingInlineContext) {
            markInlineContextDelivered(request.agentId);
            // Never await setMetadata inside agent.open.before (would wait for open and time out).
            void paseo.agents
              .ref(request.agentId)
              .setMetadata({
                [ENGINEER_METADATA_KEY]: {
                  engineerSlug: engineerMeta.engineerSlug,
                  ...(engineerMeta.engineerName ? { engineerName: engineerMeta.engineerName } : {}),
                  guilds: engineerMeta.guilds,
                  ...(engineerMeta.projectId !== undefined ? { projectId: engineerMeta.projectId } : {}),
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
        ? engineerTools.filter(
            (tool) => !request.capabilities.disabledTools.includes(tool.name),
          )
        : [];

      if (addedPrompts.length === 0 && addedTools.length === 0) {
        return;
      }

      return {
        ...request,
        ...(addedPrompts.length > 0
          ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...addedPrompts] }
          : {}),
        ...(addedTools.length > 0 ? { tools: [...request.tools, ...addedTools] } : {}),
      };
    },
  );

  const removeCreateAfterHook = server.addHook("agent.create.after", async ({ agent }) => {
    if (agent.background || isDreamAgent(agent)) return;
    const engineerMeta = extractAgentEngineerMetadata({ metadata: agent.metadata });
    if (engineerMeta?.contextFingerprint) {
      await recordAgentContextFingerprint(
        agent.id,
        engineerMeta.engineerSlug,
        engineerMeta.contextFingerprint,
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

  const removeTurnBeforeHook = server.addHook(
    "agent.turn.before",
    async (event, { paseo }) => {
      if (event.agent.background || isDreamAgent(event.agent)) return;
      try {
        await deliverPendingInlineContextOnFirstTurn(paseo, event.agent, event.turnId);
      } catch (error) {
        console.error(
          "[paseo-engineers] Error delivering pending inline role context in agent.turn.before:",
          error,
        );
      }

      try {
        const { targets } = await resolveEnabledMemoryTargetsForTurn(paseo, event.agent);
        if (targets.length > 0) {
          await observeTurnBeforeForTargets(targets, event.agent.id, event.turnId);
        }
      } catch (error) {
        console.error(
          "[paseo-engineers] Error observing memory baseline in agent.turn.before:",
          error,
        );
      }

      try {
        await handleTurnMentions(paseo, event.agent, event.turnId);
      } catch (error) {
        console.error("[paseo-engineers] Error handling mentions in agent.turn.before:", error);
      }
    },
  );

  const removeTurnAfterHook = server.addHook(
    "agent.turn.after",
    async (event, { paseo }) => {
      if (event.agent.background || isDreamAgent(event.agent)) return;
      try {
        await handleTurnMentions(paseo, event.agent, event.turnId);
      } catch (error) {
        console.error("[paseo-engineers] Error handling mentions in agent.turn.after:", error);
      }

      try {
        const { targets, boundProjectPath } = await resolveEnabledMemoryTargetsForTurn(
          paseo,
          event.agent,
        );
        // Always run observeTurnAfterForTargets even when targets is empty so mid-turn disabled/muted targets release activeTurns.
        const postTurnTexts = await observeTurnAfterForTargets(
          targets,
          event.agent.id,
          event.turnId,
        );
        if (targets.length > 0) {
          await maybeQueueAutomaticDreamsAfterTurn(
            paseo,
            targets,
            boundProjectPath,
            postTurnTexts,
          );
        }
      } catch (error) {
        console.error(
          "[paseo-engineers] Error observing memory / queueing dream in agent.turn.after:",
          error,
        );
      }
    },
  );

  return async () => {
    stopWatching();
    clearAllTurnBaselines();
    clearAllPendingInlineContextState();
    if (lifecycleDebounceTimer) {
      clearTimeout(lifecycleDebounceTimer);
      lifecycleDebounceTimer = null;
      pendingLifecycleWorkspaceId = undefined;
    }
    initialEngineer.dispose();
    removeCreateBeforeHook();
    removeOpenBeforeHook();
    removeCreateAfterHook();
    removeCloseAfterHook();
    removeArchiveAfterHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    await cancelAllActiveDreams().catch((error) => {
      console.error("[paseo-engineers] Error canceling active dreams during teardown:", error);
    });
  };
}
