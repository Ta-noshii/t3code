import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { AgentDesktopVideoStatus } from "@t3tools/client-runtime/agent-desktop/video-player";
import {
  agentDesktopVideoQualityDetail,
  agentDesktopVideoQualityLabel,
  defaultAgentDesktopVideoQuality,
} from "@t3tools/client-runtime/state/agentDesktops";
import { withDeviceHubQuery } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  AGENT_DESKTOP_VIDEO_QUALITIES,
  agentDesktopVideoUrl,
  EnvironmentId,
  type AgentDesktopVideoQuality,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { Menu } from "../../components/ui/Menu";
import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { useAppForeground } from "../../lib/appState";
import { useHardwareBack } from "../../lib/backHandler";
import {
  useAgentDesktopAccess,
  useAgentDesktopConnectionTarget,
  useAgentDesktopState,
} from "../../state/agentDesktops";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { AgentDesktopVideoView } from "./AgentDesktopVideoView";

const OVERLAY_ENTERING = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
const OVERLAY_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);
const VIDEO_BACKGROUND = "#000000";
// Retries back off from 1 s to 8 s; after this many in a row the viewer asks before trying again.
const MAX_AUTOMATIC_RETRIES = 6;

export function AgentDesktopViewerRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly desktop: string }>) {
  const navigation = useNavigation();
  return (
    <AgentDesktopViewer
      key={`${route.params.environmentId}:${route.params.desktop}`}
      environmentId={EnvironmentId.make(route.params.environmentId)}
      name={route.params.desktop}
      onClose={() => navigation.goBack()}
    />
  );
}

type Connection =
  | { readonly type: "connecting" }
  | { readonly type: "streaming" }
  | { readonly type: "retrying"; readonly failures: number }
  | { readonly type: "failed"; readonly status: AgentDesktopVideoStatus };

