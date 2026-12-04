import { useAtomValue } from "@effect/atom-react";
import {
  playAgentDesktopVideo,
  type AgentDesktopVideoStatus,
} from "@t3tools/client-runtime/agent-desktop/video-player";
import {
  agentDesktopVideoQualityDetail,
  agentDesktopVideoQualityLabel,
} from "@t3tools/client-runtime/state/agentDesktops";
import { withDeviceHubQuery } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  AGENT_DESKTOP_VIDEO_QUALITIES,
  agentDesktopVideoUrl,
  type AgentDesktopVideoQuality,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  Maximize2Icon,
  Minimize2Icon,
  MonitorIcon,
  ScanIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { cn } from "~/lib/utils";
import {
  type AgentDesktopViewerRequest,
  agentDesktopViewerAtom,
  closeAgentDesktopViewer,
  useAgentDesktopAccess,
  useAgentDesktopState,
  useAgentDesktopVideoQuality,
} from "~/state/agentDesktops";
import { AgentDesktopThumbnail } from "./AgentDesktopThumbnail";
import {
  type AgentDesktopConnection,
  nextAgentDesktopConnection,
} from "./agentDesktopViewer.logic";

const readDocumentVisible = () => getDocumentActivity().visible;
// Older iPhone Safari has no element fullscreen at all.
const canFullscreen = () =>
  document.fullscreenEnabled === true &&
  typeof HTMLElement.prototype.requestFullscreen === "function";

export function AgentDesktopViewerHost() {
  const request = useAtomValue(agentDesktopViewerAtom);
  return request === null ? null : (
    <AgentDesktopViewerDialog key={`${request.environmentId}:${request.name}`} request={request} />
  );
}

