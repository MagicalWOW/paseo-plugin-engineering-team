import { type PluginNewWorkspaceItemProps, useNewWorkspace } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { Text } from "react-native";
import { useEngineersList, useProjectsList, useProjectTeam } from "./host-data";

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
export function NewWorkspaceProjectTracker({ theme, layout }: PluginNewWorkspaceItemProps) {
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

  return layout.compact && projectId ? (
    <EngineerPickerHint hostId={hostId} projectId={projectId} theme={theme} />
  ) : null;
}

// On phones Paseo mounts composer controls only when the model menu opens.
function EngineerPickerHint({
  hostId,
  projectId,
  theme,
}: Pick<PluginNewWorkspaceItemProps, "theme"> & { hostId: string; projectId: string }) {
  const projects = useProjectsList(true, hostId);
  const path = projects.data?.find((project) => project.id === projectId)?.path;
  const team = useProjectTeam(path);
  const engineers = useEngineersList();
  const assigned = team.data?.config.engineers;
  if (!assigned || !engineers.data?.engineers.some(({ slug }) => Object.hasOwn(assigned, slug))) {
    return null;
  }

  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
      Tap the model below to choose an Engineer.
    </Text>
  );
}
