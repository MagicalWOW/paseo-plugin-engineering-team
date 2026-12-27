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
import { messages, useTeamTranslation } from "./client/i18n";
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

const ENGINEERING_TEAM_TITLE = messages.message("nav.engineeringTeam");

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
    const { t } = useTeamTranslation();
    return (
      <SettingsSection title={t("nav.engineeringTeam")}>
        <SettingsCard>
          <SettingsAction
            label={t("nav.engineeringTeam")}
            hint={t("settings.hint")}
            actionLabel={t("command.openEngineeringTeam")}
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
      title: ENGINEERING_TEAM_TITLE,
      Component: withTeamSyncHub(syncHub, TeamScreen),
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "general",
      title: messages.message("nav.general"),
      icon: "Users",
      Component: createEngineeringTeamSettingsScreen(client),
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "engineering-team",
      title: ENGINEERING_TEAM_TITLE,
      Component: EngineeringTeamSidebarItem,
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: "team",
      title: ENGINEERING_TEAM_TITLE,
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
      title: messages.message("nav.engineers"),
      Component: createTeamComposerPill(client, syncHub),
    }),
  );

  cleanups.push(
    client.addComposerPillItem({
      id: "context-drift",
      title: messages.message("nav.contextDrift"),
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
      title: messages.message("command.openEngineeringTeam"),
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
      title: messages.message("command.openWorkspaceTeam"),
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
