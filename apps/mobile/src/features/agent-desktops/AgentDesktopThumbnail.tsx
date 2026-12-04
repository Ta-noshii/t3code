import { useIsFocused } from "@react-navigation/native";
import { withDeviceHubQuery } from "@t3tools/client-runtime/state/deviceHubAccess";
import { agentDesktopStillUrl, type EnvironmentId } from "@t3tools/contracts";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { useAppForeground } from "../../lib/appState";
import { useAgentDesktopAccess } from "../../state/agentDesktops";

const FRAME_INTERVAL_MS = 1_000;
const ACCESS_REFRESH_INTERVAL_MS = 10_000;

/**
 * A still of the desktop, replaced about once a second while the screen is in front. The next
 * still is requested only after the last one loaded, so a slow link never piles up requests.
 */
export function AgentDesktopThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly className?: string;
}) {
  const { access, refresh } = useAgentDesktopAccess(props.environmentId);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const live = focused && foreground && access !== null;
  const [frame, setFrame] = useState(0);
  const [settled, setSettled] = useState(-1);
  const refreshedAt = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paces the still polling timer against loads and screen focus
  useEffect(() => {
    if (!live || settled < frame) return;
    const timer = setTimeout(() => setFrame(settled + 1), FRAME_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [live, settled, frame]);
  const uri =
    access === null
      ? null
      : withDeviceHubQuery(agentDesktopStillUrl(access.httpBase, props.name), {
          ...access,
          query: { ...access.query, frame: String(frame) },
        });
  const loadedFrame = frame;
  return (
    <View className={`overflow-hidden bg-black ${props.className ?? ""}`}>
      {uri === null ? null : (
        <Image
          source={{ uri }}
          cachePolicy="none"
          contentFit="contain"
          accessibilityIgnoresInvertColors
          style={{ flex: 1 }}
          onLoad={() => setSettled(loadedFrame)}
          onError={() => {
            setSettled(loadedFrame);
            // An expired media ticket fails every still; mint a new one, but not on every failure.
            if (Date.now() - refreshedAt.current < ACCESS_REFRESH_INTERVAL_MS) return;
            refreshedAt.current = Date.now();
            refresh();
          }}
        />
      )}
    </View>
  );
}
