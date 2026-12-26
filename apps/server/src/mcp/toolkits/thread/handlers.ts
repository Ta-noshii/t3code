import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import {
  type CommandId,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
  subagentAttachRefusal,
  subagentDetachMode,
} from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import {
  isAutomaticCompletionRun,
  queuedRunsInDeliveryOrder,
} from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

function cutQueuedText(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
  callerThreadId?: ThreadId,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const sender = message.senderThreadId ?? message.linkedSender?.threadId;
  return {
    queuedRunId: run.id,
    from: isAutomaticCompletionRun(projection, run)
      ? "T3"
      : message.createdBy === "user"
        ? "user"
        : sender === undefined
          ? message.createdBy
          : sender === callerThreadId
            ? "you"
            : sender,
    sentAt: DateTime.formatIso(message.createdAt),
    ...(run.queueHeld === true ? { held: true as const } : {}),
    ...cutQueuedText(message.text, limit),
  };
}

/** A thread's queued runs in send order with their messages, and the turn they wait for. */
const readQueue = Effect.fn("mcp.readQueue")(function* (threadId: ThreadId | undefined) {
  const { threads, caller, projection } = yield* readThread(threadId, ["runs"], {
    runStatuses: ["queued", ...ThreadManagement.ACTIVE_RUN_STATUSES],
  });
  const queued = projection.runs.filter((run) => run.status === "queued");
  const messages =
    queued.length === 0
      ? []
      : [
          ...(yield* threads
            .getMessagesById(
              projection.thread.id,
              queued.map((run) => run.userMessageId),
            )
            .pipe(Effect.mapError(unavailable))).values(),
        ];
  const queue = { runs: queued, messages };
  return {
    title: projection.thread.title,
    activeRunId: ThreadManagement.latestActiveRun(projection)?.id ?? null,
    runs: queuedRunsInDeliveryOrder(queue),
    entry: (runId: RunId, limit: number) => queueEntry(queue, runId, limit, caller?.id),
  };
});

const steerTarget = Effect.fn("mcp.steerTarget")(function* (
  threadId: ThreadId | undefined,
  targetRunId: RunId | undefined,
) {
  if (targetRunId !== undefined) return targetRunId;
  const { activeRunId } = yield* readQueue(threadId);
  return (
    activeRunId ??
    (yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "The thread has no active turn to steer. Its queue sends by itself, unless a message is `held` until the user resumes it.",
    }))
  );
});

const OVERVIEW_ITEMS = 5;
const queueOverview = Effect.fn("mcp.queueOverview")(function* (cursor: number, limit: number) {
  const { threads, projection } = yield* readThread(undefined);
  const candidates = yield* threads
    .listProjectThreads({
      projectId: projection.thread.projectId,
      includeSubagents: true,
      liveCandidatesOnly: true,
    })
    .pipe(Effect.mapError(unavailable));
  const queues = yield* Effect.forEach(
    candidates,
    ({ id }) =>
      readQueue(id).pipe(
        Effect.map((queue) => ({ threadId: id, ...queue })),
        // A thread deleted since the listing has no queue to show.
        Effect.catchIf(
          (error) => error.code === "thread_not_found",
          () => Effect.undefined,
        ),
      ),
    { concurrency: 2 },
  );
  const waiting = queues
    .flatMap((queue) => {
      if (queue === undefined || queue.runs.length === 0) return [];
      const since = Math.min(...queue.runs.map((run) => DateTime.toEpochMillis(run.requestedAt)));
      return [{ ...queue, since }];
    })
    .toSorted((left, right) => left.since - right.since);
  const end = cursor + limit;
  return {
    threads: waiting.slice(cursor, end).map(({ threadId, title, activeRunId, runs, entry }) => ({
      threadId,
      title,
      activeRunId,
      waiting: runs.length,
      items: runs.slice(0, OVERVIEW_ITEMS).flatMap((run) => entry(run.id, 200) ?? []),
    })),
    nextCursor: end < waiting.length ? end : null,
  };
});

const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
/**
 * Makes a subagent a standalone thread: a delegated child moves in place, while a provider's own
 * subagent, which cannot take messages, is forked from its transcript.
 */
