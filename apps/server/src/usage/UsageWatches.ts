// oxlint-disable effecttsgo/node-builtin-import -- runs as a CLI or helper without an Effect runtime.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";

/** A one-shot alarm: when a usage window of `instanceId` falls to `leftPercent` or below, `threadId` gets a message. */
export const UsageWatch = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  /** A window label (case-insensitive) or id; absent watches every window of the provider. */
  window: Schema.optionalKey(Schema.String),
  leftPercent: Schema.Number,
  /** What the agent asked to be told, sent with the alert. */
  note: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type UsageWatch = typeof UsageWatch.Type;

const UsageWatchFile = Schema.Struct({ watches: Schema.Array(UsageWatch) });
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(UsageWatchFile));
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(UsageWatchFile));

/** Polling the providers costs requests; the Usage page and turns refresh in between. */
const REFRESH_EVERY_MS = 5 * 60 * 1000;

export interface UsageWatchHit {
  readonly watch: UsageWatch;
  readonly providerName: string;
  readonly windowLabel: string;
  readonly left: number;
  readonly resetsAt: string | undefined;
}

export function matchesWindow(
  watch: { readonly window?: string | undefined },
  window: { readonly id: string; readonly label: string },
) {
  if (watch.window === undefined) return true;
  const wanted = watch.window.trim().toLowerCase();
  return window.label.toLowerCase() === wanted || window.id.toLowerCase() === wanted;
}

/** The first window of the watched provider at or below its threshold; providers without fresh limits never fire. */
export function watchHit(
  watch: UsageWatch,
  providers: ReadonlyArray<ServerProvider>,
): UsageWatchHit | undefined {
  const provider = providers.find((candidate) => candidate.instanceId === watch.instanceId);
  const limits = provider?.usageLimits;
  if (provider === undefined || limits === undefined || limits.unavailable !== undefined) return;
  for (const window of limits.windows) {
    if (!matchesWindow(watch, window)) continue;
    const left = remainingPercent(window);
    if (left > watch.leftPercent) continue;
    return {
      watch,
      providerName: provider.displayName ?? provider.driver,
      windowLabel: window.label,
      left,
      resetsAt: window.resetsAt,
    };
  }
  return undefined;
}

export function alertText(hit: UsageWatchHit) {
  const resets = hit.resetsAt === undefined ? "" : ` It resets ${hit.resetsAt}.`;
  const head = `Usage watch ${hit.watch.id}: ${hit.providerName} ${hit.windowLabel} is at ${hit.left}% left (you asked to hear at ${hit.watch.leftPercent}% or below).${resets}`;
  return hit.watch.note === undefined ? head : `${head}\n\n${hit.watch.note}`;
}

export class UsageWatchError extends Schema.TaggedError<UsageWatchError>()("UsageWatchError", {
  message: Schema.String,
}) {}

export class UsageWatches extends Context.Service<
  UsageWatches,
  {
    /** Stores the watch, or returns the hit without storing when the window is already there. */
    readonly add: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly window?: string | undefined;
      readonly leftPercent: number;
      readonly note?: string | undefined;
    }) => Effect.Effect<
      { readonly watch: UsageWatch; readonly reached?: UsageWatchHit },
      UsageWatchError
    >;
    readonly cancel: (threadId: ThreadId, id: string) => Effect.Effect<boolean>;
    readonly list: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<UsageWatch>>;
  }
