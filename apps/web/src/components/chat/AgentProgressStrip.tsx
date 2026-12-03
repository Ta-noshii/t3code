import type {
  OrchestrationV2AgentProgressItemStatus,
  OrchestrationV2AgentProgressSummary,
} from "@t3tools/contracts";
import {
  type AgentProgressItem,
  agentProgressFinished,
  agentProgressItemFraction,
  agentProgressItemText,
  agentProgressListOrder,
  agentProgressSegmentStatus,
  isAgentProgressComplete,
} from "@t3tools/shared/agentProgress";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  CircleMinusIcon,
  CircleXIcon,
  ListChecksIcon,
} from "lucide-react";
import { memo, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { ComposerBanner } from "./ComposerBanner";

// Past this many items one segment per item is thinner than a few pixels.
const MAX_ITEM_SEGMENTS = 60;

const segmentColor: Record<OrchestrationV2AgentProgressItemStatus, string> = {
  done: "bg-success",
  failed: "bg-destructive",
  // Fixed blue: app themes map primary to their action color, which can be
  // the same red as failed.
  running: "bg-info",
  skipped: "bg-muted-foreground/45",
  pending: "bg-muted-foreground/15",
};

const statusLabel: Record<OrchestrationV2AgentProgressItemStatus, string> = {
  done: "Done",
  failed: "Failed",
  running: "Running",
  skipped: "Skipped",
  pending: "Pending",
};

const statusIcon: Record<OrchestrationV2AgentProgressItemStatus, typeof CircleIcon> = {
  done: CircleCheckIcon,
  failed: CircleXIcon,
  running: CircleDotIcon,
  skipped: CircleMinusIcon,
  pending: CircleIcon,
};

const statusIconColor: Record<OrchestrationV2AgentProgressItemStatus, string> = {
  done: "text-success",
  failed: "text-destructive",
  running: "text-info",
  skipped: "text-muted-foreground/60",
  pending: "text-muted-foreground/40",
};

/**
 * How full each running segment is: its own counts when the items are loaded,
 * else the summary's partial share spread evenly. null draws a solid segment.
 */
function runningFill(
  summary: OrchestrationV2AgentProgressSummary,
  items: ReadonlyArray<AgentProgressItem> | null,
  index: number,
): number | null {
  if (items !== null && items.length === summary.total) {
    return agentProgressItemFraction(items[index]!);
  }
  return summary.partial === undefined || summary.running === 0
    ? null
    : summary.partial / summary.running;
}

export function ProgressBar({
  summary,
  items,
}: {
  readonly summary: OrchestrationV2AgentProgressSummary;
  readonly items: ReadonlyArray<AgentProgressItem> | null;
}) {
  if (summary.total === 0) {
    return <span className="block h-1 rounded-full bg-muted-foreground/15" />;
  }
  if (summary.total <= MAX_ITEM_SEGMENTS) {
    return (
      <span className="flex h-1 gap-px">
        {Array.from(summary.segments, (segment, index) => {
          const status = agentProgressSegmentStatus(segment);
          const fill = status === "running" ? runningFill(summary, items, index) : null;
          return fill === null ? (
            <span
              // The tracker keeps item order, so a position is a stable key.
              key={index}
              className={cn(
                "min-w-0 flex-1 rounded-full transition-colors duration-200",
                segmentColor[status],
              )}
            />
          ) : (
            <span key={index} className="min-w-0 flex-1 overflow-hidden rounded-full bg-info/25">
              <span
                className="block h-full bg-info transition-[width] duration-300 ease-out"
                style={{ width: `${fill * 100}%` }}
              />
            </span>
          );
        })}
      </span>
    );
  }
  const pending = summary.total - agentProgressFinished(summary) - summary.running;
  const runningDone = summary.partial ?? summary.running;
  const parts = [
    ["done", summary.done, segmentColor.done],
    ["failed", summary.failed, segmentColor.failed],
    ["skipped", summary.skipped, segmentColor.skipped],
    ["running", runningDone, segmentColor.running],
    ["running-rest", summary.running - runningDone, "bg-info/25"],
    ["pending", pending, segmentColor.pending],
  ] as const;
  return (
    <span className="flex h-1 overflow-hidden rounded-full">
      {parts.map(([key, count, color]) => (
        <span
          key={key}
          className={cn("h-full transition-[width] duration-300 ease-out", color)}
          style={{ width: `${(count / summary.total) * 100}%` }}
        />
      ))}
    </span>
  );
}

/**
 * The agent-controlled progress tracker, shown in the composer banner stack.
 * The header and bar come from the shell summary; the item list needs the
 * thread detail, so it is only offered once `items` is loaded.
 */
export const AgentProgressStrip = memo(function AgentProgressStrip({
  summary,
  items,
  dismissDisabled,
  onDismiss,
}: {
  readonly summary: OrchestrationV2AgentProgressSummary;
  readonly items: ReadonlyArray<AgentProgressItem> | null;
  readonly dismissDisabled: boolean;
  readonly onDismiss: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const complete = isAgentProgressComplete(summary);
  const finished = agentProgressFinished(summary);
  const canExpand = items !== null && items.length > 0;
  const showList = expanded && canExpand;
  const countLabel = complete
    ? `${summary.total}/${summary.total} done`
    : `${finished}/${summary.total}`;

  return (
    <div data-chat-composer-collapsed-controls="true">
      <div className="flex min-w-0 items-start gap-1">
        <ComposerBanner.Row
          render={<button type="button" disabled={!canExpand} />}
          className="min-w-0 flex-1 gap-y-1 pb-1 disabled:cursor-default"
          aria-expanded={canExpand ? showList : undefined}
          aria-controls={canExpand ? listId : undefined}
          aria-label={`${summary.title}: ${finished} of ${summary.total} finished${summary.failed > 0 ? `, ${summary.failed} failed` : ""}${summary.running > 0 ? `, ${summary.running} running` : ""}`}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((value) => !value)}
        >
          <ComposerBanner.Icon className={complete ? "text-success" : undefined}>
            {complete ? <CheckIcon /> : <ListChecksIcon />}
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="min-w-0 truncate font-medium">{summary.title}</span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap">
            {summary.failed > 0 ? (
              <span className="whitespace-nowrap text-destructive tabular-nums">
                {summary.failed} failed
              </span>
            ) : null}
            <span
              className={cn(
                "whitespace-nowrap font-medium tabular-nums",
                complete ? "text-success" : "text-muted-foreground",
              )}
            >
              {countLabel}
            </span>
            {canExpand ? <ComposerBanner.ToggleIcon expanded={showList} /> : null}
          </ComposerBanner.Actions>
          <span aria-hidden className="col-start-2 col-end-4 row-start-2 block pe-1">
            <ProgressBar summary={summary} items={items} />
          </span>
        </ComposerBanner.Row>
        <ComposerBanner.Dismiss
          aria-label="Dismiss progress"
          disabled={dismissDisabled}
          onClick={onDismiss}
        />
      </div>
      {showList ? (
        <ComposerBanner.Scroll className="max-h-48">
          <ComposerBanner.Children render={<ul role="list" />} id={listId}>
            {agentProgressListOrder(items).map((item) => {
              const Icon = statusIcon[item.status];
              const note = agentProgressItemText(item);
              const fraction = item.status === "running" ? agentProgressItemFraction(item) : null;
              return (
                <ComposerBanner.Row
                  key={item.id}
                  render={<li />}
                  className="items-start py-0.5 pe-2"
                >
                  <ComposerBanner.Icon className={cn("h-4", statusIconColor[item.status])}>
                    <Icon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content
                    className={cn(
                      "block wrap-anywhere",
                      item.status === "done" || item.status === "skipped"
                        ? "text-muted-foreground/60"
                        : "text-foreground/90",
                    )}
                  >
                    <span className="sr-only">{statusLabel[item.status]}: </span>
                    {item.label ?? item.id}
                    {note === null ? null : (
                      <span className="ms-2 text-muted-foreground tabular-nums">{note}</span>
                    )}
                    {fraction === null ? null : (
                      <span
                        aria-hidden
                        className="mt-1 block h-0.5 overflow-hidden rounded-full bg-info/20"
                      >
                        <span
                          className="block h-full bg-info transition-[width] duration-300 ease-out"
                          style={{ width: `${fraction * 100}%` }}
                        />
                      </span>
                    )}
                  </ComposerBanner.Content>
                </ComposerBanner.Row>
              );
            })}
          </ComposerBanner.Children>
        </ComposerBanner.Scroll>
      ) : null}
    </div>
  );
});