function AgentDesktopViewer(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const state = useAgentDesktopState(props.environmentId);
  const desktop = state.data?.desktops.find((entry) => entry.name === props.name) ?? null;
  const closed = state.data !== null && desktop === null;

  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const target = useAgentDesktopConnectionTarget(props.environmentId);
  const [chosen, setChosen] = useState<AgentDesktopVideoQuality | null>(null);
  const quality =
    chosen ??
    (AsyncResult.isSuccess(preferences) ? preferences.value.agentDesktopVideoQuality : undefined) ??
    defaultAgentDesktopVideoQuality(target);
  const chooseQuality = (next: AgentDesktopVideoQuality) => {
    setChosen(next);
    setConnection({ type: "connecting" });
    void savePreferences({ agentDesktopVideoQuality: next });
  };

  const { access, error: accessError, refresh } = useAgentDesktopAccess(props.environmentId);
  const [attempt, setAttempt] = useState(0);
  const [connection, setConnection] = useState<Connection>({ type: "connecting" });
  const [rotated, setRotated] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a pending reconnect timer when the viewer unmounts
  useEffect(
    () => () => {
      if (retryTimer.current !== null) clearTimeout(retryTimer.current);
    },
    [],
  );
  useHardwareBack(!controlsVisible, () => {
    setControlsVisible(true);
    return true;
  });

  const reconnect = () => {
    if (retryTimer.current !== null) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    setConnection({ type: "connecting" });
    setAttempt((value) => value + 1);
  };
  const onStatus = (status: AgentDesktopVideoStatus) => {
    if (status.type === "connecting") {
      if (connection.type === "streaming") setConnection({ type: "connecting" });
      return;
    }
    if (status.type === "streaming") {
      setConnection({ type: "streaming" });
      return;
    }
    // The stream ends when the encoder stops; a desktop that is still listed gets a new one.
    // Ends before any frame (an encoder that cannot start) count toward the retry limit too.
    if (status.type === "ended" && closed) return;
    const failures = connection.type === "retrying" ? connection.failures + 1 : 1;
    if (
      (status.type === "failed" && status.reason === "unsupported") ||
      failures > MAX_AUTOMATIC_RETRIES
    ) {
      setConnection({ type: "failed", status });
      return;
    }
    setConnection({ type: "retrying", failures });
    // An expired media ticket answers 401; a new ticket changes the URL, which reconnects.
    if (status.type === "failed" && (status.status === 401 || status.status === 403)) {
      refresh();
      return;
    }
    if (retryTimer.current !== null) clearTimeout(retryTimer.current);
    retryTimer.current = setTimeout(
      () => {
        retryTimer.current = null;
        setAttempt((value) => value + 1);
      },
      Math.min(1_000 * 2 ** (failures - 1), 8_000),
    );
  };

  const url =
    access === null
      ? null
      : withDeviceHubQuery(agentDesktopVideoUrl(access.httpBase, props.name, quality), access);
  const playing = url !== null && !closed && focused && foreground && connection.type !== "failed";
  const title = desktop?.threadTitle ? `${props.name} · ${desktop.threadTitle}` : props.name;
  const qualityItems = AGENT_DESKTOP_VIDEO_QUALITIES.map((step) => ({
    id: step,
    title: agentDesktopVideoQualityLabel(step, messages),
    subtitle: agentDesktopVideoQualityDetail(step, messages),
    selected: step === quality,
  }));
  const failureText = (status: AgentDesktopVideoStatus) =>
    status.type === "failed" && status.reason === "unsupported"
      ? gt`This device cannot play the desktop's video.`
      : status.type === "failed" && status.reason === "http"
        ? gt`The desktop's video could not load (HTTP ${{ status: String(status.status ?? 0) }}).`
        : gt`The connection to the desktop was lost.`;

  const notice = closed ? (
    <>
      <AppText className="text-center text-sm text-white/80">
        {gt`This desktop was closed.`}
      </AppText>
      <View className="items-center">
        <Button label={gt`Close`} tone="secondary" onPress={props.onClose} />
      </View>
    </>
  ) : accessError !== null ? (
    <>
      <AppText selectable className="text-center text-sm text-white/80">
        {accessError}
      </AppText>
      <View className="items-center">
        <Button label={gt`Retry`} tone="secondary" onPress={refresh} />
      </View>
    </>
  ) : connection.type === "failed" ? (
    <>
      <AppText className="text-center text-sm text-white/80">
        {failureText(connection.status)}
      </AppText>
      <View className="items-center">
        <Button label={gt`Reconnect`} tone="secondary" onPress={reconnect} />
      </View>
    </>
  ) : connection.type === "streaming" ? null : (
    <>
      <AppActivityIndicator color="#ffffff" />
      <AppText accessibilityLiveRegion="polite" className="text-center text-sm text-white/80">
        {connection.type === "retrying" ? gt`Reconnecting…` : gt`Connecting to desktop…`}
      </AppText>
    </>
  );

  return (
    <View className="flex-1" style={{ backgroundColor: VIDEO_BACKGROUND }}>
      {playing ? (
        <AgentDesktopVideoView
          key={`${url}#${attempt}`}
          url={url}
          credentials={access?.credentials ?? false}
          background={VIDEO_BACKGROUND}
          rotated={rotated}
          onStatus={onStatus}
        />
      ) : null}
      {notice === null ? null : (
        <View
          pointerEvents="box-none"
          className="absolute inset-0 items-center justify-center gap-4 px-6"
          style={{
            backgroundColor: connection.type === "streaming" ? undefined : VIDEO_BACKGROUND,
          }}
        >
          {notice}
        </View>
      )}
      {controlsVisible ? (
        <Animated.View
          entering={OVERLAY_ENTERING}
          exiting={OVERLAY_EXITING}
          pointerEvents="box-none"
          className="absolute inset-x-0 top-0 px-3"
          style={{ paddingTop: Math.max(insets.top, 12) }}
        >
          <GlassSurface className="flex-row items-center gap-1 p-1">
            <SheetCloseButton
              accessibilityLabel={gt`Close desktop viewer`}
              onClose={props.onClose}
            />
            <AppText numberOfLines={1} className="flex-1 text-center font-t3-medium text-sm">
              {title}
            </AppText>
            <ControlPill
              accessibilityLabel={gt`Rotate picture`}
              icon="rotate.right"
              onPress={() => setRotated((value) => !value)}
            />
            <Menu
              actions={qualityItems.map((item) => ({
                id: item.id,
                title: item.title,
                subtitle: item.subtitle,
                state: item.selected ? ("on" as const) : undefined,
              }))}
              isAnchoredToRight
              title={gt`Video quality`}
              onPressAction={({ nativeEvent }) => {
                const next = AGENT_DESKTOP_VIDEO_QUALITIES.find(
                  (step) => step === nativeEvent.event,
                );
                if (next !== undefined && next !== quality) chooseQuality(next);
              }}
            >
              <ControlPill
                icon="slider.horizontal.3"
                accessibilityLabel={gt`Video quality: ${{
                  quality: agentDesktopVideoQualityLabel(quality, messages),
                }}`}
              />
            </Menu>
            <ControlPill
              accessibilityLabel={gt`Hide desktop controls`}
              icon="chevron.up"
              onPress={() => setControlsVisible(false)}
            />
          </GlassSurface>
        </Animated.View>
      ) : (
        <View
          pointerEvents="box-none"
          className="absolute self-center"
          style={{ top: Math.max(insets.top, 12) }}
        >
          <GlassSurface className="flex-row items-center gap-1 p-1">
            <SheetCloseButton
              accessibilityLabel={gt`Close desktop viewer`}
              onClose={props.onClose}
            />
            <ControlPill
              accessibilityLabel={gt`Show desktop controls`}
              icon="chevron.down"
              onPress={() => setControlsVisible(true)}
            />
          </GlassSurface>
        </View>
      )}
    </View>
  );
}

export function useOpenAgentDesktop() {
  const navigation = useNavigation();
  return (environmentId: EnvironmentId, name: string) =>
    navigation.navigate("AgentDesktopViewer", { environmentId, desktop: name });
}
