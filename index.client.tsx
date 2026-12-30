import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AutoResumeScreen } from "./client/reservations/screen";
import { ProviderSettingsScreen } from "./client/settings/settings";
import { installConversationControls } from "./client/reservations/conversations";
import { ConversationControls } from "./client/reservations/conversation";

// This ID must not change: it is part of the link `/plugin/usage-auto-resume/scheduled`, which users may have saved.
const SCREEN_ID = "scheduled";

function AutoResumeItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="AlarmClock"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeConversations = installConversationControls(client, ConversationControls);
  const removeSettings = client.addSettingsScreen({
    id: "providers",
    title: "Settings",
    icon: "AlarmClock",
    Component: ProviderSettingsScreen,
  });
  const removeScreen = client.addScreen({
    id: SCREEN_ID,
    title: "Auto Resume",
    Component: AutoResumeScreen,
  });
  const removeSidebarItem = client.addSidebarHeaderItem({
    id: SCREEN_ID,
    title: "Auto Resume",
    Component: AutoResumeItem,
  });
  return async () => {
    removeConversations();
    await removeSettings();
    await removeSidebarItem();
    await removeScreen();
  };
}
