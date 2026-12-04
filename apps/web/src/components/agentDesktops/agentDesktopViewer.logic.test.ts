import { describe, expect, it } from "vite-plus/test";

import {
  type AgentDesktopConnection,
  MAX_AUTOMATIC_RETRIES,
  nextAgentDesktopConnection,
} from "./agentDesktopViewer.logic";

const connecting: AgentDesktopConnection = { type: "connecting" };
const streaming: AgentDesktopConnection = { type: "streaming", width: 1920, height: 1080 };
const lost = { type: "failed", reason: "network" } as const;

describe("nextAgentDesktopConnection", () => {
  it("retries a lost stream with a backoff that doubles up to 8 s", () => {
    const delays: number[] = [];
    let current: AgentDesktopConnection = streaming;
    for (let attempt = 0; attempt < MAX_AUTOMATIC_RETRIES; attempt += 1) {
      const step = nextAgentDesktopConnection(current, lost, false);
      expect(step.next.type).toBe("retry");
      if (step.next.type === "retry") delays.push(step.next.delayMs);
      // The player reports connecting again on the retry; the count must survive it.
      current = nextAgentDesktopConnection(
        step.connection,
        { type: "connecting" },
        false,
      ).connection;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
    const given = nextAgentDesktopConnection(current, lost, false);
    expect(given).toEqual({ connection: { type: "failed", status: lost }, next: { type: "none" } });
  });

  it("starts the count over once a frame arrives", () => {
    const failed = nextAgentDesktopConnection({ type: "retrying", failures: 5 }, lost, false);
    expect(failed.connection).toEqual({ type: "retrying", failures: 6 });
    const recovered = nextAgentDesktopConnection(
      failed.connection,
      { type: "streaming", width: 640, height: 360 },
      false,
    );
    expect(nextAgentDesktopConnection(recovered.connection, lost, false).connection).toEqual({
      type: "retrying",
      failures: 1,
    });
  });

  it("mints a new media ticket before retrying when the server rejects the old one", () => {
    for (const status of [401, 403]) {
      expect(
        nextAgentDesktopConnection(connecting, { type: "failed", reason: "http", status }, false),
      ).toEqual({
        connection: { type: "retrying", failures: 1 },
        next: { type: "retry", delayMs: 1_000, refreshAccess: true },
      });
    }
  });

  it("gives up at once when the decoder cannot play the stream", () => {
    const unsupported = { type: "failed", reason: "unsupported" } as const;
    expect(nextAgentDesktopConnection(connecting, unsupported, false)).toEqual({
      connection: { type: "failed", status: unsupported },
      next: { type: "none" },
    });
  });

  it("reconnects when the encoder ends but the desktop is still listed, and stops once it closed", () => {
    expect(nextAgentDesktopConnection(streaming, { type: "ended" }, false).next).toEqual({
      type: "retry",
      delayMs: 1_000,
      refreshAccess: false,
    });
    expect(nextAgentDesktopConnection(streaming, { type: "ended" }, true)).toEqual({
      connection: streaming,
      next: { type: "none" },
    });
  });
});
