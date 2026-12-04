import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { playAgentDesktopVideo, type AgentDesktopVideoStatus } from "./videoPlayer.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("playAgentDesktopVideo", () => {
  it("gives up on a connection that never answers with headers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("VideoDecoder", function VideoDecoder() {});
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const statuses: Array<AgentDesktopVideoStatus> = [];
    playAgentDesktopVideo({
      url: "https://host/api/agent-desktops/one/video.avcc?quality=low",
      canvas: {} as HTMLCanvasElement,
      credentials: "omit",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(statuses).toEqual([{ type: "connecting" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(statuses).toEqual([{ type: "connecting" }, { type: "failed", reason: "stalled" }]);
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
  });

  it("reports a closed desktop as ended", async () => {
    vi.stubGlobal("VideoDecoder", function VideoDecoder() {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const ended = new Promise<AgentDesktopVideoStatus>((resolve) =>
      playAgentDesktopVideo({
        url: "https://host/api/agent-desktops/gone/video.avcc?quality=low",
        canvas: {} as HTMLCanvasElement,
        credentials: "omit",
        onStatus: (status) => status.type !== "connecting" && resolve(status),
      }),
    );
    expect(await ended).toEqual({ type: "ended" });
  });
});
