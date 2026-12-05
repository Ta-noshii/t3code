import { useAtomValue } from "@effect/atom-react";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { agentProgressFinished, combineAgentProgress } from "@t3tools/shared/agentProgress";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import { memo, useId, useState } from "react";

import { threadFamilies } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  activeSubagentTrackers,
  buildSubagentTree,
} from "@t3tools/client-runtime/state/subagent-tree";
import { ProgressBar } from "./AgentProgressStrip";
import { ComposerBanner } from "./ComposerBanner";

const EMPTY: ReadonlyArray<OrchestrationV2ThreadShell> = [];

/** The working subagents under a thread that keep a tracker of their own. */
export function useSubagentTrackers(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly rootThreadId: ThreadId | null;
}): ReadonlyArray<OrchestrationV2ThreadShell> {
  const snapshot = useAtomValue(threadFamilies.snapshotAtom(input.environmentId));
  if (snapshot == null || input.threadId === null || input.rootThreadId === null) return EMPTY;
  const family = snapshot.threads.filter(
    (thread) => thread.lineage.rootThreadId === input.rootThreadId,
  );
  const trackers = activeSubagentTrackers(buildSubagentTree(family, input.threadId));
  return trackers.length === 0 ? EMPTY : trackers;
}

/**
 * A collapsible group under the thread's own tracker. Each child row opens the
 * subagent, whose own strip lists the items.
 */
export const SubagentProgressStrips = memo(function SubagentProgressStrips(props: {
  readonly environmentId: EnvironmentId;
  readonly subagents: ReadonlyArray<OrchestrationV2ThreadShell>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const combined = combineAgentProgress(
    props.subagents.flatMap((thread) => (thread.progressSummary ? [thread.progressSummary] : [])),
    gt`Subagents`,
  );
  const rows = expanded
    ? props.subagents.map((thread) => {
        const summary = thread.progressSummary!;
        const name = formatSubagentDisplayTitle(thread.title.trim()) || gt`Subagent`;
        const finished = agentProgressFinished(summary);
        const total = summary.total;
        return (
          <ComposerBanner.Row
            key={thread.id}
            render={<button type="button" />}
            className="min-w-0 gap-y-1 pb-1"
            aria-label={gt`${{ name }}, ${{ title: summary.title }}: ${{ finished }} of ${{ total }} finished. Open the subagent.`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams({
                  environmentId: props.environmentId,
                  threadId: thread.id,
                }),
              })
            }
          >
            <ComposerBanner.Icon>
              <BotIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="min-w-0 truncate font-medium">{name}</span>
              <span className="min-w-0 max-w-1/2 truncate text-muted-foreground">
                · {summary.title}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions className="flex-nowrap">
              {summary.failed > 0 ? (
                <span className="whitespace-nowrap text-destructive tabular-nums">
                  {gt`${{ failed: summary.failed }} failed`}
                </span>
              ) : null}
              <span className="whitespace-nowrap font-medium text-muted-foreground tabular-nums">
                {finished}/{total}
              </span>
            </ComposerBanner.Actions>
            <span aria-hidden className="col-start-2 col-end-4 row-start-2 block pe-1">
              <ProgressBar summary={summary} items={null} />
            </span>
          </ComposerBanner.Row>
        );
      })
    : null;

  return (
    <div data-chat-composer-collapsed-controls="true">
      <ComposerBanner.Row
        render={<button type="button" />}
        className={combined === null ? undefined : "min-w-0 gap-y-1 pb-1"}
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={
          combined === null
            ? undefined
            : gt`Subagents: ${{ finished: agentProgressFinished(combined) }} of ${{ total: combined.total }} finished across ${{ count: props.subagents.length }}`
        }
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => setExpanded((value) => !value)}
      >
        <ComposerBanner.Icon>
          <BotIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span className="min-w-0 truncate font-medium">{gt`Subagents`}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="flex-nowrap">
          {combined === null ? null : (
            <span className="whitespace-nowrap font-medium text-muted-foreground tabular-nums">
              {agentProgressFinished(combined)}/{combined.total}
            </span>
          )}
          <ComposerBanner.Count>{props.subagents.length}</ComposerBanner.Count>
          <ComposerBanner.ToggleIcon expanded={expanded} />
        </ComposerBanner.Actions>
        {combined === null ? null : (
          <span aria-hidden className="col-start-2 col-end-4 row-start-2 block pe-1">
            <ProgressBar summary={combined} items={null} />
          </span>
        )}
      </ComposerBanner.Row>
      <div id={listId} hidden={!expanded}>
        {expanded ? (
          <ComposerBanner.Scroll className="max-h-48">{rows}</ComposerBanner.Scroll>
        ) : null}
      </div>
    </div>
  );
});
