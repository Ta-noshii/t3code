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
  messageRow(id, "user", text, {
    createdBy: "agent",
    creationSource: "client",
  });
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

const notice = (id: string, outcome = "completed"): MessagesTimelineRow =>
  ({
    kind: "work",
    id,
    createdAt: at,
    groupedEntries: [{ id, projectedItem: { item: { type: "notification", outcome } } }],
    isExpandedToolGroup: false,
  }) as unknown as MessagesTimelineRow;
const agents = (id: string, ...statuses: string[]): MessagesTimelineRow => {
  const items = statuses.map((status, index) => ({
    item: { id: `${id}-${index}`, type: "subagent", status, childThreadId: `${id}-${index}` },
  }));
  return {
    kind: "event",
    id,
    createdAt: at,
    projectedItem: items[0],
    ...(items.length > 1 ? { subagents: items } : {}),
  } as unknown as MessagesTimelineRow;
};
const groupCounts = (rows: MessagesTimelineRow[]) =>
  foldThreadExchanges(rows, new Set(), false).map((row) => row.quietGroup?.count ?? null);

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

  it("folds notices, exchanges and hidden replies into one group", () => {
    const rows = [
      messageRow("mine", "user", "my own message"),
      notice("done-1"),
      fold("run-1"),
      hiddenReply("out-1", "ok"),
      notice("done-2"),
      notice("done-3"),
      hiddenReply("out-2", "ok"),
      hiddenReply("out-3", "ok"),
      fromAgent("in-1", "first"),
      hiddenReply("out-4", "ok"),
      messageRow("answer", "assistant", "A result the user should read."),
    ];
    const folded = foldThreadExchanges(rows, new Set(), false);
    expect(folded[1]?.quietGroup).toEqual({
      id: "quiet-group:done-1",
      expanded: false,
      count: 8,
      first: true,
    });
    expect(folded.slice(2, 10).every((row) => row.quietGroup?.first === false)).toBe(true);
    expect(folded[0]?.quietGroup).toBeUndefined();
    expect(folded[10]?.quietGroup).toBeUndefined();
    const opened = foldThreadExchanges(rows, new Set(["quiet-group:done-1"]), false);
    expect(opened[1]?.quietGroup?.expanded).toBe(true);
  });

  it("keeps what was answered in the open, failed or still waits out of the group", () => {
    expect(
      groupCounts([
        notice("done-1"),
        hiddenReply("out-1", "ok"),
        notice("answered"),
        messageRow("answer", "assistant", "A result the user should read."),
        notice("broken", "failed"),
        hiddenReply("out-2", "ok"),
        notice("running"),
      ]),
    ).toEqual([2, 2, null, null, null, 1, null]);
    expect(
      groupCounts([
        messageRow("asks", "assistant", "Ok?\n\n```t3-needs-reply\nPick\n```\n```t3-hidden\n```"),
      ]),
    ).toEqual([null]);
  });

  it("folds subagents too, and keeps failed ones in view without splitting", () => {
    const rows = [
      notice("done-1"),
      fold("run-1"),
      agents("running", "running"),
      hiddenReply("out-1", "ok"),
      agents("finished", "completed", "completed", "cancelled"),
      notice("broken", "failed"),
      agents("broken-agent", "completed", "failed"),
      notice("done-2"),
      hiddenReply("out-2", "ok"),
      agents("last", "completed"),
      notice("still-answered"),
      fold("run-3"),
      agents("later", "completed"),
    ];
    expect(groupCounts(rows)).toEqual([
      10,
      10,
      10,
      10,
      10,
      null,
      null,
      10,
      10,
      10,
      null,
      null,
      null,
    ]);
    const shown = (row: MessagesTimelineRow | undefined) =>
      row?.kind === "event" ? row.subagents?.map(({ item }) => item.status) : undefined;
    expect(shown(foldThreadExchanges(rows, new Set(), false)[6])).toEqual(["failed"]);
    expect(shown(foldThreadExchanges(rows, new Set(), true)[6])).toEqual(["completed", "failed"]);
    const asking = foldThreadExchanges(
      rows,
      new Set(),
      false,
      new Map([["last-0" as never, "approval"]]),
    );
    expect(asking[9]?.quietGroup).toBeUndefined();
    expect(asking[8]?.quietGroup?.count).toBe(9);
  });

  it("leaves subagents in view when the chat around them is for the user", () => {
    const rows = [
      messageRow("mine", "user", "my own message"),
      agents("finished", "completed"),
      messageRow("answer", "assistant", "A result the user should read."),
    ];
    expect(foldThreadExchanges(rows, new Set(), false)).toBe(rows);
  });

  it("joins the lines of back-to-back exchanges inside a group", () => {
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

  it("leaves visible replies, the user's own messages alone", () => {
    const rows = [
      fromAgent("in-1", "first"),
      messageRow("out-1", "assistant", "A result the user should read."),
      messageRow("mine", "user", "my own message"),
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