export function AgentDesktopViewerDialog({
  request,
}: {
  readonly request: AgentDesktopViewerRequest;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, name } = request;
  const state = useAgentDesktopState(environmentId);
  const desktop = state.data?.desktops.find((entry) => entry.name === name) ?? null;
  const closed = state.data !== null && desktop === null;
  const [quality, setQuality] = useAgentDesktopVideoQuality(environmentId);
  const { access, error: accessError, refresh } = useAgentDesktopAccess(environmentId, messages);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentActivity,
    readDocumentVisible,
    readDocumentVisible,
  );
  const [connection, setConnection] = useState<AgentDesktopConnection>({ type: "connecting" });
  const [retryDelay, setRetryDelay] = useState<number | null>(null);
  const [rejectedTicket, setRejectedTicket] = useState<string | null>(null);
  const route =
    access !== null && !closed ? JSON.stringify([access.httpBase, access.credentials]) : null;
  const [previousRoute, setPreviousRoute] = useState(route);
  if (route !== previousRoute) {
    setPreviousRoute(route);
    setConnection({ type: "connecting" });
    setRetryDelay(null);
  } else if (!documentVisible && connection.type === "streaming") {
    // Resuming will start a fresh request, which needs usable access.
    setConnection({ type: "connecting" });
  }
  const ticket =
    access !== null && !access.credentials ? withDeviceHubQuery(access.httpBase, access) : null;
  const url =
    access === null
      ? null
      : withDeviceHubQuery(agentDesktopVideoUrl(access.httpBase, name, quality), access);
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const stageRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wait before starting the next stream request
  useEffect(() => {
    if (retryDelay === null) return;
    const timer = setTimeout(() => setRetryDelay(null), retryDelay);
    return () => clearTimeout(timer);
  }, [retryDelay]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the browser's fullscreen element, which Escape can change without us
  useEffect(() => {
    const sync = () =>
      setFullscreen(stageRef.current !== null && document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  const reconnect = () => {
    setConnection({ type: "connecting" });
    setRetryDelay(null);
  };
  const chooseQuality = (next: AgentDesktopVideoQuality) => {
    if (next === quality) return;
    setConnection({ type: "connecting" });
    setRetryDelay(null);
    setQuality(next);
  };
  const onStatus = (status: AgentDesktopVideoStatus, playerTicket: string | null) => {
    const step = nextAgentDesktopConnection(connection, status, closed);
    setConnection(step.connection);
    if (step.next.type !== "retry") return;
    if (step.next.refreshAccess && playerTicket !== null) {
      setRejectedTicket(playerTicket);
      if (playerTicket === ticket) refresh();
    }
    setRetryDelay(step.next.delayMs);
  };
  const toggleFullscreen = () => {
    if (!canFullscreen()) return;
    if (fullscreen) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void stageRef.current?.requestFullscreen().catch(() => undefined);
  };

  const unsupported =
    !closed &&
    connection.type === "failed" &&
    connection.status.type === "failed" &&
    connection.status.reason === "unsupported";
  const playing =
    url !== null &&
    (ticket === null || ticket !== rejectedTicket) &&
    route !== null &&
    documentVisible &&
    retryDelay === null &&
    (accessError === null || connection.type === "streaming") &&
    connection.type !== "failed";
  const title = desktop?.threadTitle ? `${name} · ${desktop.threadTitle}` : name;
  const apps = desktop?.apps.map((app) => app.title || app.className).join(", ") ?? "";
  const subtitle = [desktop?.projectTitle, apps].filter(Boolean).join(" · ");
  const qualityLabel = agentDesktopVideoQualityLabel(quality, messages);

  const failureText = (status: AgentDesktopVideoStatus) =>
    status.type === "failed" && status.reason === "http"
      ? gt`The desktop's video could not load (HTTP ${{ status: String(status.status ?? 0) }}).`
      : gt`The connection to the desktop was lost.`;

  const notice = closed ? (
    <>
      <p className="text-sm text-white/80">{gt`This desktop was closed.`}</p>
      <Button variant="secondary" size="sm" onClick={closeAgentDesktopViewer}>
        {gt({ context: "button, closes the desktop viewer" })`Close`}
      </Button>
    </>
  ) : accessError !== null && connection.type !== "streaming" ? (
    <>
      <p className="select-text text-sm text-white/80">{accessError}</p>
      <Button variant="secondary" size="sm" onClick={refresh}>
        {gt`Retry`}
      </Button>
    </>
  ) : unsupported ? null : connection.type === "failed" ? (
    <>
      <p className="text-sm text-white/80">{failureText(connection.status)}</p>
      <Button variant="secondary" size="sm" onClick={reconnect}>
        {gt`Reconnect`}
      </Button>
    </>
  ) : connection.type === "streaming" ? null : (
    <>
      <Spinner size="lg" />
      <p aria-live="polite" className="text-sm text-white/80">
        {connection.type === "retrying" ? gt`Reconnecting…` : gt`Connecting to desktop…`}
      </p>
    </>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeAgentDesktopViewer();
      }}
    >
      <DialogPopup
        className="h-[min(90vh,64rem)] max-w-[min(94vw,112rem)] overflow-hidden"
        showCloseButton={false}
        bottomStickOnMobile={false}
      >
        <div className="flex min-w-0 items-center gap-1 border-b px-3 py-2">
          <MonitorIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="sr-only">{title}</DialogTitle>
          <div aria-hidden className="min-w-0 flex-1 px-1">
            <p className="truncate text-sm font-medium">{title}</p>
            {subtitle ? <p className="truncate text-xs text-muted-foreground">{subtitle}</p> : null}
          </div>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={gt`Video quality: ${{ quality: qualityLabel }}`}
                />
              }
            >
              <SlidersHorizontalIcon aria-hidden />
              <span className="max-sm:hidden">{qualityLabel}</span>
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuGroup>
                <MenuGroupLabel>{gt`Video quality`}</MenuGroupLabel>
                <MenuRadioGroup
                  value={quality}
                  onValueChange={(value) => {
                    const next = AGENT_DESKTOP_VIDEO_QUALITIES.find((step) => step === value);
                    if (next !== undefined) chooseQuality(next);
                  }}
                >
                  {AGENT_DESKTOP_VIDEO_QUALITIES.map((step) => (
                    <MenuRadioItem key={step} value={step} closeOnClick>
                      <span className="flex flex-col">
                        <span>{agentDesktopVideoQualityLabel(step, messages)}</span>
                        <span className="text-xs text-muted-foreground">
                          {agentDesktopVideoQualityDetail(step, messages)}
                        </span>
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
            </MenuPopup>
          </Menu>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={zoom === "fit" ? gt`Show at actual size` : gt`Fit to window`}
            aria-pressed={zoom === "actual"}
            onClick={() => setZoom((value) => (value === "fit" ? "actual" : "fit"))}
          >
            <ScanIcon aria-hidden />
          </Button>
          {canFullscreen() ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={fullscreen ? gt`Exit full screen` : gt`Full screen`}
              onClick={toggleFullscreen}
            >
              {fullscreen ? <Minimize2Icon aria-hidden /> : <Maximize2Icon aria-hidden />}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Close desktop viewer`}
            onClick={closeAgentDesktopViewer}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
        <div
          ref={stageRef}
          data-agent-desktop-stage
          onDoubleClick={toggleFullscreen}
          className="relative flex min-h-0 flex-1 bg-black"
        >
          {unsupported ? (
            <AgentDesktopThumbnail
              environmentId={environmentId}
              name={name}
              className="absolute inset-0"
            />
          ) : playing ? (
            <div
              className={cn("flex min-h-0 min-w-0 flex-1", zoom === "actual" && "overflow-auto")}
            >
              <AgentDesktopVideo
                // Not keyed by the ticket: a renewed one must not restart a healthy stream.
                key={`${quality}#${route}`}
                url={url}
                ticket={ticket}
                credentials={access?.credentials ?? false}
                zoom={zoom}
                size={connection.type === "streaming" ? connection : null}
                onStatus={onStatus}
              />
            </div>
          ) : null}
          {unsupported ? (
            <p className="absolute inset-x-0 bottom-0 bg-black/75 px-4 py-2 text-center text-xs text-white/85">
              {gt`This app cannot decode the desktop's H.264 video, so it shows a still picture once a second.`}
            </p>
          ) : null}
          {notice === null ? null : (
            <div
              className={cn(
                "absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center text-white/80",
                connection.type !== "streaming" && "bg-black",
              )}
            >
              {notice}
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function AgentDesktopVideo(props: {
  readonly url: string;
  readonly ticket: string | null;
  readonly credentials: boolean;
  readonly zoom: "fit" | "actual";
  readonly size: { readonly width: number; readonly height: number } | null;
  readonly onStatus: (status: AgentDesktopVideoStatus, playerTicket: string | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onStatus = useStableCallback(props.onStatus);
  // The ticket in the URL is checked only when the request starts, so the first one is kept.
  const [{ url, ticket }] = useState({ url: props.url, ticket: props.ticket });
  const { credentials } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the WebCodecs player is an external stream bound to this canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const player = playAgentDesktopVideo({
      url,
      canvas,
      credentials: credentials ? "include" : "same-origin",
      onStatus: (status) => onStatus(status, ticket),
    });
    return () => player.stop();
  }, [url, ticket, credentials, onStatus]);
  // Actual size maps one video pixel to one screen pixel, so text stays sharp on scaled displays.
  const actualWidth =
    props.zoom === "actual" && props.size !== null
      ? props.size.width / window.devicePixelRatio
      : null;
  return (
    <canvas
      ref={canvasRef}
      className={cn(
        props.zoom === "fit" ? "min-h-0 min-w-0 flex-1 object-contain" : "m-auto max-w-none",
      )}
      style={actualWidth === null ? undefined : { width: `${actualWidth}px` }}
    />
  );
}
