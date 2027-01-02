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
import { createComposerWorkerPicker } from "./client/composer-worker-picker";
import { createContextDriftPill } from "./client/context-drift-notice";
import { FactoryScreen } from "./client/factory-screen";
import { FactoryWorkspacePanel } from "./client/factory-workspace-panel";
import { createFactorySyncHub, withFactorySyncHub } from "./client/host-data";
import { messages, useFactoryTranslation } from "./client/i18n";
import { NewWorkspaceProjectTracker } from "./client/project-context-store";
import { createRoutingTimelineItem } from "./client/routing-timeline-item";
import { registerFactorySlashCommands } from "./client/slash-commands";
import { createWorkforceComposerPill } from "./client/workforce-composer-pill";
import { registerWorkspaceFactoryHeaderButtons } from "./client/workspace-header-factory";
import {
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  RoutingTimelineDataSchema,
} from "./shared/types";

const FACTORY_TITLE = messages.message("nav.factory");
const FACTORY_WORKFORCE_TITLE = messages.message("nav.factoryWorkforce");

function FactorySidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Factory"
      active={currentScreen?.screenId === "factory"}
      onPress={() => openScreen({ screenId: "factory" })}
    />
  );
}

function createFactorySettingsScreen(client: PluginClientContext) {
  return function FactorySettingsScreen(_props: PluginSurfaceProps) {
    const { t } = useFactoryTranslation();
    return (
      <SettingsSection title={t("nav.factory")}>
        <SettingsCard>
          <SettingsAction
            label={t("nav.factory")}
            hint={t("settings.hint")}
            actionLabel={t("command.openFactory")}
            onPress={() => client.openScreen({ screenId: "factory" })}
          />
        </SettingsCard>
      </SettingsSection>
    );
  };
}

export default function contribute(client: PluginClientContext) {
  const cleanups: PluginCleanup[] = [];
  const syncHub = createFactorySyncHub(client);

  cleanups.push(
    client.addScreen({
      id: "factory",
      title: FACTORY_TITLE,
      Component: withFactorySyncHub(syncHub, FactoryScreen),
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "general",
      title: messages.message("nav.general"),
      icon: "Factory",
      Component: createFactorySettingsScreen(client),
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "factory",
      title: FACTORY_WORKFORCE_TITLE,
      Component: FactorySidebarItem,
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: "factory",
      title: FACTORY_TITLE,
      icon: "Factory",
      locations: ["workspace", "explorer"],
      Component: withFactorySyncHub(syncHub, FactoryWorkspacePanel),
    }),
  );

  cleanups.push(
    client.addNewWorkspaceItem({
      id: "project-tracker",
      Component: withFactorySyncHub(syncHub, NewWorkspaceProjectTracker),
    }),
  );

  cleanups.push(
    client.addComposerItem({
      id: "worker-picker",
      Component: withFactorySyncHub(syncHub, createComposerWorkerPicker(client)),
    }),
  );

  cleanups.push(
    client.addComposerPillItem({
      id: "workforce-pill",
      title: messages.message("nav.workers"),
      Component: createWorkforceComposerPill(client, syncHub),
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
      id: "open-factory",
      title: messages.message("command.openFactory"),
      icon: "Factory",
      context: "global",
      keywords: ["factory", "workforce", "workers", "teams", "roles", "agentic"],
      onSelect({ openScreen }) {
        openScreen({ screenId: "factory" });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-workspace-factory",
      title: messages.message("command.openWorkspaceFactory"),
      icon: "Factory",
      context: "workspace",
      keywords: ["factory", "workforce", "workers", "teams", "workspace"],
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "factory" });
      },
    }),
  );

  cleanups.push(registerWorkspaceFactoryHeaderButtons(client, syncHub));
  cleanups.push(registerFactorySlashCommands(client, syncHub));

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
