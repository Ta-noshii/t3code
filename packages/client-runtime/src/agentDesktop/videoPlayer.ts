// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers -- This WebView player runs without an Effect runtime.

import { createCanvasFrameSink } from "../device/frame.ts";
import { AvccDemuxer, avcCodecString } from "../device/stream.ts";

export type AgentDesktopVideoStatus =
  | { readonly type: "connecting" }
  | { readonly type: "streaming"; readonly width: number; readonly height: number }
  /** The server ended the stream: the desktop closed or its encoder stopped. */
  | { readonly type: "ended" }
  | {
      readonly type: "failed";
      readonly reason: "http" | "network" | "stalled" | "decoder" | "unsupported";
      readonly status?: number;
    };

// A desktop that does not change still gets a keyframe every two seconds.
const STALL_TIMEOUT_MS = 6_000;
const MAX_DECODE_QUEUE = 8;

/**
 * Plays the server's AVCC video (the device hub's `stream.avcc` framing) into a canvas with
 * WebCodecs. Late frames are dropped up to the next keyframe rather than queued.
 */
export function playAgentDesktopVideo(input: {
  readonly url: string;
  readonly canvas: HTMLCanvasElement;
  readonly credentials: RequestCredentials;
  readonly onStatus: (status: AgentDesktopVideoStatus) => void;
}) {
  const controller = new AbortController();
  const sink = createCanvasFrameSink(input.canvas);
  let decoder: VideoDecoder | null = null;
  let awaitingKeyframe = true;
  let streaming = false;
  let timestamp = 0;
  let stopped = false;
  let finished = false;
  const closeDecoder = () => {
    try {
      decoder?.close();
    } catch {}
    decoder = null;
  };
  const finish = (status: AgentDesktopVideoStatus) => {
    if (stopped || finished) return;
    finished = true;
    controller.abort();
    closeDecoder();
    input.onStatus(status);
  };

  const configure = async (description: Uint8Array) => {
    awaitingKeyframe = true;
    const config: VideoDecoderConfig = {
      codec: avcCodecString(description),
      description,
      optimizeForLatency: true,
    };
    const support = await VideoDecoder.isConfigSupported(config).catch(() => null);
    if (!support?.supported) return finish({ type: "failed", reason: "unsupported" });
    closeDecoder();
    decoder = new VideoDecoder({
      output: (frame) => {
        try {
          if (stopped) return;
          sink.present(frame, frame.displayWidth, frame.displayHeight);
          if (!streaming) {
            streaming = true;
            input.onStatus({
              type: "streaming",
              width: frame.displayWidth,
              height: frame.displayHeight,
            });
          }
        } finally {
          frame.close();
        }
      },
      error: () => finish({ type: "failed", reason: "decoder" }),
    });
    decoder.configure(config);
  };

  const decode = (key: boolean, data: Uint8Array) => {
    if (!decoder || decoder.state !== "configured") return;
    if (!key && (awaitingKeyframe || decoder.decodeQueueSize > MAX_DECODE_QUEUE)) {
      awaitingKeyframe = true;
      return;
    }
    awaitingKeyframe = false;
    try {
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data }));
    } catch {
      finish({ type: "failed", reason: "decoder" });
    }
    timestamp += 33_333;
  };

  const run = async () => {
    input.onStatus({ type: "connecting" });
    if (typeof VideoDecoder === "undefined")
      return finish({ type: "failed", reason: "unsupported" });
    // A connection that never answers with headers would otherwise wait forever.
    const startup = setTimeout(
      () => finish({ type: "failed", reason: "stalled" }),
      STALL_TIMEOUT_MS,
    );
    const response = await fetch(input.url, {
      signal: controller.signal,
      cache: "no-store",
      credentials: input.credentials,
    }).catch(() => null);
    clearTimeout(startup);
    if (stopped || finished) return;
    if (!response?.ok || !response.body) {
      return finish(
        response === null
          ? { type: "failed", reason: "network" }
          : response.status === 404
            ? { type: "ended" }
            : { type: "failed", reason: "http", status: response.status },
      );
    }
    const reader = response.body.getReader();
    const demuxer = new AvccDemuxer();
    for (;;) {
      const stall = setTimeout(
        () => finish({ type: "failed", reason: "stalled" }),
        STALL_TIMEOUT_MS,
      );
      const result = await reader.read().catch(() => null);
      clearTimeout(stall);
      if (stopped || finished) return;
      if (result === null) return finish({ type: "failed", reason: "network" });
      if (result.done) return finish({ type: "ended" });
      for (const chunk of demuxer.push(result.value)) {
        if (chunk.type === "description") await configure(chunk.payload);
        else if (chunk.type === "keyframe" || chunk.type === "delta") {
          decode(chunk.type === "keyframe", chunk.payload);
        }
        if (stopped || finished) return;
      }
    }
  };
  void run();

  return {
    stop() {
      stopped = true;
      controller.abort();
      closeDecoder();
    },
  };
}
