import {
  OrchestratorMcpFailure,
  type NodeId,
  type OrchestratorMcpThreadBroadcastResult,
  type OrchestratorMcpThreadSendInput,
  type ThreadId,
} from "@t3tools/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { readChildren, resolveTaskRef, resolveThreadRef } from "../../childNames.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

/** `threadId` given as the short name of one of the caller's children becomes that child's id. */
const withChildThread = Effect.fn("withChildThread")(function* <
  P extends { readonly threadId: ThreadId },
>(params: P) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return { ...params, threadId: yield* resolveThreadRef(threads, params.threadId) };
});

const withChildTask = Effect.fn("withChildTask")(function* <P extends { readonly taskId: NodeId }>(
  params: P,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return { ...params, taskId: yield* resolveTaskRef(threads, params.taskId) };
});

/** A task result with its child's short name, so the caller can address the child by it. */
const withChildName = Effect.fn("withChildName")(function* <
  A extends { readonly childThreadId: ThreadId | null },
>(result: A) {
  if (result.childThreadId === null) return result;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) return result;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const child = (yield* readChildren(threads, scope.thread.threadId)).find(
    (candidate) => candidate.threadId === result.childThreadId,
  );
  return child === undefined ? result : { ...result, name: child.label };
});

/** "5 steered, 2 started; 3 failed: <reason> (3)", so a long receipt reads at a glance. */
const broadcastSummary = (results: OrchestratorMcpThreadBroadcastResult["results"]) => {
  const delivered = new Map<string, number>();
  const failed = new Map<string, number>();
  for (const result of results) {
    const counts = result.ok ? delivered : failed;
    const key = result.ok ? result.delivery : result.message;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sent = [...delivered].map(([delivery, count]) => `${count} ${delivery}`).join(", ");
  const failures = [...failed].map(([reason, count]) => `${reason} (${count})`).join("; ");
  const failedCount = [...failed.values()].reduce((sum, count) => sum + count, 0);
  return [sent, failedCount === 0 ? "" : `${failedCount} failed: ${failures}`]
    .filter((part) => part.length > 0)
    .join("; ");
};

const invalidSend = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Exactly one of `threadId`, `threadIds` and `children`, with names resolved to thread ids. */
const withSendTargets = Effect.fn("withSendTargets")(function* (
  input: OrchestratorMcpThreadSendInput,
) {
  const given = [input.threadId, input.threadIds, input.children || undefined].filter(
    (target) => target !== undefined,
  ).length;
  if (given !== 1) return yield* invalidSend("Pass one of `threadId`, `threadIds` or `children`.");
  const threads = yield* ThreadManagement.ThreadManagementService;
  let resolved: OrchestratorMcpThreadSendInput;
  if (input.threadId !== undefined) {
    resolved = { ...input, threadId: yield* resolveThreadRef(threads, input.threadId) };
  } else if (input.threadIds !== undefined) {
    const ids = yield* Effect.forEach(input.threadIds, (ref) => resolveThreadRef(threads, ref));
    resolved = { ...input, threadIds: [...new Set(ids)] };
  } else {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const caller = yield* McpInvocationContext.requireThreadScope(scope, "`children`");
    const live = (yield* readChildren(threads, caller.thread.threadId)).filter(
      (child) => child.live,
    );
    if (live.length === 0) return yield* invalidSend("You have no live child threads.");
    // A send to a finished child starts a new run, so a broadcast reaches working ones by default.
    const targets = input.includeFinished === true ? live : live.filter((child) => child.active);
    if (targets.length === 0) {
      return yield* invalidSend(
        `None of your ${live.length} child threads is working. Name the ones you mean in \`threadIds\`, or pass \`includeFinished: true\` to start a new run in each.`,
      );
    }
    const { children: _children, includeFinished: _includeFinished, ...rest } = input;
    resolved = { ...rest, threadIds: targets.map((child) => child.threadId) };
  }
  return resolved;
});
// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const groupsHidden = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.threadGroups !== true,
);
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T) => thread;

