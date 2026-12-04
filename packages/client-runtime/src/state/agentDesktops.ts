import {
  AGENT_DESKTOP_VIDEO_STEPS,
  type AgentDesktop,
  type AgentDesktopState,
  type AgentDesktopVideoQuality,
  WS_METHODS,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { ConnectionTarget } from "../connection/model.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

export function createAgentDesktopEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    state: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:agent-desktops:state",
      tag: WS_METHODS.subscribeAgentDesktops,
      // The server lists desktops every few seconds for as long as anyone subscribes.
      idleTtlMs: 5_000,
    }),
  };
}

/** Desktops opened by the thread's agents, including the subagents it started. */
export function threadAgentDesktops(
  state: AgentDesktopState | null,
  threadId: string,
): ReadonlyArray<AgentDesktop> {
  return (state?.desktops ?? []).filter((desktop) =>
    desktop.threadIds.some((id) => id === threadId),
  );
}

/**
 * A relay hop carries every byte through T3 Connect and often a phone network, so it starts at
 * Medium; direct connections (LAN, Tailscale) start at High.
 */
export function defaultAgentDesktopVideoQuality(
  target: ConnectionTarget["_tag"] | null,
): AgentDesktopVideoQuality {
  return target === "RelayConnectionTarget" ? "medium" : "high";
}

export function agentDesktopVideoQualityLabel(
  quality: AgentDesktopVideoQuality,
  resolve: M = mFallback,
) {
  switch (quality) {
    case "source":
      return resolve(msg({ context: "video quality: the original, unscaled picture" })`Source`);
    case "high":
      return resolve(msg({ context: "video quality" })`High`);
    case "medium":
      return resolve(msg({ context: "video quality" })`Medium`);
    case "low":
      return resolve(msg("Data saver"));
  }
}

export function agentDesktopVideoQualityDetail(
  quality: AgentDesktopVideoQuality,
  resolve: M = mFallback,
) {
  const { maxWidth, fps, maxKbps } = AGENT_DESKTOP_VIDEO_STEPS[quality];
  const megabits = (maxKbps / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 });
  return maxWidth === null
    ? resolve(msg`Full size, up to ${{ fps }} fps, up to ${{ megabits }} Mbit/s`)
    : resolve(msg`${{ width: maxWidth }} px wide, ${{ fps }} fps, up to ${{ megabits }} Mbit/s`);
}
