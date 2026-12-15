import { MessageId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  hasReadyFileSnapshot,
  planEditedSend,
  readSentMessageEdit,
  startSentMessageEdit,
  updateSentMessageEdit,
  waitUntil,
  writeSentMessageEdit,
} from "./sentMessageEdit";

const threadKey = "env:thread";
const messageId = MessageId.make("user-2");

afterEach(() => writeSentMessageEdit(threadKey, null));

describe("sent message edit state", () => {
  it("starts with file restore off and changes only the edit it was opened for", () => {
    expect(startSentMessageEdit(threadKey, { messageId, turnCount: 1 })).toEqual({
      messageId,
      turnCount: 1,
      restoreFiles: false,
      reverted: false,
      submitting: false,
    });
    updateSentMessageEdit(threadKey, MessageId.make("other"), { restoreFiles: true });
    expect(readSentMessageEdit(threadKey)?.restoreFiles).toBe(false);
    updateSentMessageEdit(threadKey, messageId, { restoreFiles: true, submitting: true });
    expect(readSentMessageEdit(threadKey)).toMatchObject({ restoreFiles: true, submitting: true });
    writeSentMessageEdit(threadKey, null);
    expect(readSentMessageEdit(threadKey)).toBeNull();
  });

  it("keeps edits of other threads apart", () => {
    startSentMessageEdit(threadKey, { messageId, turnCount: 1 });
    startSentMessageEdit("env:other", { messageId, turnCount: 4 });
    writeSentMessageEdit("env:other", null);
    expect(readSentMessageEdit(threadKey)?.turnCount).toBe(1);
  });
});

describe("planEditedSend", () => {
  it("stops a running turn and rewinds before the first send", () => {
    expect(planEditedSend({ reverted: false }, true)).toEqual({ interrupt: true, revert: true });
    expect(planEditedSend({ reverted: false }, false)).toEqual({ interrupt: false, revert: true });
  });

  it("only sends again after an earlier send already rewound the thread", () => {
    expect(planEditedSend({ reverted: true }, false)).toEqual({ interrupt: false, revert: false });
  });
});

describe("hasReadyFileSnapshot", () => {
  const projection = (status: "ready" | "missing", conversationOnly?: true) => ({
    checkpointScopes: [],
    checkpoints: [
      {
        id: "checkpoint-1",
        scopeId: "scope",
        status,
        appRunOrdinal: 1,
        ordinalWithinScope: 1,
        conversationOnly,
      },
    ] as never,
  });

  it("needs a finished snapshot inside a worktree", () => {
    expect(hasReadyFileSnapshot(projection("ready"), "/worktree", 1)).toBe(true);
    expect(hasReadyFileSnapshot(projection("missing"), "/worktree", 1)).toBe(false);
    expect(hasReadyFileSnapshot(projection("ready"), null, 1)).toBe(false);
    expect(hasReadyFileSnapshot(projection("ready"), "/worktree", 2)).toBe(false);
    expect(hasReadyFileSnapshot(null, "/worktree", 1)).toBe(false);
    expect(hasReadyFileSnapshot(projection("ready", true), "/worktree", 1)).toBe(false);
  });
});

describe("waitUntil", () => {
  it("resolves true once the check passes and false at the deadline", async () => {
    let ready = false;
    const waiting = waitUntil(() => ready, 5_000);
    ready = true;
    await expect(waiting).resolves.toBe(true);
    await expect(waitUntil(() => false, 0)).resolves.toBe(false);
  });
});
