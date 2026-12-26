import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { parseTrailingT3Blocks } from "@t3tools/shared/suggestedReplies";
import { createContext } from "react";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/**
 * A stretch of the chat between agents: notices, messages from other threads and hidden replies.
 * Its first row draws one divider for all of them; folded, the rows draw nothing else.
 */
export interface QuietGroup {
  readonly id: string;
  readonly expanded: boolean;
  /** Messages, notices and replies in the group, without the rows that only frame them. */
  readonly count: number;
  readonly first: boolean;
}

/**
 * An agent's message from another thread, the run it started and that run's hidden reply.
 * Folded, the head row draws the whole exchange on one line and the other rows draw nothing.
 */
export type ThreadExchangeFold =
  | {
      readonly role: "head";
      readonly id: string;
      readonly expanded: boolean;
      readonly incoming: string;
      readonly reply: string;
      /** The exchange directly above is folded too, so the two lines share one box. */
      readonly joinsPrevious: boolean;
      readonly joinsNext: boolean;
    }
  | { readonly role: "member"; readonly id: string; readonly expanded: boolean };

/** Set inside an opened exchange, so its message and reply open with it. */
export const ThreadExchangeOpenContext = createContext(false);

export function firstLineSummary(text: string): string {
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim().length > 0) ?? "";
  return composerFileLinksToPlainText(line.replace(/[`*_#>[\]]/g, "").trim()).trim();
}

function isAgentMessageRow(row: MessagesTimelineRow | undefined) {
  return (
    row?.kind === "message" &&
    row.message.role === "user" &&
    resolveUserMessagePresentation(row.message).attribution === "agent"
  );
}

function hiddenReplyText(row: MessagesTimelineRow | undefined): string | null {
  if (row?.kind !== "message" || row.message.role !== "assistant" || row.message.streaming) {
    return null;
  }
  const parsed = parseTrailingT3Blocks(row.message.text);
  // A reply that waits on the user is never tucked away, whatever else it is marked as.
  return parsed.hidden && parsed.needsReply === null ? parsed.text : null;
}

interface ExchangeSpan {
  readonly start: number;
  readonly end: number;
  readonly incoming: string;
  readonly reply: string;
}

function findExchanges(rows: ReadonlyArray<MessagesTimelineRow>): ExchangeSpan[] {
  const spans: ExchangeSpan[] = [];
  let index = 0;
  while (index < rows.length) {
    const head = rows[index];
    if (!isAgentMessageRow(head) || head?.kind !== "message") {
      index += 1;
      continue;
    }
    // Only a collapsed run sits between the message and its reply; anything else stays visible.
    let cursor = index + 1;
    while (
      (rows[cursor]?.kind === "turn-fold" &&
        !(rows[cursor] as Extract<MessagesTimelineRow, { kind: "turn-fold" }>).expanded) ||
      rows[cursor]?.kind === "assistant-meta"
    ) {
      cursor += 1;
    }
    const reply = hiddenReplyText(rows[cursor]);
    if (reply === null) {
      index += 1;
      continue;
    }
    const replyRow = rows[cursor] as Extract<MessagesTimelineRow, { kind: "message" }>;
    const after = rows[cursor + 1];
    const end =
      after?.kind === "assistant-meta" && after.message.id === replyRow.message.id
        ? cursor + 1
        : cursor;
    spans.push({
      start: index,
      end,
      incoming: firstLineSummary(resolveUserMessagePresentation(head.message).text),
      reply: firstLineSummary(reply),
    });
    index = end + 1;
  }
  return spans;
}

const annotated = new WeakMap<MessagesTimelineRow, { key: string; row: MessagesTimelineRow }>();

function annotate(
  row: MessagesTimelineRow,
  fold: Pick<MessagesTimelineRow, "threadExchange" | "quietGroup">,
): MessagesTimelineRow {
  const key = JSON.stringify(fold);
  const cached = annotated.get(row);
  if (cached?.key === key) return cached.row;
  const next = { ...row, ...fold };
  annotated.set(row, { key, row: next });
  return next;
}

/** Splits exchanges into runs where each one starts right after the last one ends. */
function adjacentRuns(spans: ReadonlyArray<ExchangeSpan>): ExchangeSpan[][] {
  const runs: ExchangeSpan[][] = [];
  for (const span of spans) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run !== undefined && last !== undefined && last.end === span.start - 1) {
      run.push(span);
    } else {
      runs.push([span]);
    }
  }
  return runs;
}

/** Counts a row's notices; a failed one stays in view, so it counts as none. */
function quietNoticeCount(row: MessagesTimelineRow): number {
  if (row.kind !== "work") return 0;
  return row.groupedEntries.every((entry) => {
    const item = entry.projectedItem?.item;
    return item?.type === "notification" && item.outcome !== "failed";
  })
    ? row.groupedEntries.length
    : 0;
}

interface QuietSpan {
  readonly start: number;
  readonly end: number;
  readonly count: number;
}

/**
 * Finds the stretches that hold nothing for the user. Each ends at a hidden reply, so a message
 * or notice that is still being worked on, or that got a visible answer, stays in view.
 */
function findQuietSpans(rows: ReadonlyArray<MessagesTimelineRow>): QuietSpan[] {
  const spans: QuietSpan[] = [];
  let start = -1;
  let seen = 0;
  let open: QuietSpan | null = null;
  for (const [index, row] of rows.entries()) {
    const isReply = hiddenReplyText(row) !== null;
    const count = isReply || isAgentMessageRow(row) ? 1 : quietNoticeCount(row);
    if (count > 0) {
      if (start < 0) start = index;
      seen += count;
      if (isReply) open = { start, end: index, count: seen };
      continue;
    }
    // A collapsed run or a reply's footer belongs to the rows around it.
    if (start >= 0 && row.kind === "turn-fold" && !row.expanded) continue;
    if (start >= 0 && row.kind === "assistant-meta") {
      if (open?.end === index - 1) open = { ...open, end: index };
      continue;
    }
    if (open !== null) spans.push(open);
    start = -1;
    seen = 0;
    open = null;
  }
  if (open !== null) spans.push(open);
  return spans;
}

/**
 * Marks each agent-to-agent exchange that ended in a hidden reply, and folds every stretch of
 * them, with the notices and hidden replies around them, behind one divider. Rows keep their
 * place, so jumps, anchoring and read-aloud still find every message.
 */
export function foldThreadExchanges(
  rows: MessagesTimelineRow[],
  expandedIds: ReadonlySet<string>,
  forceOpen: boolean,
): MessagesTimelineRow[] {
  const quietSpans = findQuietSpans(rows);
  if (quietSpans.length === 0) return rows;
  const result: MessagesTimelineRow[] = rows.slice();
  const exchangeId = (span: ExchangeSpan) => `thread-exchange:${rows[span.start]!.id}`;
  const isOpen = (id: string) => forceOpen || expandedIds.has(id);
  for (const run of adjacentRuns(findExchanges(rows))) {
    run.forEach((span, spanIndex) => {
      const id = exchangeId(span);
      const expanded = isOpen(id);
      const previous = run[spanIndex - 1];
      const next = run[spanIndex + 1];
      result[span.start] = annotate(rows[span.start]!, {
        threadExchange: {
          role: "head",
          id,
          expanded,
          incoming: span.incoming,
          reply: span.reply,
          joinsPrevious: !expanded && previous !== undefined && !isOpen(exchangeId(previous)),
          joinsNext: !expanded && next !== undefined && !isOpen(exchangeId(next)),
        },
      });
      for (let index = span.start + 1; index <= span.end; index += 1) {
        result[index] = annotate(rows[index]!, {
          threadExchange: { role: "member", id, expanded },
        });
      }
    });
  }
  for (const { start, end, count } of quietSpans) {
    const id = `quiet-group:${rows[start]!.id}`;
    const expanded = isOpen(id);
    for (let index = start; index <= end; index += 1) {
      result[index] = annotate(result[index]!, {
        quietGroup: { id, expanded, count, first: index === start },
      });
    }
  }
  return result;
}
