import { IOS_TAB, iosRouteAgent, iosTabOfGroup } from "@repo/features/ios-app-links";
import {
  CallAccessory,
  GLYPH,
  useColors,
  useWindowSizeClass,
  WINDOW_SIZE_CLASS,
} from "@repo/ui-native";
import { useQuickActionRouting } from "expo-quick-actions/router";
import { Slot, usePathname, useRouter, useSegments } from "expo-router";
import { NativeTabs } from "expo-router/native-tabs";
import { useEffect, useState } from "react";
import { useAccountFiles } from "../../../account-files.js";
import { useDmsBadge } from "../../../agents/use-dms.js";
import { useInboxChoosingOn } from "../../../inbox/inbox-choosing.js";
import { useInboxShown, useKeepInboxShown } from "../../../inbox/inbox-shown.js";
import { useInboxTabBadge } from "../../../inbox/use-inbox-feed.js";
import { useMemberPicturesFollow } from "../../../member-pictures.js";
import { useNewTaskAfterSetup } from "../../../setup/setup-place.js";
import { APP_SIDEBAR, useSidebarChoiceLapse } from "../../../sidebar-shown.js";
import { SPLIT_TAB } from "../../../split-route.js";
import { useTabSurfaceOpen } from "../../../surface-open.js";
import { tabGroupOf, tabSegmentsOf, useKeepStandingTab } from "../../../tab-route.js";
import { useStandingCallCard } from "../../../voice-call.js";

function CallWayBack({ shown }: { readonly shown: string | undefined }) {
  const placement = NativeTabs.BottomAccessory.usePlacement();
  const standing = useStandingCallCard(shown);

  if (standing === undefined) return null;

  return (
    <CallAccessory call={standing.card} inline={placement === "inline"} onOpen={standing.open} />
  );
}

function useInboxListStands(segments: readonly string[]): boolean {
  const [group, first, ...rest] = tabSegmentsOf(segments);
  const tab = iosTabOfGroup(group);
  const stands = tab === IOS_TAB.INBOX && first === tab && rest.length <= 1;
  const [kept, keep] = useState(stands);

  useEffect(() => {
    if (tab !== undefined) keep(stands);
  }, [tab, stands]);

  return tab === undefined ? kept : stands;
}

export default function TabsLayout() {
  return APP_SIDEBAR ? <PlacesSlot /> : <AppTabs />;
}

function useTabsKept(): readonly string[] {
  useKeepInboxShown(useInboxShown());
  useMemberPicturesFollow();
  useAccountFiles();
  useSidebarChoiceLapse();
  useNewTaskAfterSetup();
  useQuickActionRouting();
  const segments: readonly string[] = useSegments();
  useTabSurfaceOpen(iosTabOfGroup(tabGroupOf(segments)));
  useKeepStandingTab();

  return segments;
}

function PlacesSlot() {
  const segments = useTabsKept();
  const inboxShown = useInboxShown();
  const router = useRouter();
  const onInbox = iosTabOfGroup(tabGroupOf(segments)) === IOS_TAB.INBOX;

  useEffect(() => {
    if (!inboxShown && onInbox) router.navigate(SPLIT_TAB.TASKS);
  }, [inboxShown, onInbox, router]);

  return <Slot />;
}

function AppTabs() {
  const colors = useColors();
  const inboxShown = useInboxShown();
  const waiting = useInboxTabBadge();
  const unreadDms = useDmsBadge();
  const segments = useTabsKept();
  const iconOnly = useWindowSizeClass() === WINDOW_SIZE_CLASS.COMPACT;
  const pathname = usePathname();
  const inboxListStands = useInboxListStands(segments);
  const shownAgent = iosRouteAgent(pathname);
  const calling = useStandingCallCard(shownAgent) !== undefined;
  const choosing = useInboxChoosingOn() && inboxListStands;

  return (
    <NativeTabs
      hidden={iconOnly && choosing}
      minimizeBehavior="onScrollDown"
      sidebarAdaptable
      tintColor={colors.ACCENT}
      badgeBackgroundColor={colors.ATTENTION_FILL}
      badgeTextColor={colors.ON_ACCENT}
    >
      {calling ? (
        <NativeTabs.BottomAccessory>
          <CallWayBack shown={shownAgent} />
        </NativeTabs.BottomAccessory>
      ) : null}
      <NativeTabs.Trigger
        name="(inbox)"
        hidden={!inboxShown}
        accessibilityLabel="Activity"
        testID="activity-tab"
      >
        <NativeTabs.Trigger.Icon xcasset={GLYPH.ACTIVITY} />
        <NativeTabs.Trigger.Label>Activity</NativeTabs.Trigger.Label>
        {waiting === 0 ? null : (
          <NativeTabs.Trigger.Badge>{String(waiting)}</NativeTabs.Trigger.Badge>
        )}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(tasks)" accessibilityLabel="Tasks" testID="tasks-tab">
        <NativeTabs.Trigger.Icon xcasset={GLYPH.TASK} />
        <NativeTabs.Trigger.Label>Tasks</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(dms)" accessibilityLabel="DMs" testID="dms-tab">
        <NativeTabs.Trigger.Icon xcasset={GLYPH.DMS} />
        <NativeTabs.Trigger.Label>DMs</NativeTabs.Trigger.Label>
        {unreadDms === 0 ? null : (
          <NativeTabs.Trigger.Badge>{String(unreadDms)}</NativeTabs.Trigger.Badge>
        )}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger
        name="(automations)"
        accessibilityLabel="Automations"
        testID="automations-tab"
      >
        <NativeTabs.Trigger.Icon xcasset={GLYPH.AUTOMATION} />
        <NativeTabs.Trigger.Label>Automations</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger
        name="(search)"
        role="search"
        disableAutomaticSearchActivation
        prominent
        accessibilityLabel="Search"
        testID="search-tab"
      >
        <NativeTabs.Trigger.Icon sf="magnifyingglass" />
        <NativeTabs.Trigger.Label>Search</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
