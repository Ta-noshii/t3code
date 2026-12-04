import {
  type AgentDesktop,
  AgentDesktopState,
  type AgentDesktopVideoQuality,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as AgentDesktopHost from "./AgentDesktopHost.ts";
import { encodeAvccChunk, makeFlvVideoParser, type VideoChunk } from "./flvVideo.ts";

export class AgentDesktopNotFoundError extends Schema.TaggedError<AgentDesktopNotFoundError>()(
  "AgentDesktopNotFoundError",
  { desktop: Schema.String },
) {
  override get message(): string {
    return "No agent desktop has this name.";
  }
}

export class AgentDesktops extends Context.Service<
  AgentDesktops,
  {
    /** The current state, then each change. Lists only while someone subscribes. */
    readonly changes: Stream.Stream<AgentDesktopState>;
    /** A JPEG thumbnail at most about a second old, captured once for all viewers. */
    readonly still: (
      name: string,
    ) => Effect.Effect<
      Uint8Array,
      AgentDesktopNotFoundError | AgentDesktopHost.AgentDesktopHostError
    >;
    /**
     * Live H.264 in the device hub's AVCC framing. Viewers of one desktop and quality share an
     * encoder, which runs while the first stream is consumed and stops after the last ends.
     */
    readonly video: (
      name: string,
      quality: AgentDesktopVideoQuality,
    ) => Effect.Effect<
      Stream.Stream<Uint8Array>,
      AgentDesktopNotFoundError | AgentDesktopHost.AgentDesktopHostError
    >;
  }
>()("t3/agentDesktop/AgentDesktops") {}

const LIST_INTERVAL = "3 seconds";
const LIST_MAX_AGE = "2 seconds";
const STILL_MAX_AGE_MS = 900;
const STILL_KEEP_MS = 30_000;
// Two seconds of 30 fps video; a viewer further behind skips to the next keyframe.
const VIEWER_BUFFER_CHUNKS = 60;
// Desktops opened by a subagent of a subagent are still shown in the thread that started it all.
const MAX_LINEAGE_DEPTH = 16;

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const sameState = Schema.toEquivalence(AgentDesktopState);

interface Viewer {
  readonly queue: Queue.Queue<Uint8Array, Cause.Done>;
  awaitingKeyframe: boolean;
}

interface Pipeline {
  readonly viewers: Set<Viewer>;
  description: Uint8Array | null;
  fiber: Fiber.Fiber<void> | null;
}

type Still =
  | { readonly at: number; readonly frame: Uint8Array }
  | { readonly pending: Deferred.Deferred<Uint8Array, AgentDesktopHost.AgentDesktopHostError> };

const make = Effect.gen(function* () {
  const host = yield* AgentDesktopHost.AgentDesktopHost;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scope = yield* Effect.scope;

  const list = yield* Effect.cachedWithTTL(host.list, LIST_MAX_AGE);

  const lineage = Effect.fn("AgentDesktops.lineage")(function* (threadId: ThreadId) {
    const threadIds: Array<ThreadId> = [];
    let title = "";
    let current: ThreadId | null = threadId;
    for (let depth = 0; current !== null && depth < MAX_LINEAGE_DEPTH; depth += 1) {
      threadIds.push(current);
      const shell: OrchestrationV2ThreadShell | null = yield* projections
        .getThreadShell(current)
        .pipe(Effect.orElseSucceed(() => null));
      // A thread this environment does not know belongs to another server on the same host.
      if (shell === null) {
        if (depth === 0) return null;
        break;
      }
      if (depth === 0) title = shell.title;
      current =
        shell.lineage.relationshipToParent === "subagent" &&
        shell.lineage.parentThreadId !== null &&
        !threadIds.includes(shell.lineage.parentThreadId)
          ? shell.lineage.parentThreadId
          : null;
    }
    return { threadIds, title };
  });

  const readState: Effect.Effect<AgentDesktopState, AgentDesktopHost.AgentDesktopHostError> =
    Effect.gen(function* () {
      const entries = yield* list;
      if (entries === null) return { supported: false, desktops: [] };
      const desktops = yield* Effect.forEach(entries, (entry) =>
        Effect.gen(function* () {
          const threadId = Option.getOrNull(decodeThreadId(entry.thread));
          const owner = threadId === null ? null : yield* lineage(threadId);
          if (owner === null) return [];
          return [
            {
              name: entry.name,
              threadId,
              threadIds: owner.threadIds,
              threadTitle: owner.title || entry.threadTitle,
              projectTitle: entry.threadProject,
              apps: entry.apps,
              createdAt: entry.createdAt,
            } satisfies AgentDesktop,
          ];
        }),
      );
      return { supported: true, desktops: desktops.flat() };
    });

  const listed = Stream.tick(LIST_INTERVAL).pipe(
    Stream.mapEffect(() =>
      readState.pipe(
        Effect.catchTags({
          AgentDesktopHostError: (error) =>
            Effect.logDebug("agent desktop list failed", { cause: error.cause }).pipe(
              Effect.as(null),
            ),
        }),
      ),
    ),
    Stream.flatMap((state) => (state === null ? Stream.empty : Stream.succeed(state))),
    Stream.changesWith(sameState),
  );
  const changes = yield* Stream.share(listed, { capacity: 1, strategy: "sliding", replay: 1 });

  const find = Effect.fn("AgentDesktops.find")(function* (name: string) {
    const entries = yield* list;
    const entry = entries?.find((desktop) => desktop.name === name);
    const threadId = entry === undefined ? null : Option.getOrNull(decodeThreadId(entry.thread));
    const local =
      threadId !== null &&
      (yield* projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))) !== null;
    if (entry === undefined || !local) {
      return yield* new AgentDesktopNotFoundError({ desktop: name });
    }
    return entry;
  });

  const stills = new Map<string, Still>();

  const still = Effect.fn("AgentDesktops.still")(function* (name: string) {
    const entry = yield* find(name);
    const now = yield* Clock.currentTimeMillis;
    for (const [key, value] of stills) {
      if ("at" in value && now - value.at > STILL_KEEP_MS) stills.delete(key);
    }
    const current = stills.get(name);
    if (current !== undefined && "at" in current && now - current.at < STILL_MAX_AGE_MS) {
      return current.frame;
    }
    if (current !== undefined && "pending" in current)
      return yield* Deferred.await(current.pending);
    const pending = yield* Deferred.make<Uint8Array, AgentDesktopHost.AgentDesktopHostError>();
    stills.set(name, { pending });
    // The capture belongs to every waiting viewer, so one that disconnects does not cancel it.
    yield* host.still(entry).pipe(
      Effect.onExit((exit) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((at) => {
            if (Exit.isSuccess(exit)) stills.set(name, { at, frame: exit.value });
            else stills.delete(name);
          }),
        ),
      ),
      Deferred.into(pending),
      Effect.forkIn(scope),
    );
    return yield* Deferred.await(pending);
  });

  const pipelines = new Map<string, Pipeline>();

  // Runs per encoded frame inside the pump's span.
  const broadcast = Effect.fnUntraced(function* (pipeline: Pipeline, chunk: VideoChunk) {
    const framed = encodeAvccChunk(chunk);
    if (chunk.type === "description") pipeline.description = framed;
    for (const viewer of pipeline.viewers) {
      if (chunk.type === "description") viewer.awaitingKeyframe = true;
      else if (chunk.type === "keyframe") viewer.awaitingKeyframe = false;
      else if (viewer.awaitingKeyframe) continue;
      if (Queue.offerUnsafe(viewer.queue, framed)) continue;
      // Behind by a full buffer: drop it and resume this viewer at the next keyframe.
      yield* Queue.clear(viewer.queue);
      viewer.awaitingKeyframe = true;
      if (pipeline.description !== null) Queue.offerUnsafe(viewer.queue, pipeline.description);
    }
  });

  const pump = (
    key: string,
    pipeline: Pipeline,
    entry: AgentDesktopHost.AgentDesktopEntry,
    quality: AgentDesktopVideoQuality,
  ) => {
    const parser = makeFlvVideoParser();
    return host.video(entry, AgentDesktopHost.videoProfile(quality)).pipe(
      Stream.runForEach((bytes) =>
        Effect.gen(function* () {
          const chunks = parser.push(bytes);
          if (chunks === null) {
            return yield* new AgentDesktopHost.AgentDesktopHostError({
              operation: "video",
              cause: "corrupt FLV framing",
            });
          }
          for (const chunk of chunks) yield* broadcast(pipeline, chunk);
        }),
      ),
      Effect.catchTags({
        AgentDesktopHostError: (error) =>
          Effect.logWarning("agent desktop video stopped", {
            desktop: entry.name,
            quality,
            cause: error.cause,
          }),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (pipelines.get(key) === pipeline) pipelines.delete(key);
          for (const viewer of pipeline.viewers) Queue.endUnsafe(viewer.queue);
          pipeline.viewers.clear();
        }),
      ),
    );
  };

  const join = Effect.fn("AgentDesktops.join")(function* (
    entry: AgentDesktopHost.AgentDesktopEntry,
    quality: AgentDesktopVideoQuality,
  ) {
    const key = `${entry.name}/${quality}`;
    const queue = yield* Queue.dropping<Uint8Array, Cause.Done>(VIEWER_BUFFER_CHUNKS);
    const viewer: Viewer = { queue, awaitingKeyframe: true };
    const existing = pipelines.get(key);
    const pipeline: Pipeline = existing ?? { viewers: new Set(), description: null, fiber: null };
    if (pipeline.description !== null) Queue.offerUnsafe(queue, pipeline.description);
    pipeline.viewers.add(viewer);
    if (existing === undefined) {
      pipelines.set(key, pipeline);
      pipeline.fiber = yield* pump(key, pipeline, entry, quality).pipe(Effect.forkIn(scope));
    }
    return { key, pipeline, viewer };
  });

  const leave = Effect.fn("AgentDesktops.leave")(function* ({
    key,
    pipeline,
    viewer,
  }: Effect.Success<ReturnType<typeof join>>) {
    pipeline.viewers.delete(viewer);
    Queue.shutdownUnsafe(viewer.queue);
    if (pipeline.viewers.size > 0 || pipelines.get(key) !== pipeline) return;
    pipelines.delete(key);
    if (pipeline.fiber !== null) yield* Fiber.interrupt(pipeline.fiber);
  });

  const video = Effect.fn("AgentDesktops.video")(function* (
    name: string,
    quality: AgentDesktopVideoQuality,
  ) {
    const entry = yield* find(name);
    return Stream.unwrap(
      Effect.acquireRelease(join(entry, quality), leave).pipe(
        Effect.map(({ viewer }) => Stream.fromQueue(viewer.queue)),
      ),
    ).pipe(Stream.scoped);
  });

  return AgentDesktops.of({ changes, still, video });
});

export const layer = Layer.effect(AgentDesktops, make);
