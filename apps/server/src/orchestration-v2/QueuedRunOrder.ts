import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  parseGoalCommand,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  startsWithProviderCommand,
} from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) laneByMessageId.set(message.id, queueLane(message));
  }
  queued.sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  );
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}

type QueuedMessageContent = Pick<
  OrchestrationV2ConversationMessage,
  "text" | "attachments" | "context" | "createdAt" | "mergedParts"
>;

/**
 * Combines queued messages, in queue order, into the one message "Send all" steers or the next
 * turn starts with: texts joined by a blank line, and every attachment and context record kept.
 */
export function mergeQueuedMessages(messages: ReadonlyArray<QueuedMessageContent>) {
  const mergedParts = messages.flatMap(
    (message) =>
      message.mergedParts ?? [
        {
          sentAt: DateTime.formatIso(message.createdAt),
          textLength: message.text.trim().length,
          attachmentIds: message.attachments.map((attachment) => attachment.id),
        },
      ],
  );
  const attachments = messages
    .flatMap((message) => message.attachments)
    .filter((attachment, index, all) => all.findIndex((a) => a.id === attachment.id) === index);
  const records = messages
    .flatMap((message) => message.context?.records ?? [])
    .filter(
      (record, index, all) => all.findIndex((r) => r.contextId === record.contextId) === index,
    );
  return {
    text: messages
      .map((message) => message.text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n"),
    attachments,
    ...(mergedParts.length < 2 ? {} : { mergedParts }),
    ...(records.length === 0 ? {} : { context: { version: 1 as const, records } }),
  };
}

// Room for the sent time and attachment note the agent reads before each part.
const PART_NOTE_MAX_CHARS = 200;

function isTypedByUser(message: OrchestrationV2ConversationMessage): boolean {
  return (
    queueLane(message) === "message" &&
    message.createdBy === "user" &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.context?.guest === undefined
  );
}

function canShareTurn(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
): boolean {
  return (
    run.explicitQueue !== true &&
    run.freshContext !== true &&
    run.outputSchema === undefined &&
    run.delegatedTaskId === undefined &&
    run.sourcePlanRef === undefined &&
    run.workspacePreparation === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    message.scheduledTaskId === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    // Providers read commands and skills only from the start of a prompt.
    !startsWithProviderCommand(message.text) &&
    parseGoalCommand(message) === null
  );
}

/**
 * The user's waiting messages that start as one turn with `first`, or none when it starts alone.
 * Agent messages and automatic deliveries keep their own turns and are passed over. The user's
 * own order never changes, so the first of their messages that needs its own turn ends the batch.
 */
export function queuedMessagesStartingWith(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  first: OrchestrationV2Run,
  modelSelectionOf: (run: OrchestrationV2Run) => ModelSelection,
):
  | {
      readonly message: OrchestrationV2ConversationMessage;
      readonly joined: ReadonlyArray<OrchestrationV2Run>;
    }
  | undefined {
  const messageOf = (run: OrchestrationV2Run) =>
    projection.messages.find((message) => message.id === run.userMessageId);
  const firstMessage = messageOf(first);
  if (
    firstMessage === undefined ||
    !isTypedByUser(firstMessage) ||
    !canShareTurn(first, firstMessage)
  ) {
    return undefined;
  }
  const modelSelection = modelSelectionOf(first);
  const messages = [firstMessage];
  const joined: Array<OrchestrationV2Run> = [];
  let merged = mergeQueuedMessages(messages);
  for (const run of queuedRunsInDeliveryOrder(projection)) {
    if (run.id === first.id || run.queueHeld === true) continue;
    const message = messageOf(run);
    if (message === undefined || !isTypedByUser(message)) continue;
    if (
      !canShareTurn(run, message) ||
      !modelSelectionsEqual(modelSelectionOf(run), modelSelection)
    ) {
      break;
    }
    const next = mergeQueuedMessages([...messages, message]);
    if (
      expandAssistantCitationsForProvider(next.text).length +
        (next.mergedParts?.length ?? 0) * PART_NOTE_MAX_CHARS >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
      next.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
      (next.context?.records.length ?? 0) > COMPOSER_CONTEXT_MAX_RECORDS
    ) {
      break;
    }
    merged = next;
    messages.push(message);
    joined.push(run);
  }
  return joined.length === 0 ? undefined : { message: { ...firstMessage, ...merged }, joined };
}
