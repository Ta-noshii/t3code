import { withDeviceHubQuery } from "@t3tools/client-runtime/state/deviceHubAccess";
import { agentDesktopStillUrl, type EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";
import { useAgentDesktopAccess } from "~/state/agentDesktops";

const FRAME_INTERVAL_MS = 1_000;
const ACCESS_REFRESH_INTERVAL_MS = 10_000;

const readDocumentVisible = () => getDocumentActivity().visible;

/**
 * A still of the desktop, replaced about once a second while it is on screen in a visible tab.
 * The next still is requested only after the last one settled, so a slow link never piles up
 * requests.
 */
export function AgentDesktopThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly className?: string;
}) {
  const { access, error, refresh } = useAgentDesktopAccess(props.environmentId);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentActivity,
    readDocumentVisible,
    readDocumentVisible,
  );
  const [inView, setInView] = useState(false);
  const visible = documentVisible && inView;
  const live = visible && access !== null && error === null;
  const [frame, setFrame] = useState(0);
  const [settled, setSettled] = useState(-1);
  const refreshedAt = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paces the still polling timer against loads, tab visibility and scrolling
  useEffect(() => {
    if (!live || settled < frame) return;
    const timer = setTimeout(() => setFrame(settled + 1), FRAME_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [live, settled, frame]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries a failed media ticket lookup while the still is on screen
  useEffect(() => {
    if (!visible || error === null) return;
    const timer = setInterval(refresh, ACCESS_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [visible, error, refresh]);
  const src =
    access === null
      ? null
      : withDeviceHubQuery(agentDesktopStillUrl(access.httpBase, props.name), {
          ...access,
          query: { ...access.query, frame: String(frame) },
        });
  // Off screen or in a hidden tab the last still stays, and a renewed ticket requests nothing.
  const [shownSrc, setShownSrc] = useState<string | null>(null);
  if (live && src !== null && src !== shownSrc) setShownSrc(src);
  const loadedFrame = frame;
  return (
    <div
      ref={(element) =>
        element === null
          ? undefined
          : observeIntersection(element, (entry) => setInView(entry.isIntersecting))
      }
      className={cn("overflow-hidden bg-black", props.className)}
    >
      {shownSrc === null ? null : (
        <img
          src={shownSrc}
          alt=""
          draggable={false}
          className="size-full object-contain"
          onLoad={() => setSettled(loadedFrame)}
          onError={() => {
            setSettled(loadedFrame);
            if (!live) return;
            // An expired media ticket fails every still; mint a new one, but not on every failure.
            if (Date.now() - refreshedAt.current < ACCESS_REFRESH_INTERVAL_MS) return;
            refreshedAt.current = Date.now();
            refresh();
          }}
        />
      )}
    </div>
  );
}
