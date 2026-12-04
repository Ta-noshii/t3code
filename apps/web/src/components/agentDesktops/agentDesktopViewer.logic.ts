import type { AgentDesktopVideoStatus } from "@t3tools/client-runtime/agent-desktop/video-player";

export type AgentDesktopConnection =
  | { readonly type: "connecting" }
  | { readonly type: "streaming"; readonly width: number; readonly height: number }
  | { readonly type: "retrying"; readonly failures: number }
  | { readonly type: "failed"; readonly status: AgentDesktopVideoStatus };

export type AgentDesktopConnectionStep = {
  readonly connection: AgentDesktopConnection;
  /** `retry` reconnects after `delayMs`, first minting a new media ticket when `refreshAccess`. */
  readonly next:
    | { readonly type: "none" }
    | { readonly type: "retry"; readonly delayMs: number; readonly refreshAccess: boolean };
};

// Retries back off from 1 s to 8 s; after this many in a row the viewer asks before trying again.
export const MAX_AUTOMATIC_RETRIES = 6;

function retryDelayMs(failures: number) {
  return Math.min(1_000 * 2 ** (failures - 1), 8_000);
}

/** What the viewer shows, and does next, after the player reports `status`. */
export function nextAgentDesktopConnection(
  current: AgentDesktopConnection,
  status: AgentDesktopVideoStatus,
  desktopClosed: boolean,
): AgentDesktopConnectionStep {
  const stay = { connection: current, next: { type: "none" } } as const;
  switch (status.type) {
    case "connecting":
      return current.type === "streaming"
        ? { connection: { type: "connecting" }, next: { type: "none" } }
        : stay;
    case "streaming":
      return {
        connection: { type: "streaming", width: status.width, height: status.height },
        next: { type: "none" },
      };
    case "ended":
    case "failed": {
      // The stream ends when the encoder stops; a desktop that is still listed gets a new one.
      if (status.type === "ended" && desktopClosed) return stay;
      if (status.type === "failed" && status.reason === "unsupported") {
        return { connection: { type: "failed", status }, next: { type: "none" } };
      }
      const failures = current.type === "retrying" ? current.failures + 1 : 1;
      if (failures > MAX_AUTOMATIC_RETRIES) {
        return { connection: { type: "failed", status }, next: { type: "none" } };
      }
      // An expired media ticket answers 401. A cookie connection has no ticket to renew, so the
      // refresh changes nothing and the retry still has to happen.
      const refreshAccess =
        status.type === "failed" && (status.status === 401 || status.status === 403);
      return {
        connection: { type: "retrying", failures },
        next: { type: "retry", delayMs: retryDelayMs(failures), refreshAccess },
      };
    }
  }
}
