import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { isAgentProgressComplete } from "@t3tools/shared/agentProgress";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export interface SubagentTreeNode {
  readonly thread: OrchestrationV2ThreadShell;
  readonly children: ReadonlyArray<SubagentTreeNode>;
}

/**
 * The subagent threads under `parentThreadId`, nested by lineage, oldest first. A thread
 * family holds every thread sharing a root, so forks and side chats are left out here.
 */
export function buildSubagentTree(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  parentThreadId: ThreadId,
): ReadonlyArray<SubagentTreeNode> {
  const byParent = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const thread of threads) {
    const { parentThreadId: parent, relationshipToParent } = thread.lineage;
    if (parent === null || relationshipToParent !== "subagent" || thread.deletedAt != null) {
      continue;
    }
    const siblings = byParent.get(parent);
    if (siblings) siblings.push(thread);
    else byParent.set(parent, [thread]);
  }
  // Guards against a lineage cycle in a corrupt family.
  const seen = new Set<ThreadId>([parentThreadId]);
  const childrenOf = (id: ThreadId): SubagentTreeNode[] => {
    const nodes: SubagentTreeNode[] = [];
    const siblings = [...(byParent.get(id) ?? [])].sort(
      (a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds,
    );
    for (const thread of siblings) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      nodes.push({ thread, children: childrenOf(thread.id) });
    }
    return nodes;
  };
  return childrenOf(parentThreadId);
}

export type SubagentActivity = "working" | "waiting" | "idle";

/**
 * A subagent works while it has a run. Between runs it still waits, not finishes, while it
 * holds an approval or question, or background work it said it waits on: its parent still
 * expects a result from it.
 */
export function subagentActivity(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >,
): SubagentActivity {
  if (thread.activityRunStatus != null) return "working";
  if (thread.pendingRuntimeRequest != null) return "waiting";
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return "waiting";
  return "idle";
}

/** Keeps working and waiting subagents, and idle ones only while an active one sits below them. */
export function runningSubagentTree(
  nodes: ReadonlyArray<SubagentTreeNode>,
): ReadonlyArray<SubagentTreeNode> {
  const kept: SubagentTreeNode[] = [];
  for (const node of nodes) {
    const children = runningSubagentTree(node.children);
    if (subagentActivity(node.thread) !== "idle" || children.length > 0) {
      kept.push({ thread: node.thread, children });
    }
  }
  return kept;
}

/**
 * Subagents anywhere under the thread that are still working or waiting and have a tracker of
 * their own, in tree order, while at least one of those trackers is unfinished. A finished
 * tracker stays while its subagent works, so the group's total does not shrink.
 */
export function activeSubagentTrackers(
  nodes: ReadonlyArray<SubagentTreeNode>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const found: OrchestrationV2ThreadShell[] = [];
  const visit = (level: ReadonlyArray<SubagentTreeNode>) => {
    for (const { thread, children } of level) {
      if (subagentActivity(thread) !== "idle" && thread.progressSummary != null) {
        found.push(thread);
      }
      visit(children);
    }
  };
  visit(nodes);
  return found.some((thread) => !isAgentProgressComplete(thread.progressSummary!)) ? found : [];
}
