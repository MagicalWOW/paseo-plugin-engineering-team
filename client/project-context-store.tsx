import { type PluginNewWorkspaceItemProps, useNewWorkspace } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { getDefaultProjectEngineerSlug, INITIAL_ENGINEER_METADATA_KEY } from "../shared/types";
import { useEngineersList, useProjectsList, useProjectTeam } from "./host-data";
import { useTeamTranslation } from "./i18n";

export interface NewWorkspaceProjectState {
  hostId: string | null;
  projectId: string | null;
  mountToken: number;
}

let currentState: NewWorkspaceProjectState = {
  hostId: null,
  projectId: null,
  mountToken: 0,
};
let activeMountCount = 0;
let sessionMountToken = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): NewWorkspaceProjectState {
  return currentState;
}

export function useTrackedNewWorkspaceProject(): NewWorkspaceProjectState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * New workspace item that mirrors the currently chosen project and
 * dialog session mount token into our client store so the composer Engineer
 * picker can filter to Engineers assigned to that exact project and reliably
 * auto-apply the project default each time New workspace is opened.
 */
export function NewWorkspaceProjectTracker({ layout }: PluginNewWorkspaceItemProps) {
  const newWorkspace = useNewWorkspace();
  const hostId = newWorkspace.host.id;
  const projectId = newWorkspace.project?.id ?? null;

  useEffect(() => {
    if (activeMountCount === 0) {
      sessionMountToken += 1;
    }
    activeMountCount += 1;

    return () => {
      activeMountCount = Math.max(0, activeMountCount - 1);
      if (activeMountCount === 0) {
        currentState = {
          hostId: null,
          projectId: null,
          mountToken: sessionMountToken,
        };
        notify();
      }
    };
  }, []);

  useEffect(() => {
    if (
      currentState.hostId !== hostId ||
      currentState.projectId !== projectId ||
      currentState.mountToken !== sessionMountToken
    ) {
      currentState = {
        hostId,
        projectId,
        mountToken: sessionMountToken,
      };
      notify();
    }
  }, [hostId, projectId]);

  const initial = newWorkspace.metadata[INITIAL_ENGINEER_METADATA_KEY];
  useEffect(() => {
    if (initial != null && (!layout.compact || !projectId)) {
      void newWorkspace.setMetadata({ [INITIAL_ENGINEER_METADATA_KEY]: null }).catch(console.error);
    }
  }, [initial, layout.compact, newWorkspace, projectId]);

  return layout.compact && projectId ? (
    <WorkspaceEngineerSelect key={JSON.stringify([hostId, projectId])} projectId={projectId} />
  ) : null;
}

// On phones the composer controls only mount while the model sheet is open.
// Use the workspace field so defaults and explicit choices work without opening it.
function WorkspaceEngineerSelect({ projectId }: { projectId: string }) {
  const { t } = useTeamTranslation();
  const workspace = useNewWorkspace();
  const projects = useProjectsList(true, workspace.host.id);
  const path = projects.data?.find((project) => project.id === projectId)?.path;
  const team = useProjectTeam(path);
  const engineers = useEngineersList();
  const config = team.data?.config;
  const assigned = config && engineers.data?.engineers.filter(({ slug }) =>
    Object.hasOwn(config.engineers, slug),
  );
  const raw = workspace.metadata[INITIAL_ENGINEER_METADATA_KEY];
  const selected =
    raw && typeof raw === "object" && !Array.isArray(raw) && raw.projectId === projectId
      ? assigned?.find(({ slug }) => slug === raw.engineerSlug)
      : undefined;
  const defaultSlug = config && getDefaultProjectEngineerSlug(config);
  const initialized = useRef(false);

  function select(engineerSlug: string | null) {
    return workspace.setMetadata({
      [INITIAL_ENGINEER_METADATA_KEY]: engineerSlug ? { engineerSlug, projectId } : null,
    });
  }

  useEffect(() => {
    if (!assigned) return;
    // After initialization, an absent key means the user explicitly chose None.
    const applyDefault = !initialized.current && !selected;
    initialized.current = true;
    if (applyDefault && defaultSlug && assigned.some(({ slug }) => slug === defaultSlug)) {
      void select(defaultSlug).catch(console.error);
    } else if (raw != null && !selected) {
      void select(null).catch(console.error);
    }
  }, [assigned, defaultSlug, raw, selected, workspace]);

  if (!assigned?.length) return null;
  return (
    <Select
      title={t("common.engineer")}
      icon="Users"
      value={selected?.slug ?? "__none__"}
      options={[
        { value: "__none__", label: t("common.noneStandardSession") },
        ...assigned.map(({ slug, name }) => ({
          value: slug,
          label: name,
          description:
            slug === defaultSlug ? `@${slug} · ${t("common.default")}` : `@${slug}`,
        })),
      ]}
      onValueChange={({ value }) => select(value === "__none__" ? null : value)}
    />
  );
}
