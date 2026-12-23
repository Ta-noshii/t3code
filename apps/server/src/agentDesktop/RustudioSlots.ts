/**
 * Rustudio playtests have no desktop: they render offscreen inside a `pbf-rustudio` slot. The tool
 * lists the running slots and streams their raw frames, so clients watch them like agent desktops.
 */
import { AgentDesktopName } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { AgentDesktopEntry } from "./AgentDesktopHost.ts";

export interface RustudioSlot {
  readonly name: string;
  readonly generation: string;
}

/** A capture shares the GPU with the agent's playtest, so viewers get fewer frames than of a desktop. */
export const RUSTUDIO_MAX_FPS = 10;

const ListEntry = Schema.Struct({
  name: Schema.String,
  generation: Schema.String,
  created: Schema.optionalKey(Schema.Number),
  thread: Schema.optionalKey(Schema.NullOr(Schema.String)),
  threadTitle: Schema.optionalKey(Schema.NullOr(Schema.String)),
  threadProject: Schema.optionalKey(Schema.NullOr(Schema.String)),
  players: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
const decodeList = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ListEntry)));
const isDesktopName = Schema.is(AgentDesktopName);
const SLOT = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const GENERATION = /^[a-f0-9]{16}$/;

export const parseRustudioList = Effect.fn("RustudioSlots.parseList")(function* (stdout: string) {
  const slots = yield* decodeList(stdout);
  return slots.flatMap((slot): ReadonlyArray<AgentDesktopEntry> => {
    // Prefixed so a slot never hides an agent desktop of the same name.
    const name = `rustudio.${slot.name}`;
    if (!SLOT.test(slot.name) || !GENERATION.test(slot.generation) || !isDesktopName(name)) {
      return [];
    }
    const players = slot.players ?? 0;
    return [
      {
        name,
        socket: "",
        instance: "",
        rustudio: { name: slot.name, generation: slot.generation },
        createdAt: (slot.created ?? 0) * 1000,
        thread: slot.thread || null,
        threadTitle: slot.threadTitle ?? "",
        threadProject: slot.threadProject ?? "",
        apps: [
          {
            className: "rustudio",
            title: players > 1 ? `Rustudio (${String(players)} players)` : "Rustudio",
          },
        ],
      },
    ];
  });
});

const framesArguments = (slot: RustudioSlot, fps: number) => [
  "--slot",
  slot.name,
  "frames",
  "--generation",
  slot.generation,
  "--fps",
  String(fps),
];

/**
 * `frames` writes one `WIDTH HEIGHT` line and then raw rgb24 frames, and ends when the slot closes
 * or its frame size changes. Arguments: how many belong to `frames`, those, then ffmpeg's.
 */
const FRAMES_SCRIPT = `
set -o pipefail
count=$1; shift
frames=("\${@:1:count}"); shift "$count"
pbf-rustudio "\${frames[@]}" | {
  read -r width height || exit 3
  [[ $width =~ ^[1-9][0-9]{0,4}$ && $height =~ ^[1-9][0-9]{0,4}$ ]] || exit 3
  exec ffmpeg -hide_banner -loglevel error -f rawvideo -pix_fmt rgb24 -video_size "\${width}x\${height}" "$@"
}
`;

const scriptArguments = (
  frames: ReadonlyArray<string>,
  ffmpeg: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  "-c",
  FRAMES_SCRIPT,
  "rustudio-frames",
  String(frames.length),
  ...frames,
  ...ffmpeg,
];

/** Bash arguments that write one JPEG to stdout. */
export const rustudioStillArguments = (slot: RustudioSlot) =>
  scriptArguments(
    [...framesArguments(slot, RUSTUDIO_MAX_FPS), "--count", "1"],
    [
      "-i",
      "-",
      "-frames:v",
      "1",
      "-vf",
      "scale=trunc(iw*0.3/2)*2:-2:out_range=full,format=yuvj420p",
      "-q:v",
      "6",
    ].concat(["-c:v", "mjpeg", "-f", "image2pipe", "-"]),
  );

/** Bash arguments that write FLV-muxed H.264 to stdout until the slot goes away. */
export const rustudioVideoArguments = (
  slot: RustudioSlot,
  fps: number,
  filter: string,
  encoder: ReadonlyArray<string>,
) =>
  scriptArguments(framesArguments(slot, fps), [
    // Not for stills: it drops the frame ffmpeg probes, which is their only one.
    "-fflags",
    "nobuffer",
    "-framerate",
    String(fps),
    "-i",
    "-",
    "-vf",
    `${filter},format=yuv420p`,
    ...encoder,
    "-f",
    "flv",
    "-flvflags",
    "no_duration_filesize",
    "-flush_packets",
    "1",
    "-",
  ]);
