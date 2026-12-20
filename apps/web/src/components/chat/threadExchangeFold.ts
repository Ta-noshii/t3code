import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { parseTrailingT3Blocks } from "@t3tools/shared/suggestedReplies";
import { createContext } from "react";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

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
  return parsed.hidden ? parsed.text : null;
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

function withFold(row: MessagesTimelineRow, fold: ThreadExchangeFold): MessagesTimelineRow {
  const key = JSON.stringify(fold);
  const cached = annotated.get(row);
  if (cached?.key === key) return cached.row;
  const next = { ...row, threadExchange: fold };
  annotated.set(row, { key, row: next });
  return next;
}

/**
 * Marks each agent-to-agent exchange that ended in a hidden reply. Rows keep their place,
 * so jumps, anchoring and read-aloud still find every message.
 */
export function foldThreadExchanges(
  rows: MessagesTimelineRow[],
  expandedIds: ReadonlySet<string>,
  forceOpen: boolean,
): MessagesTimelineRow[] {
  const spans = findExchanges(rows);
  if (spans.length === 0) return rows;
  const result: MessagesTimelineRow[] = rows.slice();
  spans.forEach((span, spanIndex) => {
    const head = rows[span.start]!;
    const id = `thread-exchange:${head.id}`;
    const expanded = forceOpen || expandedIds.has(id);
    const isFoldedNeighbour = (other: ExchangeSpan | undefined, adjacent: boolean) =>
      other !== undefined &&
      adjacent &&
      !forceOpen &&
      !expandedIds.has(`thread-exchange:${rows[other.start]!.id}`);
    const previous = spans[spanIndex - 1];
    const next = spans[spanIndex + 1];
    result[span.start] = withFold(head, {
      role: "head",
      id,
      expanded,
      incoming: span.incoming,
      reply: span.reply,
      joinsPrevious: !expanded && isFoldedNeighbour(previous, previous?.end === span.start - 1),
      joinsNext: !expanded && isFoldedNeighbour(next, next?.start === span.end + 1),
    });
    for (let index = span.start + 1; index <= span.end; index += 1) {
      result[index] = withFold(rows[index]!, { role: "member", id, expanded });
    }
  });
  return result;
}
