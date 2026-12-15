/* oxlint-disable t3code/no-mock-soup-in-tests -- fork suite from before the rule */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as UsageWatches from "./UsageWatches.ts";
import { alertText, type UsageWatch, watchHit } from "./UsageWatches.ts";

const claude = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: "claudeAgent",
  displayName: "Claude",
  enabled: true,
  usageLimits: {
    checkedAt: "2026-12-12T10:00:00.000Z",
    windows: [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 81.2,
        resetsAt: "2026-12-15T08:00:00.000Z",
      },
      { id: "weekly-fable", kind: "weekly", label: "Weekly · Fable", usedPercent: 22 },
    ],
  },
} as unknown as ServerProvider;

const watch = (over: Partial<UsageWatch>): UsageWatch => ({
  id: "uw_1",
  threadId: ThreadId.make("thread-1"),
  instanceId: ProviderInstanceId.make("claudeAgent"),
  leftPercent: 20,
  createdAt: "2026-12-12T09:00:00.000Z",
  ...over,
});

describe("watchHit", () => {
  it("fires when the named window is at or below the threshold", () => {
    const hit = watchHit(watch({ window: "weekly" }), [claude]);
    expect(hit?.windowLabel).toBe("Weekly");
    expect(hit?.left).toBe(19);
  });

  it("matches the label exactly, so Weekly does not watch Weekly · Fable", () => {
    expect(watchHit(watch({ window: "Weekly · Fable" }), [claude])).toBeUndefined();
    expect(watchHit(watch({ window: "Weekly · Fable", leftPercent: 78 }), [claude])?.left).toBe(78);
  });

  it("watches every window when none is named", () => {
    expect(watchHit(watch({ leftPercent: 80 }), [claude])?.windowLabel).toBe("Weekly");
  });

  it("never fires without fresh limits", () => {
    const stale = {
      ...claude,
      usageLimits: { ...claude.usageLimits!, unavailable: { reason: "probeFailed" } },
    } as unknown as ServerProvider;
    expect(watchHit(watch({ leftPercent: 100 }), [stale])).toBeUndefined();
    expect(
      watchHit(watch({ instanceId: ProviderInstanceId.make("codex") }), [claude]),
    ).toBeUndefined();
  });
});

describe("alertText", () => {
  it("carries the agent's note after the reading", () => {
    const hit = watchHit(watch({ window: "Weekly", note: "Switch the optimizer to Opus." }), [
      claude,
    ])!;
    expect(alertText(hit)).toBe(
      "Usage watch uw_1: Claude Weekly is at 19% left (you asked to hear at 20% or below). It resets 2026-12-15T08:00:00.000Z.\n\nSwitch the optimizer to Opus.",
    );
  });
});

describe("UsageWatches", () => {
  const sent: Array<{ threadId: string; text: string; mode: string }> = [];
  let providers: ReadonlyArray<ServerProvider> = [];
  let sweep: Effect.Effect<void> = Effect.void;

  const withService = <A, E>(
    baseDir: string,
    body: Effect.Effect<A, E, UsageWatches.UsageWatches>,
  ) =>
    body.pipe(
      Effect.provide(
        UsageWatches.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.sync(() => providers),
              refreshUsageLimits: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({ projectId: "project-1" } as unknown as OrchestrationV2ThreadShell),
              sendToThread: (input) =>
                Effect.sync(() => {
                  sent.push({ threadId: input.threadId, text: input.text, mode: input.mode });
                }) as never,
            }),
          ),
          Layer.provide(
            Layer.mock(Scheduler.Scheduler)({
              register: (_name, runDueWork) =>
                Effect.sync(() => {
                  // The real sweep's requirements are resolved when the layer builds.
                  // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- test fixtures use real files and processes.
                  sweep = runDueWork as Effect.Effect<void>;
                }),
            }),
          ),
        ),
      ),
      Effect.scoped,
    );

  it.effect(
    "tells the thread once when the window crosses, and keeps unfired watches across restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-watches-" });
        const threadId = ThreadId.make("thread-1");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const at = (used: number) =>
          ({
            ...claude,
            usageLimits: {
              ...claude.usageLimits!,
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: used }],
            },
          }) as unknown as ServerProvider;

        providers = [at(70)];
        const ids = yield* withService(
          baseDir,
          Effect.gen(function* () {
            const service = yield* UsageWatches.UsageWatches;
            const twenty = yield* service.add({
              threadId,
              instanceId,
              window: "Weekly",
              leftPercent: 20,
              note: "Switch to Opus.",
            });
            const fifteen = yield* service.add({ threadId, instanceId, leftPercent: 15 });
            const already = yield* service.add({ threadId, instanceId, leftPercent: 40 });
            expect(already.reached?.left).toBe(30);
            const missing = yield* Effect.flip(
              service.add({ threadId, instanceId, window: "Daily", leftPercent: 10 }),
            );
            expect(missing.message).toContain("Its windows: Weekly");
            return [twenty.watch.id, fifteen.watch.id];
          }),
        );

        providers = [at(81)];
        yield* withService(
          baseDir,
          Effect.gen(function* () {
            const service = yield* UsageWatches.UsageWatches;
            expect((yield* service.list(threadId)).map((watch) => watch.id)).toEqual(ids);
            yield* sweep;
            yield* sweep;
            expect(sent).toEqual([
              {
                threadId,
                mode: "auto",
                text: `Usage watch ${ids[0]}: Claude Weekly is at 19% left (you asked to hear at 20% or below).\n\nSwitch to Opus.`,
              },
            ]);
            expect((yield* service.list(threadId)).map((watch) => watch.id)).toEqual([ids[1]]);
            expect(yield* service.cancel(ThreadId.make("other"), ids[1]!)).toBe(false);
            expect(yield* service.cancel(threadId, ids[1]!)).toBe(true);
            expect(yield* service.list(threadId)).toEqual([]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
