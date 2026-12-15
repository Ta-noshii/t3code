import type { MessageId, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";

/** A sent message open in the composer. Sending it rewinds the thread to before it first. */
export interface SentMessageEdit {
  readonly messageId: MessageId;
  readonly turnCount: number;
  /** Also undo the agent's file changes when the thread is rewound. */
  readonly restoreFiles: boolean;
  /** An earlier send already rewound the thread, then failed; the next one only sends. */
  readonly reverted: boolean;
  readonly submitting: boolean;
}

// Keyed by the route thread, so an edit survives navigating away and back.
export const sentMessageEditsAtom = Atom.make<Readonly<Record<string, SentMessageEdit>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-sent-message-edits"),
);

export function readSentMessageEdit(threadKey: string): SentMessageEdit | null {
  return appAtomRegistry.get(sentMessageEditsAtom)[threadKey] ?? null;
}

export function writeSentMessageEdit(threadKey: string, edit: SentMessageEdit | null): void {
  const { [threadKey]: _previous, ...rest } = appAtomRegistry.get(sentMessageEditsAtom);
  appAtomRegistry.set(sentMessageEditsAtom, edit === null ? rest : { ...rest, [threadKey]: edit });
}

/** Changes the edit only while it is still the edit of `messageId`. */
export function updateSentMessageEdit(
  threadKey: string,
  messageId: MessageId,
  patch: Partial<Omit<SentMessageEdit, "messageId" | "turnCount">>,
): void {
  const current = readSentMessageEdit(threadKey);
  if (current === null || current.messageId !== messageId) return;
  writeSentMessageEdit(threadKey, { ...current, ...patch });
}

export function startSentMessageEdit(
  threadKey: string,
  target: { readonly messageId: MessageId; readonly turnCount: number },
): SentMessageEdit {
  const edit = { ...target, restoreFiles: false, reverted: false, submitting: false };
  writeSentMessageEdit(threadKey, edit);
  return edit;
}

/**
 * Whether rewinding to `turnCount` can also restore files: the server restores only inside an
 * isolated worktree, and only from a snapshot that finished.
 */
export function hasReadyFileSnapshot(
  projection: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes"> | null,
  worktreePath: string | null,
  turnCount: number,
): boolean {
  const checkpoint = findRevertCheckpoint(projection, turnCount);
  return (
    worktreePath !== null && checkpoint?.status === "ready" && checkpoint.conversationOnly !== true
  );
}

/** What sending an edited message has to do first. */
export function planEditedSend(
  edit: Pick<SentMessageEdit, "reverted">,
  turnBusy: boolean,
): { readonly interrupt: boolean; readonly revert: boolean } {
  return { interrupt: turnBusy && !edit.reverted, revert: !edit.reverted };
}

/**
 * Resolves true once `check` passes, false after `timeoutMs`. `check` reads the latest render,
 * which has no event to wait on.
 */
export function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (check()) resolve(true);
      else if (Date.now() >= deadline) resolve(false);
      else setTimeout(tick, 50);
    };
    tick();
  });
}
