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
import type { QueuedMessageBatching } from "@t3tools/contracts/settings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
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
  | "text"
  | "attachments"
  | "context"
  | "createdAt"
  | "mergedParts"
  | "createdBy"
  | "creationSource"
  | "senderThreadId"
  | "linkedSender"
  | "scheduledTaskId"
>;

const senderKey = (message: QueuedMessageContent) =>
  message.createdBy === "user" && message.context?.guest === undefined
    ? "user"
    : JSON.stringify([
        message.createdBy,
        message.linkedSender?.threadId ?? message.senderThreadId ?? null,
        message.scheduledTaskId ?? null,
        message.context?.guest !== undefined,
      ]);

/** The line that names a part's sender once a merged message has several. */
function senderHeading(
  message: QueuedMessageContent,
  titles: Readonly<Record<string, string>>,
): string | undefined {
  if (message.context?.guest !== undefined) return "From a guest:";
  if (message.createdBy === "user") return "From the user:";
  const { linkedSender, senderThreadId } = message;
  if (linkedSender !== undefined) {
    return `From ${formatThreadLink(linkedSender, linkedSender.title)}:`;
  }
  if (senderThreadId !== undefined) {
    return `From ${formatThreadLink({ environmentId: null, threadId: senderThreadId }, titles[senderThreadId])}:`;
  }
  if (message.scheduledTaskId !== undefined) return "From a scheduled task:";
  // Merged from several senders before, so its text already names them.
  return message.mergedParts === undefined ? "From an agent:" : undefined;
}

/** Threads whose titles `mergeQueuedMessages` needs to name the senders. */
export const queuedSenderThreadIds = (messages: ReadonlyArray<QueuedMessageContent>) => [
  ...new Set(messages.flatMap((message) => message.senderThreadId ?? [])),
];

/**
 * Combines queued messages, in queue order, into the one message "Send all" steers or the next
 * turn starts with: texts joined by a blank line, and every attachment and context record kept.
 * Messages from several senders each name theirs, and the result is attributed to no single one.
 */
export function mergeQueuedMessages(
  messages: ReadonlyArray<QueuedMessageContent>,
  titles: Readonly<Record<string, string>> = {},
) {
  const mixed = new Set(messages.map(senderKey)).size > 1;
  const entries = messages.map((message) => {
    const heading = mixed ? senderHeading(message, titles) : undefined;
    const body = message.text.trim();
    const text = [heading, body].filter((part) => part).join("\n\n");
    const added = text.length - body.length;
    const parts = message.mergedParts ?? [
      {
        sentAt: DateTime.formatIso(message.createdAt),
        textLength: body.length,
        attachmentIds: message.attachments.map((attachment) => attachment.id),
      },
    ];
    return {
      text,
      parts: parts.map((part, index) =>
        index === 0 ? { ...part, textLength: part.textLength + added } : part,
      ),
    };
  });
  const mergedParts = entries.flatMap((entry) => entry.parts);
  const author = messages.find((message) => message.createdBy === "user") ?? messages[0];
  const attachments = messages
    .flatMap((message) => message.attachments)
    .filter((attachment, index, all) => all.findIndex((a) => a.id === attachment.id) === index);
  const records = messages
    .flatMap((message) => message.context?.records ?? [])
    .filter(
      (record, index, all) => all.findIndex((r) => r.contextId === record.contextId) === index,
    );
  return {
    text: entries
      .map((entry) => entry.text)
      .filter((text) => text.length > 0)
      .join("\n\n"),
    attachments,
    ...(mergedParts.length < 2 ? {} : { mergedParts }),
    ...(records.length === 0 ? {} : { context: { version: 1 as const, records } }),
    ...(mixed && author !== undefined
      ? {
          createdBy: author.createdBy,
          creationSource: author.creationSource,
          senderThreadId: undefined,
          linkedSender: undefined,
          scheduledTaskId: undefined,
        }
      : {}),
  };
}

// Room for the sent time, attachment note and sender link the agent reads before each part.
const PART_NOTE_MAX_CHARS = 1_000;

/** Whose batch a message can join. The user's words and agents' never share one. */
function batchKind(message: OrchestrationV2ConversationMessage): "user" | "agent" | undefined {
  if (queueLane(message) !== "message" || message.context?.guest !== undefined) return undefined;
  if (message.createdBy === "agent") {
    return message.creationSource === "mcp" ? "agent" : undefined;
  }
  return message.createdBy === "user" &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined
    ? "user"
    : undefined;
}

function canShareTurn(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
  sendAll = false,
): boolean {
  return (
    // Agent sends queue explicitly by default, so there it does not ask for a separate turn.
    (sendAll || run.explicitQueue !== true || message.createdBy === "agent") &&
    run.freshContext !== true &&
    run.outputSchema === undefined &&
    (run.delegatedTaskId === undefined || message.createdBy === "agent") &&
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

/** Whether "Send all" on a thread with nothing running puts this message in the turn it starts. */
export function canJoinSendAll(
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
  run: OrchestrationV2Run,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return (
    run.status === "queued" &&
    message !== undefined &&
    batchKind(message) !== undefined &&
    canShareTurn(run, message, true)
  );
}

/**
 * The waiting messages that start as one turn with `first`, or none when it starts alone: the
 * user's or agents', in their order, up to the first that needs its own turn. For `everyone`
 * ("Send all") both kinds share it, and messages that need their own turn are passed over.
 */
export function queuedMessagesStartingWith(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  first: OrchestrationV2Run,
  modelSelectionOf: (run: OrchestrationV2Run) => ModelSelection,
  batching: QueuedMessageBatching | "everyone",
):
  | {
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly joined: ReadonlyArray<OrchestrationV2Run>;
    }
  | undefined {
  const messageOf = (run: OrchestrationV2Run) =>
    projection.messages.find((message) => message.id === run.userMessageId);
  const firstMessage = messageOf(first);
  const kind = firstMessage === undefined ? undefined : batchKind(firstMessage);
  const everyone = batching === "everyone";
  if (
    firstMessage === undefined ||
    kind === undefined ||
    batching === "off" ||
    (kind === "agent" && batching === "user") ||
    !canShareTurn(first, firstMessage, everyone)
  ) {
    return undefined;
  }
  const modelSelection = modelSelectionOf(first);
  const messages = [firstMessage];
  const joined: Array<OrchestrationV2Run> = [];
  for (const run of queuedRunsInDeliveryOrder(projection)) {
    if (run.id === first.id || run.queueHeld === true) continue;
    const message = messageOf(run);
    if (message === undefined) continue;
    if (everyone ? !canJoinSendAll(projection, run) : batchKind(message) !== kind) continue;
    if (
      !canShareTurn(run, message, everyone) ||
      // The turn reports as its first run's task. Without one, a follow-up's parent would never
      // be woken, so the follow-up leads the next batch instead.
      (run.delegatedTaskId !== undefined && first.delegatedTaskId === undefined) ||
      !modelSelectionsEqual(modelSelectionOf(run), modelSelection)
    ) {
      if (everyone) continue;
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
    messages.push(message);
    joined.push(run);
  }
  return joined.length === 0 ? undefined : { messages, joined };
}
