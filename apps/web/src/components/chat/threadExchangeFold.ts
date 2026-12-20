import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { parseTrailingT3Blocks } from "@t3tools/shared/suggestedReplies";
import { createContext } from "react";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type MessageRow = Extract<MessagesTimelineRow, { kind: "message" }>;

/** Who sent one exchange of a group, enough to name the thread on the group's line. */
export interface ThreadExchangeSender {
  readonly senderThreadId?: MessageRow["message"]["senderThreadId"];
  readonly linkedSender?: MessageRow["message"]["linkedSender"];
}

/** Two or more back-to-back exchanges, which fold together into a single line. */
export interface ThreadExchangeGroup {
  readonly id: string;
  readonly expanded: boolean;
  readonly count: number;
  readonly senders: ReadonlyArray<ThreadExchangeSender>;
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
      /** Set on the first exchange of an opened group, which draws the group's close line above it. */
      readonly group?: ThreadExchangeGroup;
    }
  /** The first row of a folded group draws the whole group on one line. */
  | {
      readonly role: "group";
      readonly id: string;
      readonly expanded: false;
      readonly group: ThreadExchangeGroup;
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
  readonly sender: ThreadExchangeSender;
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
      sender: {
        ...(head.message.senderThreadId === undefined
          ? {}
          : { senderThreadId: head.message.senderThreadId }),
        ...(head.message.linkedSender === undefined
          ? {}
          : { linkedSender: head.message.linkedSender }),
      },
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

/**
 * Marks each agent-to-agent exchange that ended in a hidden reply, and folds back-to-back
 * exchanges into one group line. Rows keep their place, so jumps, anchoring and read-aloud
 * still find every message.
 */
export function foldThreadExchanges(
  rows: MessagesTimelineRow[],
  expandedIds: ReadonlySet<string>,
  forceOpen: boolean,
): MessagesTimelineRow[] {
  const spans = findExchanges(rows);
  if (spans.length === 0) return rows;
  const result: MessagesTimelineRow[] = rows.slice();
  const exchangeId = (span: ExchangeSpan) => `thread-exchange:${rows[span.start]!.id}`;
  const isOpen = (id: string) => forceOpen || expandedIds.has(id);
  for (const run of adjacentRuns(spans)) {
    const first = run[0]!;
    const groupId = `thread-exchange-group:${rows[first.start]!.id}`;
    const group: ThreadExchangeGroup | undefined =
      run.length < 2
        ? undefined
        : {
            id: groupId,
            expanded: isOpen(groupId),
            count: run.length,
            senders: run.map((span) => span.sender),
          };
    if (group !== undefined && !group.expanded) {
      result[first.start] = withFold(rows[first.start]!, {
        role: "group",
        id: groupId,
        expanded: false,
        group,
      });
      for (let index = first.start + 1; index <= run.at(-1)!.end; index += 1) {
        result[index] = withFold(rows[index]!, { role: "member", id: groupId, expanded: false });
      }
      continue;
    }
    run.forEach((span, spanIndex) => {
      const id = exchangeId(span);
      const expanded = isOpen(id);
      const previous = run[spanIndex - 1];
      const next = run[spanIndex + 1];
      result[span.start] = withFold(rows[span.start]!, {
        role: "head",
        id,
        expanded,
        incoming: span.incoming,
        reply: span.reply,
        joinsPrevious:
          !expanded &&
          !forceOpen &&
          ((previous !== undefined && !expandedIds.has(exchangeId(previous))) ||
            (spanIndex === 0 && group !== undefined)),
        joinsNext:
          !expanded && !forceOpen && next !== undefined && !expandedIds.has(exchangeId(next)),
        ...(spanIndex === 0 && group !== undefined ? { group } : {}),
      });
      for (let index = span.start + 1; index <= span.end; index += 1) {
        result[index] = withFold(rows[index]!, { role: "member", id, expanded });
      }
    });
  }
  return result;
}
