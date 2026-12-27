import {
  type PluginComposerPillItemProps,
  useAgent,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import {
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
} from "../shared/types";
import {
  type TeamSyncHub,
  useStartOrMessageEngineer,
  withTeamSyncHub,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import { getErrorMessage, useContextDrift } from "./knowledge-data";

export function createContextDriftPill(syncHub: TeamSyncHub) {
  function ContextDriftPillBase({
    host,
    workspaceId,
    agentId,
  }: PluginComposerPillItemProps) {
    const { t } = useTeamTranslation();
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const startOrMessage = useStartOrMessageEngineer();

    const agentInfo = useAgent(
      agentId,
      (agent) => {
        const parsed = EngineerAgentMetadataSchema.safeParse(
          agent.metadata?.[ENGINEER_METADATA_KEY],
        );
        const labelSlug =
          typeof agent.labels?.[ENGINEER_LABEL_KEY] === "string"
            ? agent.labels[ENGINEER_LABEL_KEY].trim()
            : "";
        return {
          status: agent.status,
          lastActivityAt: agent.lastActivityAt,
          engineerSlug: parsed.success
            ? parsed.data.engineerSlug
            : labelSlug || null,
        };
      },
      (left, right) =>
        left?.status === right?.status &&
        left?.lastActivityAt === right?.lastActivityAt &&
        left?.engineerSlug === right?.engineerSlug,
    );

    const hasEngineer = Boolean(agentInfo?.engineerSlug);
    const driftQuery = useContextDrift(
      host.id,
      workspaceId,
      agentId,
      hasEngineer,
    );
    const { refetch: refetchDrift } = driftQuery;

    const prevAgentIdRef = useRef<string>(agentId);
    const prevStatusRef = useRef<string | null>(agentInfo?.status ?? null);
    const prevActivityRef = useRef<string | null>(
      agentInfo?.lastActivityAt ?? null,
    );

    // Recheck context drift when an Engineer agent finishes a turn.
    useEffect(() => {
      if (prevAgentIdRef.current !== agentId) {
        prevAgentIdRef.current = agentId;
        prevStatusRef.current = agentInfo?.status ?? null;
        prevActivityRef.current = agentInfo?.lastActivityAt ?? null;
        return;
      }
      if (!hasEngineer || !agentInfo) return;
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
    }, [agentId, agentInfo, hasEngineer, refetchDrift]);

    const engineerSlug =
      driftQuery.data?.engineerSlug ?? agentInfo?.engineerSlug ?? null;
    if (!hasEngineer || !driftQuery.data?.stale || !engineerSlug) {
      return null;
    }

    async function handleStartFresh() {
      if (!engineerSlug || startOrMessage.isPending) return;
      try {
        const result = await startOrMessage.mutateAsync({
          workspaceId,
          engineerSlug,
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

  return withTeamSyncHub(syncHub, ContextDriftPillBase);
}
