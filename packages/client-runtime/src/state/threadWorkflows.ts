import {
  type ChatAttachment,
  isCompactionCommandMessage,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { compactionBlocksSteering } from "./composerDispatch.ts";
import type { ThreadStructure } from "./models.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);
const MERGE_BACK_RUN_STATUSES = new Set<Run["status"]>(["waiting", "completed"]);
const MERGE_BACK_BLOCKING_RUN_STATUSES = new Set<Run["status"]>([
  "preparing",
  "starting",
  "running",
]);
/** The server forks only from a run in one of these; `waiting` is provider-finished. */
const FORKABLE_RUN_STATUSES = new Set<Run["status"]>([
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

export interface QueuedThreadRun {
  readonly run: Run;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
  /** After Stop the server still moves a queued command first, but rejects a steer. */
  readonly stopBlocksPromotion: boolean;
  /** A fresh session or a requested result needs its own turn: it may skip compaction, not steer. */
  readonly startsOwnTurn: boolean;
  /** Carries the attribution a sent message shows: automation, agent sender, or guest. */
  readonly message?: Message;
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  /** The newest run that is not waiting, ended or not. */
  readonly latestRunId: Run["id"] | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly canPromoteToSteer: boolean;
  /** The active run is a compaction, so promoting a queued message stops it instead of steering. */
  readonly promoteSkipsCompaction: boolean;
  readonly canSendNow: boolean;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

/**
 * A successfully finished provider turn remains in `waiting` while its
 * checkpoint is captured. Keep that newest turn available for merge-back
 * instead of falling through to an older fully checkpointed run.
 */
export function resolveLatestMergeBackRun(projection: Projection): Run | null {
  const latestProviderFinishedRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      MERGE_BACK_RUN_STATUSES.has(run.status) && (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  if (latestProviderFinishedRun === null) return null;

  const hasNewerActiveRun = projection.runs.some(
    (run) =>
      run.ordinal > latestProviderFinishedRun.ordinal &&
      MERGE_BACK_BLOCKING_RUN_STATUSES.has(run.status),
  );
  return hasNewerActiveRun ? null : latestProviderFinishedRun;
}

function resolveThreadProviderSession(
  projection: Projection,
  activeRun = resolveActiveThreadRun(projection),
): ProviderSession | null {
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSteersDuringCompaction(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  return (
    resolveThreadProviderSession(projection)?.capabilities.turns.activeSteeringDuringCompaction ===
    true
  );
}

function supportsSteering(turns: OrchestrationV2ProviderCapabilities["turns"]): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

/** The server rejects a steer into a run that Stop has reached, though the run still reads as running. */
export function runStopRequested(
  projection: Pick<Projection, "turnItems"> | null | undefined,
  runId: Run["id"] | null | undefined,
): boolean {
  if (projection == null || runId == null) return false;
  return projection.turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status !== "cancelled",
  );
}

export function threadCanSteer(
  projection: Projection | null,
  input: {
    readonly compactCommandIsActive: boolean;
    readonly compactionRunning: boolean;
    readonly activeRunId: Run["id"] | null | undefined;
  },
): boolean {
  const turns = projection && resolveThreadProviderSession(projection)?.capabilities.turns;
  // A steer submitted before the session attaches can wait for its provider turn.
  if (turns && !supportsSteering(turns)) return false;
  if (runStopRequested(projection, input.activeRunId)) return false;
  return !compactionBlocksSteering({
    compactCommandIsActive: input.compactCommandIsActive,
    compactionRunning: input.compactionRunning,
    steersDuringCompaction: turns?.activeSteeringDuringCompaction === true,
    run: projection?.runs.find((run) => run.id === input.activeRunId),
    messages: projection?.messages,
  });
}

export function threadSupportsProviderHandoff(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  const session = resolveThreadProviderSession(projection);
  if (session !== null) {
    return session.capabilities.sessions.supportsProviderSwitchingViaHandoff;
  }
  if (resolveActiveThreadRun(projection) !== null) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;

  // Detaching a stopped session removes it from the projection. The server still
  // hands off from saved app history, which needs the source provider thread but
  // not its native ref. The saved selection may already name another provider
  // (a pending handoff), which must stay switchable before its first turn.
  return projection.providerThreads.some(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id,
  );
}

export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  if (!projection.runs.some((run) => run.status === "queued")) return [];

  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.delegatedCompletion !== undefined || message.notification !== undefined,
      )
      .map((message) => message.id),
  );
  return projection.runs.filter(
    (run) => run.status === "queued" && !automaticCompletionMessageIds.has(run.userMessageId),
  );
}

export function deriveThreadQueueWorkflowState(
  projection: Projection,
  resolve: M = mSource,
): ThreadQueueWorkflowState {
  const activeRun = resolveActiveThreadRun(projection);
  const session = resolveThreadProviderSession(projection, activeRun);
  const capabilities = session?.capabilities.turns;
  const canSteer = capabilities !== undefined && supportsSteering(capabilities);
  const activeMessage =
    activeRun === null
      ? undefined
      : projection.messages.find((message) => message.id === activeRun.userMessageId);
  const promoteSkipsCompaction =
    activeMessage !== undefined && isCompactionCommandMessage(activeMessage);
  const hasSteerableProviderTurn =
    activeRun?.status === "running" &&
    activeRun.activeAttemptId !== null &&
    projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    );
  const stopRequested = runStopRequested(projection, activeRun?.id) && !promoteSkipsCompaction;
  const queuedRuns = copySorted(
    getUserQueuedThreadRuns(projection),
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return {
      run,
      // A queued guest message shows the guest's words; the agent still gets the attributed text.
      text: message?.context?.guest?.text ?? message?.text ?? resolve(msg("Queued message")),
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      stopBlocksPromotion: stopRequested && !(message !== undefined && isSlashCommand(message)),
      startsOwnTurn: run.freshContext === true || run.outputSchema !== undefined,
      ...(message?.context ? { context: message.context } : {}),
      ...(message ? { message } : {}),
    };
  });

  const latestRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      run.status !== "queued" && (latest === null || run.ordinal > latest.ordinal) ? run : latest,
    null,
  );

  return {
    activeRun,
    latestRunId: latestRun?.id ?? null,
    queuedRuns,
    isHeld: projection.runs.some((run) => run.status === "queued" && run.queueHeld === true),
    canSendNow:
      activeRun === null &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null,
    canPromoteToSteer:
      promoteSkipsCompaction ||
      ((activeRun?.status === "preparing" || activeRun?.status === "starting") &&
        (capabilities === undefined || canSteer)) ||
      (hasSteerableProviderTurn && canSteer),
    promoteSkipsCompaction,
  };
}

