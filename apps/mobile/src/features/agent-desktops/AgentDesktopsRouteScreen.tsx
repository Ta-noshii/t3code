import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { threadAgentDesktops } from "@t3tools/client-runtime/state/agentDesktops";
import type { AgentDesktop, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAgentDesktopState } from "../../state/agentDesktops";
import { useServerConfigs } from "../../state/entities";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AgentDesktopThumbnail } from "./AgentDesktopThumbnail";
import { useOpenAgentDesktop } from "./AgentDesktopViewerRouteScreen";

type AgentDesktopsRouteParams =
  | {
      /** With `threadId`, lists only the desktops of that thread and its subagents. */
      readonly environmentId?: string;
      readonly threadId?: string;
    }
  | undefined;

/** Opened from a thread: that thread's desktops, under the thread's own bar. */
export function AgentDesktopsRouteScreen({ route }: StaticScreenProps<AgentDesktopsRouteParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar title={gt`Agent desktops`} onBack={() => navigation.goBack()} />
      <ScreenContent>
        <AgentDesktopList
          filter={route.params?.environmentId && route.params.threadId ? route.params : null}
        />
      </ScreenContent>
    </View>
  );
}

/** Every desktop, as a Settings page so the Settings columns stay open beside it. */
export function SettingsAgentDesktopsRouteScreen() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Agent desktops`}>
      <AgentDesktopList filter={null} />
    </SettingsScreen>
  );
}

function AgentDesktopList(props: {
  readonly filter: { readonly environmentId?: string; readonly threadId?: string } | null;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const configs = useServerConfigs();
  const { filter } = props;
  const environments = [...configs]
    .filter(([environmentId, config]) =>
      filter === null
        ? config.environment.capabilities.agentDesktops === true
        : environmentId === filter.environmentId,
    )
    .map(([environmentId, config]) => ({ environmentId, label: config.environment.label }));
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      {environments.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No agent desktops`}
          detail={gt`Agent desktops show up here when an agent opens one on a Linux machine that has the agent-desktop tool.`}
        />
      ) : (
        environments.map(({ environmentId, label }) => (
          <EnvironmentDesktops
            key={environmentId}
            environmentId={environmentId}
            threadId={filter?.threadId ?? null}
            label={environments.length > 1 ? label : null}
          />
        ))
      )}
    </ScrollView>
  );
}

function EnvironmentDesktops(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string | null;
  readonly label: string | null;
}) {
  const gt = useGT();
  const state = useAgentDesktopState(props.environmentId);
  const desktops =
    props.threadId === null
      ? (state.data?.desktops ?? [])
      : threadAgentDesktops(state.data, props.threadId);
  return (
    <View className="gap-3">
      {props.label !== null ? (
        <Text className="font-t3-medium text-xs uppercase text-foreground-muted">
          {props.label}
        </Text>
      ) : null}
      {state.data === null ? (
        state.error !== null ? (
          <Text selectable className="text-sm text-foreground-muted">
            {state.error}
          </Text>
        ) : (
          <AppActivityIndicator colorClassName="accent-icon" />
        )
      ) : desktops.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {state.data.supported
            ? gt`No agent desktops are open.`
            : gt`This machine cannot show agent desktops. They need Linux and the agent-desktop tool.`}
        </Text>
      ) : (
        desktops.map((desktop) => (
          <DesktopCard key={desktop.name} environmentId={props.environmentId} desktop={desktop} />
        ))
      )}
    </View>
  );
}

function DesktopCard(props: {
  readonly environmentId: EnvironmentId;
  readonly desktop: AgentDesktop;
}) {
  const gt = useGT();
  const open = useOpenAgentDesktop();
  const { desktop } = props;
  const context = [desktop.threadTitle, desktop.projectTitle].filter(Boolean).join(" · ");
  const apps = desktop.apps.map((app) => app.title || app.className).join(", ");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Watch ${{ desktop: desktop.name }}`}
      onPress={() => open(props.environmentId, desktop.name)}
      className="overflow-hidden rounded-2xl border border-border bg-card active:opacity-80"
    >
      <AgentDesktopThumbnail
        environmentId={props.environmentId}
        name={desktop.name}
        className="aspect-video w-full"
      />
      <View className="gap-0.5 px-4 py-3">
        <Text numberOfLines={1} className="font-t3-medium text-base text-foreground">
          {desktop.name}
        </Text>
        {context ? (
          <Text numberOfLines={1} className="text-sm text-foreground-muted">
            {context}
          </Text>
        ) : null}
        {apps ? (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {apps}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
