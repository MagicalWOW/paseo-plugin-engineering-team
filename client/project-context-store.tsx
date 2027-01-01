import { type PluginNewWorkspaceItemProps, useNewWorkspace } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { getDefaultProjectWorkerSlug, INITIAL_WORKER_METADATA_KEY } from "../shared/types";
import {
  EMPTY_SELECT_VALUE,
  useProjectsList,
  useProjectWorkforceQuery,
  useWorkersQuery,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";

export interface NewWorkspaceProjectState {
  hostId: string | null;
  projectId: string | null;
}

let currentState: NewWorkspaceProjectState = {
  hostId: null,
  projectId: null,
};
let activeMountCount = 0;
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
 * dialog session mount token into our client store so the composer Worker
 * picker can filter to Workers assigned to that exact project and reliably
 * auto-apply the project default each time New workspace is opened.
 */
export function NewWorkspaceProjectTracker({ layout }: PluginNewWorkspaceItemProps) {
  const newWorkspace = useNewWorkspace();
  const hostId = newWorkspace.host.id;
  const projectId = newWorkspace.project?.id ?? null;

  useEffect(() => {
    activeMountCount += 1;
    return () => {
      activeMountCount = Math.max(0, activeMountCount - 1);
      if (activeMountCount === 0) {
        currentState = { hostId: null, projectId: null };
        notify();
      }
    };
  }, []);

  useEffect(() => {
    if (currentState.hostId !== hostId || currentState.projectId !== projectId) {
      currentState = { hostId, projectId };
      notify();
    }
  }, [hostId, projectId]);

  const initial = newWorkspace.metadata[INITIAL_WORKER_METADATA_KEY];
  useEffect(() => {
    if (initial != null && (!layout.compact || !projectId)) {
      void newWorkspace.setMetadata({ [INITIAL_WORKER_METADATA_KEY]: null }).catch(console.error);
    }
  }, [initial, layout.compact, newWorkspace, projectId]);

  return layout.compact && projectId ? (
    <WorkspaceWorkerSelect key={JSON.stringify([hostId, projectId])} projectId={projectId} />
  ) : null;
}

// On phones the composer controls only mount while the model sheet is open.
// Use the workspace field so defaults and explicit choices work without opening it.
function WorkspaceWorkerSelect({ projectId }: { projectId: string }) {
  const { t } = useFactoryTranslation();
  const workspace = useNewWorkspace();
  const projects = useProjectsList(true, workspace.host.id);
  const path = projects.data?.find((project) => project.id === projectId)?.path;
  const workforce = useProjectWorkforceQuery(path);
  const workers = useWorkersQuery();
  const config = workforce.data?.config;
  const assigned = config && workers.data?.workers.filter(({ slug }) =>
    Object.hasOwn(config.workers, slug),
  );
  const raw = workspace.metadata[INITIAL_WORKER_METADATA_KEY];
  const selected =
    raw && typeof raw === "object" && !Array.isArray(raw) && raw.projectId === projectId
      ? assigned?.find(({ slug }) => slug === raw.workerSlug)
      : undefined;
  const defaultSlug = config && getDefaultProjectWorkerSlug(config);
  const initialized = useRef(false);

  function select(workerSlug: string | null) {
    return workspace.setMetadata({
      [INITIAL_WORKER_METADATA_KEY]: workerSlug ? { workerSlug, projectId } : null,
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
  const noneValue = EMPTY_SELECT_VALUE ?? "__none__";
  return (
    <Select
      title={t("common.worker")}
      icon="Factory"
      value={selected?.slug ?? noneValue}
      options={[
        { value: noneValue, label: t("common.noneStandardSession") },
        ...assigned.map(({ slug, name }) => ({
          value: slug,
          label: name,
          description:
            slug === defaultSlug ? `@${slug} · ${t("common.default")}` : `@${slug}`,
        })),
      ]}
      onValueChange={({ value }) => select(value === noneValue ? null : value)}
    />
  );
}