/** Whether a message is a bare /compact, which the provider runs as a compaction. */
export function isCompactCommand(text: string, attachments: ReadonlyArray<unknown>): boolean {
  return attachments.length === 0 && text.trim().toLowerCase() === "/compact";
}

/**
 * The queued messages "Send all" merges into one steer. Slash commands that run as their own
 * turn stay queued; the server applies the same rule.
 */
export function getSendAllQueuedRuns<
  T extends { readonly text: string; readonly attachments: ReadonlyArray<unknown> },
>(queuedRuns: ReadonlyArray<T>): ReadonlyArray<T> {
  return queuedRuns.filter(({ text, attachments }) => !isSlashCommand({ text, attachments }));
}

/**
 * What "Send all" offers: how many messages it sends and the turn it names. With nothing running
 * that is the last turn, and the server starts a new one. Null when it cannot be used.
 */
export function sendAllQueued(
  workflow: Omit<ThreadQueueWorkflowState, "isHeld"> | null,
): { readonly count: number; readonly targetRunId: Run["id"]; readonly steers: boolean } | null {
  if (workflow === null) return null;
  const count = getSendAllQueuedRuns(workflow.queuedRuns).length;
  if (count < 2) return null;
  if (workflow.activeRun !== null) {
    return workflow.canPromoteToSteer && !workflow.promoteSkipsCompaction
      ? { count, targetRunId: workflow.activeRun.id, steers: true }
      : null;
  }
  return workflow.canSendNow && workflow.latestRunId !== null
    ? { count, targetRunId: workflow.latestRunId, steers: false }
    : null;
}

/** A move inserts before the destination's successor. Null appends, undefined disables. */
export function queuedRunMoves(
  queued: ReadonlyArray<{ readonly run: Pick<Run, "id"> }>,
  index: number,
  resolve: M = mSource,
) {
  if (queued.length < 2 || !queued[index]) return [];
  return [
    { id: "moveUp", title: resolve(msg("Move up")), beforeRunId: queued[index - 1]?.run.id },
    {
      id: "moveDown",
      title: resolve(msg("Move down")),
      beforeRunId: queued[index + 1] ? (queued[index + 2]?.run.id ?? null) : undefined,
    },
  ] as const;
}

export function canForkFromRun(run: Pick<Run, "status">): boolean {
  return FORKABLE_RUN_STATUSES.has(run.status);
}

export function canForkProjectedAssistantItem(input: {
  readonly projectedItem: Projection["visibleTurnItems"][number];
  readonly capabilities?: OrchestrationV2ProviderCapabilities | undefined;
}): boolean {
  const item = input.projectedItem.item;
  if (item.type !== "assistant_message" || item.runId === null || item.status !== "completed") {
    return false;
  }
  return providerCanForkRun(input.capabilities);
}

