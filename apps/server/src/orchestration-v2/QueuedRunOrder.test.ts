import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  mergeQueuedMessages,
  queuedMessagesStartingWith,
  queuedRunsInDeliveryOrder,
} from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });
});

describe("merging queued messages", () => {
  const image = (id: string) =>
    ({ type: "image", id, name: `${id}.png`, mimeType: "image/png", sizeBytes: 1 }) as const;
  const mention = (contextId: string) =>
    ({ contextId, kind: "mention", label: contextId, path: `src/${contextId}.ts` }) as never;

  it("joins texts in order with a blank line and keeps every attachment", () => {
    const merged = mergeQueuedMessages([
      { text: "First\n", attachments: [image("a")], createdAt: at("10:00:00") },
      { text: "   ", attachments: [image("b")], createdAt: at("10:01:00") },
      { text: "Second", attachments: [image("c"), image("a")], createdAt: at("10:02:00") },
    ]);
    expect(merged.text).toBe("First\n\nSecond");
    expect(merged.attachments.map((attachment) => attachment.id)).toEqual(["a", "b", "c"]);
    expect(merged).not.toHaveProperty("context");
    expect(merged.mergedParts).toEqual([
      { sentAt: "2026-01-01T10:00:00.000Z", textLength: 5, attachmentIds: ["a"] },
      { sentAt: "2026-01-01T10:01:00.000Z", textLength: 0, attachmentIds: ["b"] },
      { sentAt: "2026-01-01T10:02:00.000Z", textLength: 6, attachmentIds: ["c", "a"] },
    ]);
    const later = { text: "Third", attachments: [], createdAt: at("10:03:00") };
    expect(mergeQueuedMessages([{ ...later, ...merged }, later]).mergedParts).toHaveLength(4);
  });

  it("carries each message's context records once", () => {
    const merged = mergeQueuedMessages([
      {
        text: "One",
        attachments: [],
        createdAt: at("10:00:00"),
        context: { version: 1, records: [mention("x")] },
      },
      { text: "Two", attachments: [], createdAt: at("10:00:00") },
      {
        text: "Three",
        attachments: [],
        createdAt: at("10:00:00"),
        context: { version: 1, records: [mention("y"), mention("x")] },
      },
    ]);
    expect(merged.context?.records.map((record) => record.contextId)).toEqual(["x", "y"]);
  });
});

describe("messages that start together", () => {
  const model = (name: string) => ({ instanceId: "codex", model: name });
  const queue = (
    entries: ReadonlyArray<{
      readonly text: string;
      readonly run?: Record<string, unknown>;
      readonly message?: Record<string, unknown>;
    }>,
  ) => {
    const projection = {
      runs: entries.map((entry, index) => ({
        id: `run:${index}`,
        ordinal: index + 1,
        queuePosition: index + 1,
        requestedAt: at(`10:00:0${index}`),
        status: "queued",
        userMessageId: `message:${index}`,
        modelSelection: model("one"),
        ...entry.run,
      })),
      messages: entries.map((entry, index) => ({
        id: `message:${index}`,
        text: entry.text,
        attachments: [],
        createdBy: "user",
        createdAt: at(`10:00:0${index}`),
        ...entry.message,
      })),
    } as never as Parameters<typeof queuedMessagesStartingWith>[0];
    return queuedMessagesStartingWith(projection, projection.runs[0]!, (run) => run.modelSelection)
      ?.message.text;
  };

  it("joins the user's messages under the first one", () => {
    expect(queue([{ text: "a" }, { text: "b" }, { text: "c" }])).toBe("a\n\nb\n\nc");
    expect(queue([{ text: "a" }])).toBeUndefined();
  });

  it.each([
    ["an agent message", { message: { createdBy: "agent" } }],
    ["a linked agent's message", { message: { linkedSender: {} } }],
    ["a guest message", { message: { context: { version: 1, guest: {}, records: [] } } }],
    ["a notification", { message: { notification } }],
    ["a held message", { run: { queueHeld: true } }],
  ])("passes over %s", (_, other) => {
    expect(queue([{ text: "a" }, { text: "other", ...other }, { text: "b" }])).toBe("a\n\nb");
  });

  it.each([
    ["a command", { text: "/compact" }],
    [
      "a skill with an image",
      { text: "/skill go", message: { attachments: [{ id: "image", type: "image" }] } },
    ],
    ["another model", { text: "x", run: { modelSelection: model("two") } }],
    ["a fresh session", { text: "x", run: { freshContext: true } }],
    ["a run with a result schema", { text: "x", run: { outputSchema: {} } }],
    ["a scheduled message", { text: "x", message: { scheduledTaskId: "task" } }],
    ["text over the turn limit", { text: "x".repeat(120_000) }],
  ])("stops at %s, keeping the user's order", (_, other) => {
    expect(queue([{ text: "a" }, { text: "b" }, other, { text: "c" }])).toBe("a\n\nb");
  });

  it("starts a command or an agent message alone", () => {
    expect(queue([{ text: "/compact" }, { text: "a" }])).toBeUndefined();
    expect(queue([{ text: "x", message: { createdBy: "agent" } }, { text: "a" }])).toBeUndefined();
  });
});
