import {
  type OrchestrationV2AgentProgressUpdate,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import {
  agentProgressFinished,
  agentProgressPending,
  isAgentProgressComplete,
} from "@t3tools/shared/agentProgress";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { dispatchFailure, newCommandId, unavailable } from "../../threadAccess.ts";

// Lineage is immutable and delegation chains are short; the cap only guards a corrupt cycle.
const MAX_OWNER_HOPS = 32;

/** Which tracker an update goes to: the caller's own, or the orchestrator's above it. */
export type AgentProgressTracker = "own" | "orchestrator";

/**
 * The orchestrator is the topmost thread reached through subagent links, the one
 * the user is watching. A fork is its own conversation, so it is its own orchestrator.
 */
const resolveOrchestrator = Effect.fn("progress.resolveOrchestrator")(function* (
  callerThreadId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  const caller = yield* shellOf(callerThreadId);
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  let owner: OrchestrationV2ThreadShell = caller;
  for (let hop = 0; hop < MAX_OWNER_HOPS; hop += 1) {
    const parentId: ThreadId | null =
      owner.lineage.relationshipToParent === "subagent" ? owner.lineage.parentThreadId : null;
    if (parentId === null) break;
    const parent: OrchestrationV2ThreadShell | null = yield* shellOf(parentId);
    if (parent === null || parent.deletedAt !== null) break;
    owner = parent;
  }
  return owner.id;
});

/** Item ids an update names, through items or remove. */
const idsIn = (update: OrchestrationV2AgentProgressUpdate): ReadonlyArray<string> => [
  ...(update.items ?? []).map((item) => item.id),
  ...(update.remove ?? []),
];

/**
 * Without an explicit tracker, a subagent marks the orchestrator's items when every id it
 * names is already there: those are the ids the orchestrator handed it. A title, a clear, or
 * any id the orchestrator does not have starts or changes the subagent's own tracker, so a
 * subagent with its own list of work gets its own bar.
 */
const resolveTrackerOwner = Effect.fn("progress.resolveTrackerOwner")(function* (
  callerThreadId: ThreadId,
  update: OrchestrationV2AgentProgressUpdate,
  tracker: AgentProgressTracker | undefined,
) {
  const orchestratorId = yield* resolveOrchestrator(callerThreadId);
  if (orchestratorId === callerThreadId || tracker === "own") return callerThreadId;
  if (tracker === "orchestrator") return orchestratorId;
  if (update.clear === true || update.title !== undefined) return callerThreadId;
  const ids = idsIn(update);
  if (ids.length === 0) return callerThreadId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { thread } = yield* threads
    .getThreadRecords(orchestratorId, [])
    .pipe(Effect.mapError(unavailable));
  const declared = new Set((thread.progress?.items ?? []).map((item) => item.id));
  return ids.every((id) => declared.has(id)) ? orchestratorId : callerThreadId;
});

/**
 * Applies one update to the tracker `callerThreadId` reports to, for the
 * progress_update tool and the `t3 progress` route alike.
 */
export const updateAgentProgress = Effect.fn("progress.updateAgentProgress")(function* (
  callerThreadId: ThreadId,
  update: OrchestrationV2AgentProgressUpdate,
  tracker?: AgentProgressTracker,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const ownerId = yield* resolveTrackerOwner(callerThreadId, update, tracker);
  yield* threads
    .dispatch({
      type: "thread.progress.update",
      commandId: yield* newCommandId(),
      threadId: ownerId,
      update,
    })
    .pipe(Effect.mapError(dispatchFailure));
  const progress = (yield* threads.getThreadShell(ownerId).pipe(Effect.mapError(unavailable)))
    ?.progressSummary;
  const owner = ownerId === callerThreadId ? "" : " on the orchestrating thread";
  if (progress == null) {
    return {
      title: null,
      total: 0,
      done: 0,
      failed: 0,
      skipped: 0,
      running: 0,
      pending: 0,
      threadId: ownerId,
      message: `No progress tracker${owner}.`,
    };
  }
  const failed = progress.failed > 0 ? `, ${progress.failed} failed` : "";
  return {
    title: progress.title,
    total: progress.total,
    done: progress.done,
    failed: progress.failed,
    skipped: progress.skipped,
    running: progress.running,
    pending: agentProgressPending(progress),
    threadId: ownerId,
    message: isAgentProgressComplete(progress)
      ? `All finished, ${progress.total}/${progress.total}${failed}${owner}.`
      : `${agentProgressFinished(progress)}/${progress.total} finished${failed}, ${progress.running} running${owner}.`,
  };
});