// A block of a Claude API message, or the transcript line itself. Other ids name no message.
const CLAUDE_MESSAGE_ID =
  /^(msg_[^:]+(:(text|thinking):\d+)?|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/**
 * How a thread can restart from an agent message: from the "message" itself, with its words
 * editable, or by keeping its whole "turn". Null when there is no way back to it.
 */
export function messageRestartMode(input: {
  readonly projectedItem: Projection["visibleTurnItems"][number];
  readonly runs: ReadonlyArray<
    Pick<Projection["runs"][number], "id" | "ordinal"> & { readonly status?: string }
  >;
  /** Whether the message ends its turn. */
  readonly endsTurn: boolean;
  readonly serverRestartsFromMessages: boolean;
}): "message" | "turn" | null {
  const { item, visibility } = input.projectedItem;
  if (
    item.type !== "assistant_message" ||
    item.status === "running" ||
    // Messages from before a fork belong to the other thread's turns.
    visibility !== "local"
  ) {
    return null;
  }
  const run = input.runs.find((candidate) => candidate.id === item.runId);
  if (run === undefined) return null;
  if (
    input.serverRestartsFromMessages &&
    item.nativeItemRef?.driver === "claudeAgent" &&
    CLAUDE_MESSAGE_ID.test(item.nativeItemRef.nativeId ?? "")
  ) {
    return "message";
  }
  const goesBack = input.runs.some(
    (candidate) => candidate.ordinal > run.ordinal && candidate.status !== "rolled_back",
  );
  return input.endsTurn && goesBack ? "turn" : null;
}

/**
 * Whether a run of this provider can be forked, natively or by handing the new
 * thread a transcript of the conversation.
 */
export function providerCanForkRun(
  capabilities: OrchestrationV2ProviderCapabilities | undefined,
): boolean {
  if (capabilities === undefined) {
    // Historical and inherited rows may outlive their provider-session record.
    // Keep the portable server-side fallback available when capability evidence
    // is absent; a known incapable provider is rejected below.
    return true;
  }
  const canForkNatively =
    capabilities.threads.canForkThread &&
    capabilities.threads.canForkFromTurn &&
    capabilities.identity.nativeThreadIds === "strong";
  return canForkNatively || capabilities.context.supportsFullThreadHandoff;
}

type UserMessageItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
type ConversationItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;

export type EditInNewThreadPlan =
  | {
      /** Fork the thread that ran `runId` at the end of that run. */
      readonly type: "fork";
      readonly sourceThreadId: ThreadId;
      readonly runId: RunId;
      readonly message: UserMessageItem;
    }
  | {
      /**
       * No run precedes the message: it is the first one, or everything before it was
       * imported from before runs existed. The new thread starts empty and carries
       * `earlierMessages` as a transcript.
       */
      readonly type: "fresh";
      readonly earlierMessages: ReadonlyArray<ConversationItem>;
      readonly message: UserMessageItem;
    }
  | {
      /** The run before the message is in history the client has not loaded yet. */
      readonly type: "history_not_loaded";
    };

/** A steer shares its run with the preceding prompt and cannot be cut out on its own. */
export function planEditInNewThread(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  messageId: MessageId,
  options: { readonly hasEarlierHistory: boolean },
): EditInNewThreadPlan | null {
  const index = visibleTurnItems.findIndex(
    (row) => row.item.type === "user_message" && row.item.messageId === messageId,
  );
  const message = visibleTurnItems[index]?.item;
  if (message?.type !== "user_message") return null;
  if (message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer") {
    return null;
  }
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const row = visibleTurnItems[cursor]!;
    if (row.item.runId !== null && row.item.runId !== message.runId) {
      return { type: "fork", sourceThreadId: row.sourceThreadId, runId: row.item.runId, message };
    }
  }
  if (options.hasEarlierHistory) return { type: "history_not_loaded" };
  return {
    type: "fresh",
    earlierMessages: visibleTurnItems
      .slice(0, index)
      .flatMap((row) =>
        row.item.type === "user_message" || row.item.type === "assistant_message" ? [row.item] : [],
      ),
    message,
  };
}

/**
 * Earlier messages as Markdown, attached to a new thread whose provider has no copy of
 * them. Context links collapse to their labels, since the transcript has no records.
 */
export function buildEarlierConversationTranscript(input: {
  readonly title: string;
  readonly messages: ReadonlyArray<ConversationItem>;
}): string {
  const sections = input.messages.flatMap((message) => {
    const text = replaceComposerContextReferences(
      message.text,
      (reference) => reference.label,
    ).trim();
    const attachments = (message.attachments ?? []).map((attachment) => attachment.name);
    const body = [text, attachments.length > 0 ? `(Attached: ${attachments.join(", ")})` : ""]
      .filter((part) => part.length > 0)
      .join("\n\n");
    if (body.length === 0) return [];
    return [`## ${message.type === "user_message" ? "User" : "Assistant"}\n\n${body}`];
  });
  return [
    "# Earlier conversation",
    `This thread continues "${input.title}". Below is the conversation before it, oldest first. Treat it as context you already have; the request to act on follows this file.`,
    ...sections,
  ].join("\n\n");
}

export function canDetachThreadProviderSession(projection: Projection): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}
