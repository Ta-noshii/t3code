import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type {
  EnvironmentId,
  OrchestrationV2SubagentCount,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { CircleAlertIcon, HourglassIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { agentProgressFinished, isAgentProgressComplete } from "@t3tools/shared/agentProgress";
import type { SyntheticEvent } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { threadFamilies } from "../../state/threads";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Spinner } from "../ui/spinner";
import { SidebarProgressRing } from "./SidebarProgressRing";
import {
  buildSubagentTree,
  runningSubagentTree,
  subagentActivity,
  type SubagentTreeNode,
} from "@t3tools/client-runtime/state/subagent-tree";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

const TREE_ORIGIN_PX = 7;
const TREE_INDENT_PX = 14;

function SubagentProviderIcon(props: {
  readonly instanceId: string;
  readonly driver: OrchestrationV2SubagentCount["driver"];
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly className?: string | undefined;
}) {
  const entry = props.providerEntryByInstanceId.get(props.instanceId);
  return (
    <ProviderInstanceIcon
      driverKind={entry?.driverKind ?? props.driver}
      displayName={entry?.displayName ?? props.driver}
      accentColor={entry?.accentColor}
      acpRegistryAgentId={entry?.acpRegistryAgentId}
      acpRegistryIconUrl={entry?.acpRegistryIconUrl}
      size="compact"
      iconClassName={cn("size-3", props.className)}
    />
  );
}

/** The elbow and through-lines tying a nested row to its parent. */
function TreeGuides(props: { readonly guides: ReadonlyArray<boolean>; readonly last: boolean }) {
  const ownX = TREE_ORIGIN_PX + props.guides.length * TREE_INDENT_PX;
  return (
    <span aria-hidden className="pointer-events-none absolute inset-y-0 start-0">
      {props.guides.map((through, level) =>
        through ? (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- levels are positional
            key={level}
            className="absolute inset-y-0 w-px bg-muted-foreground/25"
            style={{ insetInlineStart: TREE_ORIGIN_PX + level * TREE_INDENT_PX }}
          />
        ) : null,
      )}
      <span
        className={cn(
          "absolute top-0 w-px bg-muted-foreground/25",
          props.last ? "h-1/2" : "bottom-0",
        )}
        style={{ insetInlineStart: ownX }}
      />
      <span
        className="absolute top-1/2 h-px w-1.5 bg-muted-foreground/25"
        style={{ insetInlineStart: ownX }}
      />
    </span>
  );
}

function SubagentTreeRows(props: {
  readonly nodes: ReadonlyArray<SubagentTreeNode>;
  readonly guides: ReadonlyArray<boolean>;
  readonly environmentId: EnvironmentId;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly driverByInstanceId: ReadonlyMap<string, OrchestrationV2SubagentCount["driver"]>;
  readonly onOpen: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  return props.nodes.map((node, index) => {
    const last = index === props.nodes.length - 1;
    const { thread } = node;
    const activity = subagentActivity(thread);
    const working = activity === "working";
    const waiting = activity === "waiting";
    const failed = activity === "idle" && thread.status === "failed";
    // A subagent's own unfinished tracker replaces its spinner or hourglass with a ring.
    const progress =
      activity !== "idle" &&
      thread.progressSummary != null &&
      !isAgentProgressComplete(thread.progressSummary)
        ? thread.progressSummary
        : null;
    const title = formatSubagentDisplayTitle(thread.title.trim()) || "Subagent";
    const instanceId = thread.providerInstanceId;
    const driver =
      props.providerEntryByInstanceId.get(instanceId)?.driverKind ??
      props.driverByInstanceId.get(instanceId);
    return (
      <li key={thread.id} className="list-none">
        <button
          type="button"
          onClick={() => props.onOpen(scopeThreadRef(props.environmentId, thread.id))}
          className="relative flex h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm pe-1 text-left text-xs text-secondary-label outline-none hover:bg-foreground/5 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          style={{
            paddingInlineStart: TREE_ORIGIN_PX + (props.guides.length + 1) * TREE_INDENT_PX - 4,
          }}
        >
          <TreeGuides guides={props.guides} last={last} />
          {driver === undefined ? null : (
            <SubagentProviderIcon
              instanceId={instanceId}
              driver={driver}
              providerEntryByInstanceId={props.providerEntryByInstanceId}
              className={working || waiting ? undefined : "opacity-60"}
            />
          )}
          <span className="min-w-0 flex-1 truncate">{title}</span>
          {progress !== null ? (
            <>
              <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
                {agentProgressFinished(progress)}/{progress.total}
              </span>
              <SidebarProgressRing
                summary={progress}
                className={cn("size-3", working ? "text-info" : "text-muted-foreground")}
              />
            </>
          ) : working ? (
            <Spinner size="xs" aria-label={gt`Working`} />
          ) : waiting ? (
            <HourglassIcon aria-label={gt`Waiting`} className="size-3 text-muted-foreground" />
          ) : failed ? (
            <CircleAlertIcon
              aria-label={gt`Failed`}
              className="size-3 text-destructive-foreground"
            />
          ) : null}
        </button>
        {node.children.length > 0 ? (
          <ul>
            <SubagentTreeRows {...props} nodes={node.children} guides={[...props.guides, !last]} />
          </ul>
        ) : null}
      </li>
    );
  });
}