const UNMATCHED_WAIT_CODES = {
  finished: "task_not_found_finished",
  never_listed: "task_not_found_never_listed",
} as const;

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* withChildName(yield* service.delegateTask(scope, input));
    }),
  ),
  codex_review: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.codexReview(scope, input);
    }),
  ),
  task_status: McpToolAccess.resolvingParams(
    withChildTask,
    McpToolAccess.actsAsCaller(({ taskId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* withChildName(yield* service.taskStatus(scope, taskId));
      }),
    ),
  ),
  task_cancel: McpToolAccess.resolvingParams(
    withChildTask,
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.cancelTask(scope, input);
      }),
    ),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.mapError((cause) => {
            const failure = new OrchestratorMcpFailure({
              code:
                cause.reason === "unmatched"
                  ? "task_not_found"
                  : cause.reason === "unsupported" || cause.reason === "user_action_unsupported"
                    ? "invalid_request"
                    : "orchestration_error",
              message: cause.message,
            });
            // The agent reads one failure; analytics also learns whether the id was ever a task.
            return cause.unmatchedKind === undefined
              ? failure
              : Object.defineProperty(failure, ToolFailures.FailureCode, {
                  value: UNMATCHED_WAIT_CODES[cause.unmatchedKind],
                });
          }),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(
      ({
        scheduledTaskId,
        prompt,
        title,
        schedule,
        enabled,
        freshSession,
        bindToCurrentThread,
        sendMode,
      }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            freshSession,
            bindToCurrentThread,
            sendMode,
          });
        }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listThreads(scope, input);
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(groupsHidden, (hidden) =>
        hidden ? { ...listed, threads: listed.threads.map(withoutGroup) } : listed,
      ),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.resolvingParams(
      withChildThread,
      McpToolAccess.readsHistory((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.readThread(scope, input);
        }),
      ),
    ),
    (_input, _environmentId, read) =>
      Effect.map(groupsHidden, (hidden) =>
        hidden ? { ...read, thread: withoutGroup(read.thread) } : read,
      ),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.resolvingParams(
      withSendTargets,
      McpToolAccess.writesThreads(
        // Broadcast targets are checked one by one below, so one refusal fails only its own send.
        (input) => [input.threadId],
        ({ threadIds, children: _children, includeFinished: _includeFinished, ...input }) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            if (threadIds === undefined) {
              if (input.threadId === undefined) return yield* invalidSend("Pass `threadId`.");
              return yield* service.sendToThread(scope, { ...input, threadId: input.threadId });
            }
            const results: Array<OrchestratorMcpThreadBroadcastResult["results"][number]> = [];
            for (const threadId of threadIds) {
              const sent = yield* McpToolAccess.assertWritesThread(threadId).pipe(
                Effect.andThen(
                  service.sendToThread(scope, {
                    ...input,
                    threadId,
                    // Each target needs its own idempotency key.
                    ...(input.clientRequestId === undefined
                      ? {}
                      : { clientRequestId: `${input.clientRequestId}#${threadId}` }),
                  }),
                ),
                Effect.map((result) => ({ ok: true as const, ...result })),
                Effect.catch((error) =>
                  Effect.succeed({
                    ok: false as const,
                    threadId,
                    code: error.code,
                    message: error.message,
                  }),
                ),
              );
              results.push(sent);
            }
            return {
              summary: broadcastSummary(results),
              results,
            } satisfies OrchestratorMcpThreadBroadcastResult;
          }),
      ),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        if (!("results" in sent)) {
          return yield* remote.followUp(
            scope,
            environmentId,
            input,
            OrchestratorMcpService.withThreadSendQueueNote(sent),
          );
        }
        const results: Array<OrchestratorMcpThreadBroadcastResult["results"][number]> = [];
        for (const result of sent.results) {
          if (!result.ok) {
            results.push(result);
            continue;
          }
          const { ok: _ok, name, ...receipt } = result;
          const send = OrchestratorMcpService.withThreadSendQueueNote(receipt);
          // The message went out either way, so a follow-up that cannot be recorded keeps its receipt.
          const followed = yield* remote
            .followUp(scope, environmentId, input, send)
            .pipe(
              Effect.catch((error) => Effect.succeed({ ...send, followUpError: error.message })),
            );
          results.push({ ok: true, ...(name === undefined ? {} : { name }), ...followed });
        }
        return {
          summary: broadcastSummary(results),
          results,
        } satisfies OrchestratorMcpThreadBroadcastResult;
      }),
  ),
  t3_thread_wait: McpToolAccess.resolvingParams(
    withChildThread,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.waitForThread(scope, input);
      }),
    ),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.resolvingParams(
    withChildThread,
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.interruptThread(scope, input);
        }),
    ),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
