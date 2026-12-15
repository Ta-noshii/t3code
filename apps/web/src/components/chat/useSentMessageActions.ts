import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MessageId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import {
  composerDraftHasUserContent,
  copyComposerDraftSettings,
  sentMessageEditDraftId,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { assetEnvironment } from "../../state/assets";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import type { ChatMessage, SessionPhase } from "../../types";
import type { makeThreadErrorSetter } from "../ChatView.logic";
import { openRevertConfirm } from "./ChatOverlayHosts";
import { prepareMessageForDraft, restoreMessageIntoDraft, rewindToMessage } from "./chatViewSend";
import { discardQueuedEditDraft } from "./queuedMessageEdit";
import {
  hasReadyFileSnapshot,
  planEditedSend,
  readSentMessageEdit,
  sentMessageEditsAtom,
  startSentMessageEdit,
  updateSentMessageEdit,
  waitUntil,
  writeSentMessageEdit,
} from "./sentMessageEdit";

const TURN_SETTLE_TIMEOUT_MS = 20_000;

/** The sent message being edited in this thread, and the composer draft that holds it. */
export function useSentMessageEditState(input: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly activeThreadId: ThreadId | null;
}) {
  const threadKey = scopedThreadKey(input.routeThreadRef);
  const stored = useAtomValue(sentMessageEditsAtom)[threadKey] ?? null;
  const editing = input.activeThreadId === null ? null : stored;
  return {
    editing,
    isEditing: editing !== null,
    draftTarget: sentMessageEditDraftId(input.routeThreadRef),
  };
}

export type SentMessageEditState = ReturnType<typeof useSentMessageEditState>;

/**
 * What a sent message offers: edit it in the composer and send it in its place, retry the
 * latest one, undo a send that is still running, and remove it and everything after it.
 * Each one rewinds the thread to before the message, stopping a running turn first.
 */