>()("t3/usage/UsageWatches") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scheduler = yield* Scheduler.Scheduler;
  const filePath = path.join(config.stateDir, "usage-watches.json");

  const initial = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeFile),
    Effect.map((file) => file.watches),
    Effect.orElseSucceed((): ReadonlyArray<UsageWatch> => []),
  );
  const watches = yield* Ref.make<ReadonlyArray<UsageWatch>>(initial);
  const writes = yield* Semaphore.make(1);
  const lastRefresh = yield* Ref.make(0);

  const persist = writes.withPermits(1)(
    Effect.gen(function* () {
      const contents = yield* encodeFile({ watches: yield* Ref.get(watches) });
      const temp = `${filePath}.${process.pid}.tmp`;
      yield* fs.writeFileString(temp, contents);
      yield* fs.rename(temp, filePath);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("usage-watch.persist-failed", { cause })),
    ),
  );
  const update = (f: (current: ReadonlyArray<UsageWatch>) => ReadonlyArray<UsageWatch>) =>
    Ref.update(watches, f).pipe(Effect.andThen(persist));

  const fire = Effect.fn("UsageWatches.fire")(
    function* (hit: UsageWatchHit) {
      const shell = yield* threads.getThreadShell(hit.watch.threadId);
      if (shell === null) return;
      yield* threads.sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(`usage-watch:${hit.watch.id}`),
        messageId: MessageId.make(`usage-watch:${hit.watch.id}`),
        threadId: hit.watch.threadId,
        text: alertText(hit),
        attachments: [],
        // A busy agent hears it mid-turn; an idle one starts a turn.
        mode: "auto",
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, hit) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("usage-watch.deliver-failed", { watchId: hit.watch.id, cause }),
        ),
      ),
  );

  const sweep = Effect.fn("UsageWatches.sweep", { attributes: routineSpan })(function* () {
    if ((yield* Ref.get(watches)).length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    if (now - (yield* Ref.get(lastRefresh)) >= REFRESH_EVERY_MS) {
      yield* Ref.set(lastRefresh, now);
      yield* registry.refreshUsageLimits();
    }
    const providers = yield* registry.getProviders;
    const hits = (yield* Ref.get(watches)).flatMap((watch) => {
      const hit = watchHit(watch, providers);
      return hit === undefined ? [] : [hit];
    });
    if (hits.length === 0) return;
    const fired = new Set(hits.map((hit) => hit.watch.id));
    // Removed before sending: a watch is one-shot even when delivery fails.
    yield* update((current) => current.filter((watch) => !fired.has(watch.id)));
    yield* Effect.forEach(hits, fire, { discard: true });
  });
  yield* scheduler.register("usage-watches", sweep());

  return UsageWatches.of({
    add: Effect.fn("UsageWatches.add")(function* (input) {
      const providers = yield* registry.getProviders;
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      const limits = provider?.usageLimits;
      if (provider === undefined || limits === undefined) {
        return yield* new UsageWatchError({
          message: `Provider ${input.instanceId} reports no usage limits here. Read t3_usage_limits for the providers that do.`,
        });
      }
      if (
        input.window !== undefined &&
        !limits.windows.some((window) => matchesWindow({ window: input.window }, window))
      ) {
        const labels = limits.windows.map((window) => window.label).join(", ");
        return yield* new UsageWatchError({
          message: `${provider.displayName ?? provider.driver} has no window "${input.window}". Its windows: ${labels || "none right now"}.`,
        });
      }
      const watch: UsageWatch = {
        id: `uw_${NodeCrypto.randomUUID().slice(0, 8)}`,
        threadId: input.threadId,
        instanceId: input.instanceId,
        ...(input.window === undefined ? {} : { window: input.window.trim() }),
        leftPercent: input.leftPercent,
        ...(input.note === undefined ? {} : { note: input.note }),
        createdAt: DateTime.formatIso(yield* DateTime.now),
      };
      const reached = watchHit(watch, providers);
      if (reached !== undefined) return { watch, reached };
      yield* update((current) => [...current, watch]);
      return { watch };
    }),
    cancel: Effect.fn("UsageWatches.cancel")(function* (threadId, id) {
      const found = (yield* Ref.get(watches)).some(
        (watch) => watch.id === id && watch.threadId === threadId,
      );
      if (found) yield* update((current) => current.filter((watch) => watch.id !== id));
      return found;
    }),
    list: Effect.fn("UsageWatches.list")(function* (threadId) {
      return (yield* Ref.get(watches)).filter((watch) => watch.threadId === threadId);
    }),
  });
});

export const layer = Layer.effect(UsageWatches, make);