function SubagentTree(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly rootThreadId: ThreadId;
  readonly counts: ReadonlyArray<OrchestrationV2SubagentCount>;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly onOpen: (ref: ScopedThreadRef) => void;
}) {
  // Running subagents are in the live shell. The family read fills in the idle ancestors the shell
  // leaves out. It is read once, so its rows can be stale: a subagent started after it shows only
  // through the shell, and its run status, waits and tracker are dropped so a finished subagent
  // never reads as running or waiting.
  const gt = useGT();
  const snapshot = useAtomValue(threadFamilies.snapshotAtom(props.environmentId));
  const family = useEnvironmentQuery(
    threadFamilies.familyAtom(props.environmentId, props.rootThreadId),
  );
  const live =
    snapshot?.threads.filter((thread) => thread.lineage.rootThreadId === props.rootThreadId) ??
    null;
  const liveIds = new Set(live?.map((thread) => thread.id));
  const threads =
    live === null
      ? null
      : [
          ...live,
          ...(family.data?.threads ?? [])
            .filter((thread) => !liveIds.has(thread.id))
            .map((thread) => ({
              ...thread,
              activityRunStatus: null,
              pendingRuntimeRequest: null,
              pendingBackgroundTasks: [],
              progressSummary: null,
            })),
        ];
  const nodes =
    threads === null ? null : runningSubagentTree(buildSubagentTree(threads, props.threadId));
  if (nodes === null) {
    return (
      <p className="flex h-6 items-center gap-1.5 ps-2 text-xs text-secondary-label">
        <Spinner size="xs" />
        <T>Loading subagents</T>
      </p>
    );
  }
  // The counts can lead the family query by a moment; show nothing until it catches up.
  if (nodes.length === 0) return null;
  return (
    <ul aria-label={gt`Subagents`}>
      <SubagentTreeRows
        nodes={nodes}
        guides={[]}
        environmentId={props.environmentId}
        providerEntryByInstanceId={props.providerEntryByInstanceId}
        driverByInstanceId={
          new Map(props.counts.map((entry) => [entry.providerInstanceId, entry.driver]))
        }
        onOpen={props.onOpen}
      />
    </ul>
  );
}

/**
 * The working and waiting subagents under a thread row, as a tree. Renders nothing when none are
 * active.
 */
export function SidebarSubagents(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly rootThreadId: ThreadId;
  readonly counts: ReadonlyArray<OrchestrationV2SubagentCount>;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly onOpen: (ref: ScopedThreadRef) => void;
  readonly className?: string;
}) {
  const total = props.counts.reduce((sum, entry) => sum + entry.active, 0);
  if (total === 0) return null;
  // The tree sits inside the thread row, so its clicks must not also open the parent thread.
  const contain = (event: SyntheticEvent) => event.stopPropagation();
  return (
    <div className={props.className} onClick={contain} onDoubleClick={contain}>
      <SubagentTree
        environmentId={props.environmentId}
        threadId={props.threadId}
        rootThreadId={props.rootThreadId}
        counts={props.counts}
        providerEntryByInstanceId={props.providerEntryByInstanceId}
        onOpen={props.onOpen}
      />
    </div>
  );
}