export function useSentMessageActions(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly serverProjection: ThreadStructure | null;
  readonly worktreePath: string | null;
  readonly timelineMessages: ReadonlyArray<ChatMessage>;
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isRevertingCheckpoint: boolean;
  readonly supportsConversationRollback: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableLabel: string | null;
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly sentMessageEdit: SentMessageEditState;
  readonly queuedRunEdit: { readonly isEditing: boolean; readonly cancelEdit: () => void };
  readonly interrupt: () => Promise<void>;
  /** The composer's own send, which sends whatever the composer holds. */
  readonly send: () => Promise<void>;
  /** Rewinds and puts the message back in the composer. */
  readonly revertIntoComposer: (
    turnCount: number,
    messageId: MessageId,
    restoreFiles: boolean,
  ) => Promise<void>;
}) {
  const {
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    worktreePath,
    threadDraftTarget,
    composerRef,
    setThreadError,
    sentMessageEdit,
  } = input;
  const m = useMessages();
  const editKey = scopedThreadKey(routeThreadRef);
  const editDraftTarget = sentMessageEditDraftId(routeThreadRef);
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const revertThreadCheckpoint = useOrchestrationCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });

  // Actions await interrupts and rewinds; these read the render after the wait, not before it.
  const readLive = useStableCallback(() => ({
    turnBusy: input.phase === "running" || input.phase === "connecting" || input.isSendBusy,
    reverting: input.isRevertingCheckpoint,
    projection: input.serverProjection,
    messages: input.timelineMessages,
    showsEditDraft: input.sentMessageEdit.isEditing,
  }));
  const findUserMessage = (messageId: MessageId) => {
    const message = readLive().messages.find((candidate) => candidate.id === messageId);
    return message?.role === "user" ? message : null;
  };

  /** The thread when it can be rewound now; otherwise null, after saying why when it helps. */
  const rewindableThreadId = (): ThreadId | null => {
    if (
      !activeThread ||
      input.isRevertingCheckpoint ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return null;
    }
    if (!input.supportsConversationRollback) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "This provider does not support reverting conversation history. Start a new thread instead.",
          ),
        ),
      );
      return null;
    }
    if (input.activeEnvironmentUnavailable && input.activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        m(
          msg`Reconnect ${{ environment: input.activeEnvironmentUnavailableLabel }} before reverting checkpoints.`,
        ),
      );
      return null;
    }
    return activeThread.id;
  };

  /** Stops the running turn and waits until the thread is idle. False when it did not stop. */
  const settleTurn = async (threadId: ThreadId) => {
    if (!readLive().turnBusy) return true;
    await input.interrupt();
    const settled = await waitUntil(() => !readLive().turnBusy, TURN_SETTLE_TIMEOUT_MS);
    if (!settled) {
      setThreadError(threadId, m(msg("The running turn did not stop. Try again.")));
    }
    return settled;
  };

  const setRewinding = (rewinding: boolean) => {
    useComposerDraftStore.setState((store) => {
      const keys = new Set(store.rewindingThreadKeys);
      if (rewinding) keys.add(routeThreadKey);
      else keys.delete(routeThreadKey);
      return { rewindingThreadKeys: keys };
    });
  };

  /** Rewinds to before `message` and leaves every composer draft alone. */
  const rewindQuietly = async (
    threadId: ThreadId,
    message: ChatMessage,
    turnCount: number,
    restoreFiles: boolean,
  ) => {
    setRewinding(true);
    setThreadError(threadId, null);
    const rewind = await rewindToMessage({
      message,
      environmentId,
      routeThreadRef,
      threadId,
      turnCount,
      restoreFiles,
      restoreComposer: false,
      // Keep the live checkpoint identity when command context refetches a bounded window.
      checkpoint: findRevertCheckpoint(readLive().projection, turnCount),
      draftTarget: threadDraftTarget,
      composerHasPendingAttachments: false,
      createAssetUrl: createAttachmentAssetUrl,
      revertThreadCheckpoint,
    });
    setRewinding(false);
    if (rewind.error !== null) setThreadError(threadId, rewind.error);
    return rewind.error === null;
  };

  const focusComposerSoon = () => {
    window.requestAnimationFrame(() => {
      if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
    });
  };

  const closeEdit = () => {
    discardQueuedEditDraft(editDraftTarget);
    writeSentMessageEdit(editKey, null);
  };

  const cancelEdit = useStableCallback(() => {
    if (readSentMessageEdit(editKey)?.submitting === true) return;
    closeEdit();
    focusComposerSoon();
  });

  /** Opens `messageId` in its own composer draft; the thread's draft stays as it is. */
  const openEdit = async (turnCount: number, messageId: MessageId) => {
    const threadId = rewindableThreadId();
    if (threadId === null) return false;
    const message = findUserMessage(messageId);
    if (message === null) return false;
    if (readSentMessageEdit(editKey)?.submitting === true) return false;
    if (input.queuedRunEdit.isEditing) input.queuedRunEdit.cancelEdit();
    discardQueuedEditDraft(editDraftTarget);
    copyComposerDraftSettings(threadDraftTarget, editDraftTarget);
    startSentMessageEdit(editKey, { messageId, turnCount });
    setThreadError(threadId, null);
    try {
      const files = await prepareMessageForDraft({
        message,
        environmentId,
        draftTarget: editDraftTarget,
        createAssetUrl: createAttachmentAssetUrl,
      });
      if (readSentMessageEdit(editKey)?.messageId !== messageId) return false;
      restoreMessageIntoDraft(message, files, editDraftTarget, threadId);
    } catch (error) {
      if (readSentMessageEdit(editKey)?.messageId === messageId) closeEdit();
      setThreadError(
        threadId,
        error instanceof Error ? error.message : m(msg("Could not open this message for editing.")),
      );
      return false;
    }
    focusComposerSoon();
    return true;
  };
  const beginEdit = useStableCallback((turnCount: number, messageId: MessageId) => {
    void openEdit(turnCount, messageId);
  });

  /** Rewinds to before the edited message, then sends what the composer holds in its place. */
  const submitEdit = useStableCallback(async () => {
    const edit = readSentMessageEdit(editKey);
    if (edit === null || edit.submitting) return;
    const threadId = rewindableThreadId();
    if (threadId === null) return;
    const draft = useComposerDraftStore.getState().getComposerDraft(editDraftTarget);
    if (!composerDraftHasUserContent(draft)) return;
    updateSentMessageEdit(editKey, edit.messageId, { submitting: true });
    const run = async () => {
      const plan = planEditedSend(edit, readLive().turnBusy);
      if (plan.interrupt && !(await settleTurn(threadId))) return;
      if (plan.revert) {
        const message = findUserMessage(edit.messageId);
        if (message === null) {
          setThreadError(threadId, m(msg("This message is no longer in the thread.")));
          return;
        }
        if (!(await rewindQuietly(threadId, message, edit.turnCount, edit.restoreFiles))) return;
        updateSentMessageEdit(editKey, edit.messageId, { reverted: true });
      }
      // The send reads the composer of the latest render, so wait for the rewind to show.
      await waitUntil(() => {
        const live = readLive();
        return !live.turnBusy && !live.reverting && live.showsEditDraft;
      }, TURN_SETTLE_TIMEOUT_MS);
      await input.send();
      const sent = !composerDraftHasUserContent(
        useComposerDraftStore.getState().getComposerDraft(editDraftTarget),
      );
      if (sent && readSentMessageEdit(editKey)?.messageId === edit.messageId) closeEdit();
    };
    await run().finally(() =>
      updateSentMessageEdit(editKey, edit.messageId, { submitting: false }),
    );
  });

  const setRestoreFiles = useStableCallback((restoreFiles: boolean) => {
    const edit = readSentMessageEdit(editKey);
    if (edit !== null) updateSentMessageEdit(editKey, edit.messageId, { restoreFiles });
  });

  /** Sends the latest message again, unchanged, in place of its last answer. */
  const retry = useStableCallback(async (turnCount: number, messageId: MessageId) => {
    if (await openEdit(turnCount, messageId)) await submitEdit();
  });

  /** Stops the turn of a message just sent, removes it, and puts it back in the composer. */
  const undoSend = useStableCallback(async (turnCount: number, messageId: MessageId) => {
    const threadId = rewindableThreadId();
    if (threadId === null) return;
    if (readSentMessageEdit(editKey)?.submitting === true) return;
    // The message returns to the thread's own draft, so no edit may hold the composer.
    if (sentMessageEdit.isEditing) closeEdit();
    if (input.queuedRunEdit.isEditing) input.queuedRunEdit.cancelEdit();
    if (!(await settleTurn(threadId))) return;
    const restoreFiles = hasReadyFileSnapshot(readLive().projection, worktreePath, turnCount);
    await input.revertIntoComposer(turnCount, messageId, restoreFiles);
  });

  const requestRemove = useStableCallback((turnCount: number, messageId: MessageId) => {
    if (rewindableThreadId() === null) return;
    openRevertConfirm(routeThreadKey, { turnCount, messageId });
  });

  /** Removes a message and everything after it; no composer changes. */
  const remove = useStableCallback(
    async (turnCount: number, messageId: MessageId, restoreFiles: boolean) => {
      const threadId = rewindableThreadId();
      if (threadId === null) return;
      const edit = readSentMessageEdit(editKey);
      if (edit?.submitting === true) return;
      if (!(await settleTurn(threadId))) return;
      const message = findUserMessage(messageId);
      if (message === null) return;
      if (!(await rewindQuietly(threadId, message, turnCount, restoreFiles))) return;
      // An edit of a removed message has nothing left to replace.
      if (edit !== null && edit.turnCount >= turnCount) closeEdit();
    },
  );

  const editing = sentMessageEdit.editing;
  return {
    editing,
    canRestoreFiles:
      editing !== null &&
      hasReadyFileSnapshot(input.serverProjection, worktreePath, editing.turnCount),
    beginEdit,
    cancelEdit,
    submitEdit,
    setRestoreFiles,
    retry,
    undoSend,
    requestRemove,
    remove,
  };
}
