/**
 * The process boundary for agent desktops: the `agent-desktop` tool lists them, `grim` captures
 * them, and ffmpeg encodes video. Rustudio playtests join the list through `RustudioSlots`.
 * Everything here spawns processes; sharing and lifetimes live in `AgentDesktops`.
 */
import {
  AGENT_DESKTOP_VIDEO_STEPS,
  AgentDesktopName,
  type AgentDesktopVideoQuality,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as RustudioSlots from "./RustudioSlots.ts";

export interface AgentDesktopEntry {
  readonly name: string;
  readonly socket: string;
  readonly instance: string;
  /** Set for a Rustudio playtest, which has no Wayland socket of its own. */
  readonly rustudio?: RustudioSlots.RustudioSlot;
  readonly createdAt: number;
  readonly thread: string | null;
  readonly threadTitle: string;
  readonly threadProject: string;
  readonly apps: ReadonlyArray<{ readonly className: string; readonly title: string }>;
}

export interface AgentDesktopVideoProfile {
  /** Output width cap; null keeps the desktop's own size. */
  readonly maxWidth: number | null;
  readonly fps: number;
  readonly maxBitrate: string;
  /** Constant-quality target: a still desktop costs almost nothing, motion is capped by `maxBitrate`. */
  readonly quality: number;
  readonly gopSeconds: number;
}

const ENCODING: Record<
  AgentDesktopVideoQuality,
  { readonly quality: number; readonly gopSeconds: number }
> = {
  source: { quality: 21, gopSeconds: 1 },
  high: { quality: 23, gopSeconds: 1 },
  medium: { quality: 25, gopSeconds: 2 },
  low: { quality: 28, gopSeconds: 2 },
};

// grim captures a full-size 1920x1054 frame in about 33 ms, so `source` runs as fast as it allows.
export const videoProfile = (quality: AgentDesktopVideoQuality): AgentDesktopVideoProfile => {
  const step = AGENT_DESKTOP_VIDEO_STEPS[quality];
  return {
    maxWidth: step.maxWidth,
    fps: step.fps,
    maxBitrate: `${step.maxKbps}k`,
    ...ENCODING[quality],
  };
};

export class AgentDesktopHostError extends Schema.TaggedError<AgentDesktopHostError>()(
  "AgentDesktopHostError",
  {
    operation: Schema.Literals(["list", "still", "video"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent desktop ${this.operation} failed.`;
  }
}

export class AgentDesktopHost extends Context.Service<
  AgentDesktopHost,
  {
    /** Null when this host has neither the `agent-desktop` nor the `pbf-rustudio` tool. */
    readonly list: Effect.Effect<ReadonlyArray<AgentDesktopEntry> | null, AgentDesktopHostError>;
    readonly still: (
      desktop: AgentDesktopEntry,
    ) => Effect.Effect<Uint8Array, AgentDesktopHostError>;
    /** FLV-muxed H.264. Ends when the desktop goes away. */
    readonly video: (
      desktop: AgentDesktopEntry,
      profile: AgentDesktopVideoProfile,
    ) => Stream.Stream<Uint8Array, AgentDesktopHostError>;
  }
>()("t3/agentDesktop/AgentDesktopHost") {}

const ListEntry = Schema.Struct({
  name: Schema.String,
  socket: Schema.String,
  instance: Schema.String,
  created: Schema.optionalKey(Schema.Number),
  thread: Schema.optionalKey(Schema.String),
  threadTitle: Schema.optionalKey(Schema.String),
  threadProject: Schema.optionalKey(Schema.String),
  apps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        class: Schema.optionalKey(Schema.String),
        title: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
const decodeList = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ListEntry)));
const isDesktopName = Schema.is(AgentDesktopName);
const WAYLAND_SOCKET = /^wayland-\d+$/;

export const parseAgentDesktopList = Effect.fn("AgentDesktopHost.parseList")(function* (
  stdout: string,
) {
  const entries = yield* decodeList(stdout);
  return entries
    .filter((entry) => isDesktopName(entry.name) && WAYLAND_SOCKET.test(entry.socket))
    .map((entry): AgentDesktopEntry => ({
      name: entry.name,
      socket: entry.socket,
      instance: entry.instance,
      createdAt: (entry.created ?? 0) * 1000,
      thread: entry.thread || null,
      threadTitle: entry.threadTitle ?? "",
      threadProject: entry.threadProject ?? "",
      apps: (entry.apps ?? []).map((app) => ({
        className: app.class ?? "",
        title: app.title ?? "",
      })),
    }));
});

const STILL_TIMEOUT = "3 seconds";
const MAX_STILL_BYTES = 4 * 1024 * 1024;

/**
 * Feeds grim's raw RGB frames to ffmpeg; image2pipe would hold each frame until the next one.
 * A hung grim is killed after 3 s. A failed grim (desktop closed) or a frame of a new size ends
 * the stream, and viewers reconnect to an encoder of the right size.
 * Arguments: fps, filter, then ffmpeg's encoder arguments.
 */
const VIDEO_SCRIPT = `
set -o pipefail
fps=$1; filter=$2; shift 2
read -r magic width height _ < <(timeout -k 1 3 grim -t ppm - | head -c 32 | tr '\\n' ' ')
[[ $magic == P6 && $width =~ ^[0-9]+$ && $height =~ ^[0-9]+$ ]] || exit 3
header="P6 $width $height 255 "
interval=$(( 1000000 / fps ))
while :; do
  start=\${EPOCHREALTIME/./}
  # dd reads the header byte by byte, so cat gets exactly the pixels that follow it.
  timeout -k 1 3 grim -t ppm - | {
    [[ $(dd bs=1 count=\${#header} status=none | tr '\\n' ' ') == "$header" ]] || exit 4
    cat
  } || exit 0
  left=$(( interval - (\${EPOCHREALTIME/./} - start) ))
  (( left > 0 )) && sleep "0.$(printf '%06d' "$left")"
done | ffmpeg -hide_banner -loglevel error -fflags nobuffer -f rawvideo -pix_fmt rgb24 -video_size "\${width}x\${height}" -framerate "$fps" -i - -vf "$filter,format=yuv420p" "$@" -f flv -flvflags no_duration_filesize -flush_packets 1 -
`;

const PROBE_DEADLINE = "4 seconds";
const NVENC_PROBE = [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=black:s=256x256",
  "-frames:v",
  "1",
  "-c:v",
  "h264_nvenc",
  "-f",
  "null",
  "-",
];

const encoderArguments = (
  encoder: "nvenc" | "x264",
  profile: AgentDesktopVideoProfile,
): ReadonlyArray<string> => {
  const gop = String(Math.max(1, Math.round(profile.fps * profile.gopSeconds)));
  const shared = [
    "-maxrate",
    profile.maxBitrate,
    "-bufsize",
    profile.maxBitrate,
    "-g",
    gop,
    "-bf",
    "0",
  ];
  const quality = String(profile.quality);
  return encoder === "nvenc"
    ? ["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull", "-zerolatency", "1", "-delay", "0"]
        .concat(["-rc", "vbr", "-cq", quality, "-b:v", profile.maxBitrate, "-forced-idr", "1"])
        .concat(["-profile:v", "high"], shared)
    : ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", quality].concat(
        shared,
      );
};

const videoFilter = (profile: AgentDesktopVideoProfile) =>
  profile.maxWidth === null
    ? "scale=trunc(iw/2)*2:trunc(ih/2)*2"
    : `scale='trunc(min(${profile.maxWidth},iw)/2)*2':-2:flags=fast_bilinear`;

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const desktopEnv = (desktop: AgentDesktopEntry) => ({
    WAYLAND_DISPLAY: desktop.socket,
    HYPRLAND_INSTANCE_SIGNATURE: desktop.instance,
    DISPLAY: undefined,
  });

  const listDesktops = Effect.gen(function* () {
    const result = yield* runner
      .run({ command: "agent-desktop", args: ["list", "--json"], timeout: "10 seconds" })
      .pipe(
        Effect.asSome,
        Effect.catchTags({ ProcessSpawnError: () => Effect.succeedNone }),
        Effect.mapError((cause) => new AgentDesktopHostError({ operation: "list", cause })),
      );
    if (Option.isNone(result)) return null;
    if (result.value.code !== 0) {
      return yield* new AgentDesktopHostError({
        operation: "list",
        cause: new Error(`agent-desktop exited with ${String(result.value.code)}`),
      });
    }
    return yield* parseAgentDesktopList(result.value.stdout).pipe(
      Effect.mapError((cause) => new AgentDesktopHostError({ operation: "list", cause })),
    );
  });

  let lastRustudio: ReadonlyArray<AgentDesktopEntry> = [];
  // Never fails: a broken or outdated `pbf-rustudio` must not hide the agent desktops.
  const listRustudio = runner
    .run({ command: "pbf-rustudio", args: ["list", "--json"], timeout: "3 seconds" })
    .pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? RustudioSlots.parseRustudioList(result.stdout)
          : Effect.succeed<ReadonlyArray<AgentDesktopEntry>>([]),
      ),
      Effect.tap((slots) =>
        Effect.sync(() => {
          lastRustudio = slots;
        }),
      ),
      Effect.catchTags({
        ProcessSpawnError: () => Effect.succeed(null),
        // A loaded machine answers late; an empty list would tell viewers their playtest closed.
        ProcessTimeoutError: () => Effect.sync(() => lastRustudio),
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("rustudio list failed", { cause }).pipe(
          Effect.as<ReadonlyArray<AgentDesktopEntry>>([]),
        ),
      ),
    );

  const list = Effect.gen(function* () {
    if (platform !== "linux") return null;
    const [desktops, rustudio] = yield* Effect.all([listDesktops, listRustudio], {
      concurrency: 2,
    });
    if (desktops === null && rustudio === null) return null;
    return [...(desktops ?? []), ...(rustudio ?? [])];
  }).pipe(Effect.withSpan("AgentDesktopHost.list"));

  const still = Effect.fn("AgentDesktopHost.still")(
    function* (desktop: AgentDesktopEntry) {
      const options = {
        extendEnv: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        forceKillAfter: "1 second",
      } as const;
      const child = yield* spawner.spawn(
        desktop.rustudio === undefined
          ? ChildProcess.make("grim", ["-t", "jpeg", "-q", "60", "-s", "0.3", "-"], {
              ...options,
              env: desktopEnv(desktop),
            })
          : ChildProcess.make(
              "bash",
              RustudioSlots.rustudioStillArguments(desktop.rustudio),
              options,
            ),
      );
      const chunks: Array<Uint8Array> = [];
      let size = 0;
      yield* child.stdout.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.length;
          if (size > MAX_STILL_BYTES) {
            return new AgentDesktopHostError({ operation: "still", cause: "output too large" });
          }
          chunks.push(chunk);
          return Effect.void;
        }),
      );
      const code = yield* child.exitCode;
      if (code !== 0 || size === 0) {
        return yield* new AgentDesktopHostError({ operation: "still", cause: { exitCode: code } });
      }
      return Buffer.concat(chunks, size) as Uint8Array;
    },
    Effect.scoped,
    Effect.timeout(STILL_TIMEOUT),
    Effect.catchTags({
      PlatformError: (cause) => new AgentDesktopHostError({ operation: "still", cause }),
      TimeoutError: (cause) => new AgentDesktopHostError({ operation: "still", cause }),
    }),
  );

  // Probed once in the service's scope: a viewer that gives up early must not cancel it. The
  // deadline answers x264 on its own timer, before a viewer's 6 s startup deadline, even when an
  // ffmpeg stuck in the GPU driver keeps the probe from returning.
  const scope = yield* Effect.scope;
  const probed = yield* Deferred.make<"nvenc" | "x264">();
  let probeStarted = false;
  const runProbe = runner
    .run({ command: "ffmpeg", args: NVENC_PROBE, timeout: PROBE_DEADLINE })
    .pipe(
      Effect.map((result): "nvenc" | "x264" => (result.code === 0 ? "nvenc" : "x264")),
      Effect.orElseSucceed(() => "x264" as const),
      Deferred.into(probed),
    );
  const probeDeadline = Deferred.succeed(probed, "x264").pipe(Effect.delay(PROBE_DEADLINE));
  const nvencProbe = Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      if (probeStarted) return restore(Deferred.await(probed));
      probeStarted = true;
      return Effect.forkIn(runProbe, scope).pipe(
        Effect.andThen(Effect.forkIn(probeDeadline, scope)),
        Effect.andThen(restore(Deferred.await(probed))),
      );
    }),
  );

  const video = (desktop: AgentDesktopEntry, profile: AgentDesktopVideoProfile) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const encoder = yield* nvencProbe;
        const options = {
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "1 second",
        } as const;
        const rustudioProfile = {
          ...profile,
          fps: Math.min(profile.fps, RustudioSlots.RUSTUDIO_MAX_FPS),
        };
        const child = yield* spawner.spawn(
          desktop.rustudio === undefined
            ? ChildProcess.make(
                "bash",
                [
                  "-c",
                  VIDEO_SCRIPT,
                  "agent-desktop-video",
                  String(profile.fps),
                  videoFilter(profile),
                  ...encoderArguments(encoder, profile),
                ],
                { ...options, env: desktopEnv(desktop) },
              )
            : ChildProcess.make(
                "bash",
                RustudioSlots.rustudioVideoArguments(
                  desktop.rustudio,
                  rustudioProfile.fps,
                  videoFilter(profile),
                  encoderArguments(encoder, rustudioProfile),
                ),
                options,
              ),
        );
        const stderr = yield* child.stderr.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (tail, text) => (tail + text).slice(-2000),
          ),
          Effect.forkScoped,
        );
        const exited = Effect.gen(function* () {
          const code = yield* child.exitCode;
          if (code !== 0) {
            yield* Effect.logWarning("agent desktop video encoder exited", {
              desktop: desktop.name,
              code: Number(code),
              stderr: yield* Fiber.join(stderr).pipe(Effect.orElseSucceed(() => "")),
            });
          }
        }).pipe(Effect.ignore);
        return child.stdout.pipe(Stream.concat(Stream.fromEffect(exited).pipe(Stream.drain)));
      }),
    ).pipe(
      Stream.scoped,
      Stream.mapError((cause) => new AgentDesktopHostError({ operation: "video", cause })),
    );

  return AgentDesktopHost.of({ list, still, video });
});

export const layer = Layer.effect(AgentDesktopHost, make);
