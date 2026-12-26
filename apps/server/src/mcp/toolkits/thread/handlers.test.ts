import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [
          {
            id: MessageId.make("message-1"),
            text,
            createdBy: "user",
            createdAt: DateTime.makeUnsafe("2026-12-26T06:00:00.000Z"),
          },
        ],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("queueEntry says who sent the message and when", () => {
  const runId = RunId.make("run-1");
  const caller = ThreadId.make("thread-lead");
  const entry = (message: object, run: object = {}) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1"), ...run }],
        messages: [
          {
            id: MessageId.make("message-1"),
            text: "Hi",
            createdBy: "agent",
            createdAt: DateTime.makeUnsafe("2026-12-26T06:00:00.000Z"),
            ...message,
          },
        ],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
      caller,
    );

  expect(entry({ createdBy: "user" })).toEqual({
    queuedRunId: runId,
    from: "user",
    sentAt: "2026-12-26T06:00:00.000Z",
    text: "Hi",
    truncated: false,
  });
  expect(entry({ senderThreadId: caller })?.from).toBe("you");
  expect(entry({ senderThreadId: "thread-other" })?.from).toBe("thread-other");
  expect(entry({ linkedSender: { threadId: "thread-remote" } })?.from).toBe("thread-remote");
  expect(entry({ notification: {} })?.from).toBe("T3");
  expect(entry({}, { queueHeld: true })).toMatchObject({ from: "agent", held: true });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});
