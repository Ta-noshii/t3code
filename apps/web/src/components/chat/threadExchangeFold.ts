import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { OrchestrationV2ProjectedTurnItem, ThreadId } from "@t3tools/contracts";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { parseTrailingT3Blocks } from "@t3tools/shared/suggestedReplies";
import { createContext } from "react";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/**
 * A stretch of the chat between agents: notices, subagents, messages from other threads and hidden
 * replies. Its first row draws one divider for all of them; folded, the rows draw nothing else.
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

/** The row with only these of its subagents. */
function keepOnly(
  row: MessagesTimelineRow,
  staying: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): MessagesTimelineRow {
  if (row.kind !== "event") return row;
  const key = `keep:${staying.map(({ item }) => item.id).join()}`;
  const cached = annotated.get(row);
  if (cached?.key === key) return cached.row;
  const next = { ...row, subagents: staying, agentDisclosure: undefined };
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

interface QuietWeight {
  /** How many updates the group takes from this row. */
  readonly count: number;
  /** Set when the row stays in view, which never splits the group. */
  readonly stays?: true;
  /** The subagents that stay, when the row's others fold. */
  readonly staying?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
}

/**
 * What a row is to the group around it. A notice or subagent that failed or waits on the user
 * stays in view. Running subagents are listed above the composer, so their cards fold like
 * finished ones. Null for anything else, which ends the group.
 */
function quietWeight(
  row: MessagesTimelineRow,
  needsUser: ReadonlyMap<ThreadId, unknown> | undefined,
): QuietWeight | null {
  if (isAgentMessageRow(row) || hiddenReplyText(row) !== null) return { count: 1 };
  if (row.kind === "work") {
    let failed = false;
    for (const entry of row.groupedEntries) {
      const item = entry.projectedItem?.item;
      if (item?.type !== "notification") return null;
      failed ||= item.outcome === "failed";
    }
    if (failed) return { count: 0, stays: true };
    return row.groupedEntries.length > 0 ? { count: row.groupedEntries.length } : null;
  }
  if (row.kind !== "event" || row.projectedItem.item.type !== "subagent") return null;
  const agents = row.subagents ?? [row.projectedItem];
  const staying = agents.filter(
    ({ item }) =>
      item.status === "failed" ||
      (item.type === "subagent" &&
        item.childThreadId !== null &&
        needsUser?.has(item.childThreadId) === true),
  );
  // The ones behind "Show more" are never among those that stay.
  const { agentDisclosure } = row;
  const count =
    agents.length -
    staying.length +
    (agentDisclosure?.expanded === false ? agentDisclosure.count : 0);
  if (staying.length === 0) return { count };
  return { count, stays: true, ...(count > 0 ? { staying } : {}) };
}

interface QuietSpan {
  readonly start: number;
  readonly end: number;
  readonly count: number;
}

/**
 * Finds the stretches that hold nothing for the user. Each ends at a hidden reply or the subagent
 * cards right below it, so a message or notice that is still being worked on, or that got a
 * visible answer, stays in view.
 */
function findQuietSpans(
  rows: ReadonlyArray<MessagesTimelineRow>,
  weights: ReadonlyArray<QuietWeight | null>,
): QuietSpan[] {
  const spans: QuietSpan[] = [];
  let start = -1;
  let seen = 0;
  let open: QuietSpan | null = null;
  // Whether everything since the last hidden reply belongs to it.
  let trailing = false;
  for (const [index, row] of rows.entries()) {
    const weight = weights[index]!;
    if (weight?.stays) {
      if (start >= 0) seen += weight.count;
      continue;
    }
    if (weight !== null) {
      if (start < 0) start = index;
      seen += weight.count;
      const isReply = hiddenReplyText(row) !== null;
      trailing = isReply || (trailing && row.kind === "event");
      if (trailing) open = { start, end: index, count: seen };
      continue;
    }
    // A collapsed run or a reply's footer belongs to the rows around it.
    if (start >= 0 && row.kind === "turn-fold" && !row.expanded) {
      trailing = false;
      continue;
    }
    if (start >= 0 && row.kind === "assistant-meta") {
      if (open?.end === index - 1) open = { ...open, end: index };
      continue;
    }
    if (open !== null) spans.push(open);
    start = -1;
    seen = 0;
    open = null;
    trailing = false;
  }
  if (open !== null) spans.push(open);
  return spans;
}

/**
 * Marks each agent-to-agent exchange that ended in a hidden reply, and folds every stretch of
 * them, with the notices, subagents and hidden replies around them, behind one divider.
 * Rows keep their place, so jumps, anchoring and read-aloud still find every message.
 */
export function foldThreadExchanges(
  rows: MessagesTimelineRow[],
  expandedIds: ReadonlySet<string>,
  forceOpen: boolean,
  needsUser?: ReadonlyMap<ThreadId, unknown>,
): MessagesTimelineRow[] {
  const weights = rows.map((row) => quietWeight(row, needsUser));
  const quietSpans = findQuietSpans(rows, weights);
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
      const weight = weights[index];
      if (weight?.stays) {
        if (weight.staying && !expanded) result[index] = keepOnly(rows[index]!, weight.staying);
        continue;
      }
      result[index] = annotate(result[index]!, {
        quietGroup: { id, expanded, count, first: index === start },
      });
    }
  }
  return result;
}
