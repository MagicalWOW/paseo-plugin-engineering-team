import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SidebarRow,
} from "@getpaseo/plugin/client/ui";
import { createComposerEngineerPicker } from "./client/composer-engineer-picker";
import { createContextDriftPill } from "./client/context-drift-notice";
import { createTeamSyncHub, withTeamSyncHub } from "./client/host-data";
import { NewWorkspaceProjectTracker } from "./client/project-context-store";
import { createRoutingTimelineItem } from "./client/routing-timeline-item";
import { registerTeamSlashCommands } from "./client/slash-commands";
import { createTeamComposerPill } from "./client/team-composer-pill";
import { TeamScreen } from "./client/team-screen";
import { TeamWorkspacePanel } from "./client/team-workspace-panel";
import { registerWorkspaceTeamHeaderButtons } from "./client/workspace-header-team";
import {
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  RoutingTimelineDataSchema,
} from "./shared/types";

function EngineeringTeamSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Users"
      active={currentScreen?.screenId === "engineering-team"}
      onPress={() => openScreen({ screenId: "engineering-team" })}
    />
  );
}

function createEngineeringTeamSettingsScreen(client: PluginClientContext) {
  return function EngineeringTeamSettingsScreen(_props: PluginSurfaceProps) {
    return (
      <SettingsSection title="Engineering Team">
        <SettingsCard>
          <SettingsAction
            label="Engineering Team"
            hint="Manage global Engineers, guilds, project assignments, and knowledge & dreaming settings on the Engineering Team page."
            actionLabel="Open Engineering Team"
            onPress={() => client.openScreen({ screenId: "engineering-team" })}
          />
        </SettingsCard>
      </SettingsSection>
    );
  };
}

export default function contribute(client: PluginClientContext) {
  const cleanups: PluginCleanup[] = [];
  const syncHub = createTeamSyncHub(client);

  cleanups.push(
    client.addScreen({
      id: "engineering-team",
      title: "Engineering Team",
      Component: withTeamSyncHub(syncHub, TeamScreen),
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "general",
      title: "General",
      icon: "Users",
      Component: createEngineeringTeamSettingsScreen(client),
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "engineering-team",
      title: "Engineering Team",
      Component: EngineeringTeamSidebarItem,
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: "team",
      title: "Engineering Team",
      icon: "Users",
      locations: ["workspace", "explorer"],
      Component: withTeamSyncHub(syncHub, TeamWorkspacePanel),
    }),
  );

  cleanups.push(
    client.addNewWorkspaceItem({
      id: "project-tracker",
      Component: withTeamSyncHub(syncHub, NewWorkspaceProjectTracker),
    }),
  );

  cleanups.push(
    client.addComposerItem({
      id: "engineer-picker",
      Component: withTeamSyncHub(syncHub, createComposerEngineerPicker(client)),
    }),
  );

  cleanups.push(
    client.addComposerPillItem({
      id: "team-pill",
      title: "Engineers",
      Component: createTeamComposerPill(client, syncHub),
    }),
  );

  cleanups.push(
    client.addComposerPillItem({
      id: "context-drift",
      title: "Context drift",
      Component: createContextDriftPill(syncHub),
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: ROUTING_TIMELINE_KIND,
      version: ROUTING_TIMELINE_VERSION,
      schema: RoutingTimelineDataSchema,
      Component: createRoutingTimelineItem(client),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-engineering-team",
      title: "Open Engineering Team",
      icon: "Users",
      context: "global",
      keywords: ["team", "engineers", "guilds", "roles", "agentic"],
      onSelect({ openScreen }) {
        openScreen({ screenId: "engineering-team" });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-workspace-team",
      title: "Open Workspace Engineering Team",
      icon: "Users",
      context: "workspace",
      keywords: ["team", "engineers", "guilds", "workspace"],
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "team" });
      },
    }),
  );

  cleanups.push(registerWorkspaceTeamHeaderButtons(client, syncHub));
  cleanups.push(registerTeamSlashCommands(client, syncHub));

  return async () => {
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch {
        // Ignore cleanup errors during teardown.
      }
    }
    syncHub.dispose();
  };
}
