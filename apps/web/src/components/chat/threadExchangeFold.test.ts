import { describe, expect, it } from "vite-plus/test";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { foldThreadExchanges } from "./threadExchangeFold";

const at = "2026-12-20T00:00:00.000Z";

function messageRow(
  id: string,
  role: "user" | "assistant",
  text: string,
  extra: Record<string, unknown> = {},
): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt: at,
    message: {
      id: id as never,
      role,
      text,
      createdAt: at,
      updatedAt: at,
      streaming: false,
      ...extra,
    },
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
  } as unknown as MessagesTimelineRow;
}

const fromAgent = (id: string, text: string) =>
  messageRow(id, "user", text, { createdBy: "agent", creationSource: "client" });
const fold = (id: string, expanded = false): MessagesTimelineRow =>
  ({
    kind: "turn-fold",
    id,
    createdAt: at,
    runId: id as never,
    label: "Worked for 12s",
    expanded,
  }) as MessagesTimelineRow;
const hiddenReply = (id: string, text: string) =>
  messageRow(id, "assistant", `${text}\n\n\`\`\`t3-hidden\n\`\`\``);

describe("foldThreadExchanges", () => {
  it("folds an agent message, its run and its hidden reply into one exchange", () => {
    const rows = [
      fromAgent("in-1", "**QA note** for the backlog\nmore"),
      fold("run-1"),
      hiddenReply("out-1", "Noted for the backlog."),
    ];
    const folded = foldThreadExchanges(rows, new Set(), false);
    expect(folded.map((row) => row.threadExchange?.role)).toEqual(["head", "member", "member"]);
    expect(folded[0]?.threadExchange).toMatchObject({
      expanded: false,
      incoming: "QA note for the backlog",
      reply: "Noted for the backlog.",
      joinsPrevious: false,
      joinsNext: false,
    });
  });

  it("joins back-to-back folded exchanges into one box", () => {
    const rows = [
      fromAgent("in-1", "first"),
      fold("run-1"),
      hiddenReply("out-1", "ok"),
      fromAgent("in-2", "second"),
      hiddenReply("out-2", "ok"),
    ];
    const folded = foldThreadExchanges(rows, new Set(), false);
    expect(folded[0]?.threadExchange).toMatchObject({ joinsPrevious: false, joinsNext: true });
    expect(folded[3]?.threadExchange).toMatchObject({ joinsPrevious: true, joinsNext: false });
  });

  it("opens an exchange the user opened, and every exchange while find is open", () => {
    const rows = [fromAgent("in-1", "first"), fold("run-1"), hiddenReply("out-1", "ok")];
    const id = "thread-exchange:in-1";
    expect(foldThreadExchanges(rows, new Set([id]), false)[2]?.threadExchange?.expanded).toBe(true);
    expect(foldThreadExchanges(rows, new Set(), true)[0]?.threadExchange?.expanded).toBe(true);
  });

  it("leaves visible replies, the user's own messages and opened runs alone", () => {
    const rows = [
      fromAgent("in-1", "first"),
      messageRow("out-1", "assistant", "A result the user should read."),
      messageRow("mine", "user", "my own message"),
      hiddenReply("out-2", "ok"),
      fromAgent("in-3", "third"),
      fold("run-3", true),
      hiddenReply("out-3", "ok"),
    ];
    expect(foldThreadExchanges(rows, new Set(), false)).toBe(rows);
  });

  it("keeps row identity across passes so memoized rows do not re-render", () => {
    const rows = [fromAgent("in-1", "first"), hiddenReply("out-1", "ok")];
    const first = foldThreadExchanges(rows, new Set(), false);
    const second = foldThreadExchanges(rows, new Set(), false);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
  });
});
