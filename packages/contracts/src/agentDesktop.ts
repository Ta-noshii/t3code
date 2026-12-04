import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/**
 * Agent desktops are nested Hyprland sessions that agents drive on a Linux host through the
 * `agent-desktop` tool. Clients only watch them: thumbnails and video come over HTTP media routes
 * under this prefix, never over the WebSocket.
 */
export const AGENT_DESKTOP_ROUTE_PREFIX = "/api/agent-desktops";

export const AgentDesktopName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/));
export type AgentDesktopName = typeof AgentDesktopName.Type;

export const AgentDesktopApp = Schema.Struct({
  className: Schema.String,
  title: Schema.String,
});
export type AgentDesktopApp = typeof AgentDesktopApp.Type;

export const AgentDesktop = Schema.Struct({
  name: AgentDesktopName,
  /** The thread whose agent opened the desktop. */
  threadId: Schema.NullOr(ThreadId),
  /** `threadId` and the threads it runs under as a subagent, nearest first. */
  threadIds: Schema.Array(ThreadId),
  threadTitle: Schema.String,
  projectTitle: Schema.String,
  apps: Schema.Array(AgentDesktopApp),
  createdAt: Schema.Number,
});
export type AgentDesktop = typeof AgentDesktop.Type;

export const AgentDesktopState = Schema.Struct({
  /** False on hosts without the `agent-desktop` tool, where the list stays empty. */
  supported: Schema.Boolean,
  desktops: Schema.Array(AgentDesktop),
});
export type AgentDesktopState = typeof AgentDesktopState.Type;

/** Video quality steps, best first. `source` is the desktop's own size at the fastest capture rate. */
export const AgentDesktopVideoQuality = Schema.Literals(["source", "high", "medium", "low"]);
export type AgentDesktopVideoQuality = typeof AgentDesktopVideoQuality.Type;
export const AGENT_DESKTOP_VIDEO_QUALITIES = AgentDesktopVideoQuality.literals;

/** What each quality step delivers; `maxWidth` null keeps the desktop's own size. */
export const AGENT_DESKTOP_VIDEO_STEPS: Record<
  AgentDesktopVideoQuality,
  { readonly maxWidth: number | null; readonly fps: number; readonly maxKbps: number }
> = {
  source: { maxWidth: null, fps: 30, maxKbps: 12_000 },
  high: { maxWidth: 1280, fps: 30, maxKbps: 5_000 },
  medium: { maxWidth: 960, fps: 15, maxKbps: 2_000 },
  low: { maxWidth: 640, fps: 8, maxKbps: 600 },
};

/** `base` is the environment's `AGENT_DESKTOP_ROUTE_PREFIX` URL. */
export const agentDesktopStillUrl = (base: string, name: string) =>
  `${base}/${encodeURIComponent(name)}/still.jpg`;
export const agentDesktopVideoUrl = (
  base: string,
  name: string,
  quality: AgentDesktopVideoQuality,
) => `${base}/${encodeURIComponent(name)}/video.avcc?quality=${quality}`;
