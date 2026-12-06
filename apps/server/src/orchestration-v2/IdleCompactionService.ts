import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveThreadCompaction,
  type ThreadCompaction,
  type ServerSettings as ServerSettingsValue,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { betweenTurnsCompactionRun, idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Compacts Claude threads after a run completes: right away when set to between turns and
 * near Claude's threshold, else shortly before the prompt cache expires when that is on.
 * Timers live in memory, so a restart skips compactions still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const timing = (
    current: ServerSettingsValue,
    thread: {
      readonly providerInstanceId: ProviderInstanceId;
      readonly compaction?: ThreadCompaction | undefined;
    },
  ) => resolveThreadCompaction(current, thread.providerInstanceId, thread.compaction);
  // Between turns compacts without the idle setting; a thread set to only when full never does.
  const compacts = (
    current: ServerSettingsValue,
    thread: {
      readonly providerInstanceId: ProviderInstanceId;
      readonly compaction?: ThreadCompaction | undefined;
    },
  ) => {
    const choice = timing(current, thread);
    return (
      choice === "betweenTurns" ||
      (choice !== "whenFull" &&
        resolveIdleCompaction(current, thread.providerInstanceId) === "beforeCacheExpires")
    );
  };
  // The idle marker keeps it silent in thread lists and drops it if the thread got busy since.
  const dispatchCompaction = (threadId: ThreadId, runId: RunId, kind: "idle" | "turn") =>
    orchestrator.dispatch({
      type: "message.dispatch",
      // One compaction per completed run, even across duplicate events.
      commandId: CommandId.make(`server:${kind}-compact:${threadId}:${runId}`),
      messageId: MessageId.make(`${kind}-compact:${threadId}:${runId}`),
      threadId,
      text: IDLE_COMPACTION_TEXT,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      idleCompaction: "beforeCacheExpires",
      dispatchMode: { type: "start_immediately" },
    });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      let runId = completedRunId;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const claudeInstance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver === "claudeAgent"
          : thread.providerInstanceId === "claudeAgent";
        if (
          !claudeInstance ||
          !compacts(current, thread) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        if (
          !compacts(current, records.thread) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (
          timing(current, records.thread) === "betweenTurns" &&
          betweenTurnsCompactionRun(records, nowMs) === runId
        ) {
          // Until its checkpoint is captured the run still counts as waiting, which would take
          // the command without starting a turn. The capture's own run update retries.
          if (
            latestRun?.checkpointId === null &&
            (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
          )
            return;
          yield* dispatchCompaction(threadId, runId, "turn");
          return;
        }
        if (
          resolveIdleCompaction(current, records.thread.providerInstanceId) !== "beforeCacheExpires"
        )
          return;
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== runId) return;
        if (nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* dispatchCompaction(threadId, runId, "idle");
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
  });
  return { start };
});
