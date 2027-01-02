import {
  type PluginComposerPillItemProps,
  useAgent,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import {
  WORKER_LABEL_KEY,
  WORKER_METADATA_KEY,
  WorkerAgentMetadataSchema,
} from "../shared/types";
import {
  type FactorySyncHub,
  useStartOrMessageWorker,
  withFactorySyncHub,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";
import { getErrorMessage, useContextDrift } from "./knowledge-data";

export function createContextDriftPill(syncHub: FactorySyncHub) {
  function ContextDriftPillBase({
    host,
    workspaceId,
    agentId,
  }: PluginComposerPillItemProps) {
    const { t } = useFactoryTranslation();
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const startOrMessage = useStartOrMessageWorker();

    const agentInfo = useAgent(
      agentId,
      (agent) => {
        const parsed = WorkerAgentMetadataSchema.safeParse(
          agent.metadata?.[WORKER_METADATA_KEY],
        );
        const labelSlug =
          typeof agent.labels?.[WORKER_LABEL_KEY] === "string"
            ? agent.labels[WORKER_LABEL_KEY].trim()
            : "";
        return {
          status: agent.status,
          lastActivityAt: agent.lastActivityAt,
          workerSlug: parsed.success
            ? parsed.data.workerSlug
            : labelSlug || null,
        };
      },
      (left, right) =>
        left?.status === right?.status &&
        left?.lastActivityAt === right?.lastActivityAt &&
        left?.workerSlug === right?.workerSlug,
    );

    const hasWorker = Boolean(agentInfo?.workerSlug);
    const driftQuery = useContextDrift(
      host.id,
      workspaceId,
      agentId,
      hasWorker,
    );
    const { refetch: refetchDrift } = driftQuery;

    const prevAgentIdRef = useRef<string>(agentId);
    const prevStatusRef = useRef<string | null>(agentInfo?.status ?? null);
    const prevActivityRef = useRef<string | null>(
      agentInfo?.lastActivityAt ?? null,
    );

    // Recheck context drift when a Worker agent finishes a turn.
    useEffect(() => {
      if (prevAgentIdRef.current !== agentId) {
        prevAgentIdRef.current = agentId;
        prevStatusRef.current = agentInfo?.status ?? null;
        prevActivityRef.current = agentInfo?.lastActivityAt ?? null;
        return;
      }
      if (!hasWorker || !agentInfo) return;
      const prevStatus = prevStatusRef.current;
      const prevActivity = prevActivityRef.current;
      prevStatusRef.current = agentInfo.status;
      prevActivityRef.current = agentInfo.lastActivityAt;

      const turnCompleted =
        prevStatus === "running" && agentInfo.status !== "running";
      const activityChangedIdle =
        prevActivity !== null &&
        agentInfo.lastActivityAt !== prevActivity &&
        agentInfo.status === "idle";

      if (turnCompleted || activityChangedIdle) {
        void refetchDrift();
      }
    }, [agentId, agentInfo, hasWorker, refetchDrift]);

    const workerSlug =
      driftQuery.data?.workerSlug ?? agentInfo?.workerSlug ?? null;
    if (!hasWorker || !driftQuery.data?.stale || !workerSlug) {
      return null;
    }

    async function handleStartFresh() {
      if (!workerSlug || startOrMessage.isPending) return;
      try {
        const result = await startOrMessage.mutateAsync({
          workspaceId,
          workerSlug,
          forceNew: true,
          source: "ui",
        });
        try {
          workspaceLayout.open({
            panelId: "paseo/agent",
            params: { agentId: result.agentId },
          });
        } catch (openError) {
          toast.error(getErrorMessage(openError));
        }
      } catch (error) {
        toast.error(getErrorMessage(error));
      }
    }

    return (
      <ComposerPill
        icon="RefreshCw"
        label={
          startOrMessage.isPending
            ? t("drift.startingFresh")
            : t("drift.label")
        }
        title={t("drift.tooltip")}
        disabled={startOrMessage.isPending}
        onPress={handleStartFresh}
      />
    );
  }

  return withFactorySyncHub(syncHub, ContextDriftPillBase);
}