const detachSubagent = Effect.fn("mcp.detachSubagent")(function* (
  threadId: ThreadId | undefined,
  title: string | undefined,
) {
  const childId = yield* required(threadId, "threadId");
  const { scope, threads, projection } = yield* readThread(childId);
  const refuse = (message: string) =>
    Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
  // Its parent or the user decides whether it leaves.
  if (scope.thread?.threadId === childId) {
    return yield* refuse("A subagent cannot move itself out of its parent.");
  }
  const mode = subagentDetachMode(projection.thread);
  if (mode === null) {
    return yield* refuse(
      projection.thread.delegatedFrom != null
        ? "A task a linked environment delegated here stays with its thread there."
        : "This thread is not a subagent.",
    );
  }
  const parentThreadId = projection.thread.lineage.parentThreadId;
  // A move also settles the parent's task and writes there, so the caller must be able to write it.
  if (mode === "move" && parentThreadId !== null) {
    yield* McpToolAccess.assertWritesThread(parentThreadId);
  }
  const commandId = yield* newCommandId();
  const newTitle = firstLineTitle(title);
  if (mode === "move") {
    const result = yield* threads
      .dispatch({
        type: "thread.subagent.detach",
        commandId,
        threadId: childId,
        ...(newTitle === undefined ? {} : { title: newTitle }),
      })
      .pipe(Effect.mapError(dispatchFailure));
    return { sequence: result.sequence, targetThreadId: childId, detached: "moved" as const };
  }
  const targetThreadId = ThreadId.make(`${commandId}:fork`);
  const result = yield* threads
    .dispatch({
      type: "thread.fork",
      commandId,
      sourceThreadId: childId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      standalone: true,
      title: newTitle ?? projection.thread.title,
      createdBy: "agent",
      creationSource: "mcp",
    })
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence, targetThreadId, detached: "forked" as const };
});
/**
 * The reverse of detach: the caller's thread takes listed thread `threadId` as its subagent,
 * owned by the caller's running turn, and is woken with its result like a delegate_task child.
 */
const attachSubagent = Effect.fn("mcp.attachSubagent")(function* (input: {
  readonly threadId: ThreadId | undefined;
  readonly task: string | undefined;
}) {
  const refuse = (message: string) =>
    Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));
  const childId = yield* required(input.threadId, "threadId");
  const { scope, threads, projection: child } = yield* readThread(childId);
  if (scope.thread === undefined) {
    return yield* refuse("Attach from inside a thread: the calling thread becomes the parent.");
  }
  const { projection: parent } = yield* readThread(scope.thread.threadId, ["runs"], {
    runStatuses: ["preparing", "starting", "running", "waiting"],
  });
  const refusal = subagentAttachRefusal(child.thread, parent.thread);
  if (refusal !== null) return yield* refuse(refusal);
  // Checked again under the locks; refusing here keeps the parent-then-child lock order safe.
  const seen = new Set<ThreadId>();
  let ancestor = parent.thread.lineage.parentThreadId;
  while (ancestor !== null && !seen.has(ancestor)) {
    if (ancestor === childId) {
      return yield* refuse(`Thread ${childId} is an ancestor of this thread.`);
    }
    seen.add(ancestor);
    const shell = yield* threads.getThreadShell(ancestor).pipe(Effect.mapError(unavailable));
    ancestor = shell?.lineage.parentThreadId ?? null;
  }
  const parentRun = ThreadManagement.latestActiveRun(parent);
  if (
    parentRun === undefined ||
    parentRun.rootNodeId === null ||
    parentRun.providerInstanceId !== scope.thread.providerInstanceId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "Attaching a subagent needs an active run owned by this MCP provider session.",
    });
  }
  const commandId = yield* newCommandId();
  const result = yield* threads
    .dispatch({
      type: "thread.subagent.attach",
      createdBy: "agent",
      creationSource: "mcp",
      commandId,
      threadId: childId,
      parentThreadId: parent.thread.id,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId,
      ...(input.task === undefined ? {} : { task: input.task }),
      // Nothing blocks on an attach, so every result wakes the caller.
      completionWake: "always",
    })
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence, targetThreadId: childId, attached: true as const };
});

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          if (input.action === "detach") return yield* detachSubagent(input.threadId, input.title);
          if (input.action === "attach") {
            return yield* attachSubagent({ threadId: input.threadId, task: input.task });
          }
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          return {
            requestIds: projection.runtimeRequests
              .filter(
                (request) =>
                  request.kind === "user_input" &&
                  request.status === "pending" &&
                  request.readCheck === undefined,
              )
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const answeredBy = McpInvocationContext.callerThread(
          yield* McpInvocationContext.McpInvocationContext,
        );
        const { threads, projection, item } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const questionIds = new Set(item.questions.map((question) => question.id));
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers: normalizeAnswerKeys(answers, questionIds),
            createdBy: "agent",
            creationSource: "mcp",
            ...(answeredBy === undefined ? {} : { answeredBy }),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read" || input.action === "overview",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const cursor = input.cursor ?? 0;
        const limit = input.limit ?? 20;
        if (input.action === "overview") return yield* queueOverview(cursor, limit);
        const { activeRunId, runs, entry } = yield* readQueue(input.threadId);
        if (input.action === "list") {
          const end = cursor + limit;
          return {
            activeRunId,
            items: runs.slice(cursor, end).flatMap((run) => entry(run.id, 1000) ?? []),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          entry(queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        if (input.action === "send_all") {
          const targetRunId = yield* steerTarget(input.threadId, input.targetRunId);
          return yield* dispatch(input.threadId, (common) => ({
            ...common,
            type: "queued-messages.send-all",
            targetRunId,
          }));
        }
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* steerTarget(input.threadId, input.targetRunId);
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        return yield* threads
          .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
