import type { NodeId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { AppOwnedChild } from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

/**
 * A parent's delegated child with its short names: `alias` is `c<n>`, its place in task order,
 * which never changes because task rows are never removed. `label` is the name to show.
 */
export interface NamedChild extends AppOwnedChild {
  readonly alias: string;
  readonly label: string;
}

// The shape a chosen name or alias can take; real thread and task ids never match it.
const NAME_SHAPE = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;
const LISTED_CHILDREN = 20;

export const isChildName = (ref: string) => NAME_SHAPE.test(ref);

type ChildReader = Pick<ThreadManagement.ThreadManagementService["Service"], "listAppOwnedChildren">;

/** The children of `threadId`, or none when they cannot be read: names only ever add a hint. */
export const readChildren = (threads: ChildReader, threadId: ThreadId) =>
  threads.listAppOwnedChildren(threadId).pipe(
    Effect.map((children) =>
      children.map(
        (child, index): NamedChild => ({
          ...child,
          alias: `c${index + 1}`,
          label: child.name ?? `c${index + 1}`,
        }),
      ),
    ),
    Effect.catchCause(() => Effect.succeed<ReadonlyArray<NamedChild>>([])),
  );

/** A chosen name wins over an alias; of several children with that name, the newest live one. */
export const findChild = (children: ReadonlyArray<NamedChild>, ref: string) => {
  if (!isChildName(ref)) return undefined;
  const key = ref.toLowerCase();
  const named = children.filter((child) => child.name?.toLowerCase() === key);
  return (
    named.findLast((child) => child.live) ??
    named.at(-1) ??
    children.find((child) => child.alias === key)
  );
};

/** Names `children` for an error that should help the caller find the one it meant. */
export const listedChildren = (children: ReadonlyArray<NamedChild>) => {
  const live = children.filter((child) => child.live);
  if (live.length === 0) return "";
  const shown = live
    .slice(-LISTED_CHILDREN)
    .map((child) => `${child.label} = ${child.threadId}`)
    .join(", ");
  const more = live.length > LISTED_CHILDREN ? ` (newest ${LISTED_CHILDREN})` : "";
  return ` Your child threads${more}: ${shown}.`;
};

const callerChildren = Effect.fn("mcp.callerChildren")(function* (threads: ChildReader) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return scope.thread === undefined ? [] : yield* readChildren(threads, scope.thread.threadId);
});

/**
 * `ref` with a name of one of the caller's children replaced by that child's thread id. A ref
 * that names none stays as it was, so the usual not-found error, which lists the children, reports it.
 */
export const resolveThreadRef = Effect.fn("mcp.resolveThreadRef")(function* (
  threads: ChildReader,
  ref: ThreadId,
) {
  if (!isChildName(ref)) return ref;
  return findChild(yield* callerChildren(threads), ref)?.threadId ?? ref;
});

/** `ref` naming one of the caller's children, as that child's newest task. */
export const resolveTaskRef = Effect.fn("mcp.resolveTaskRef")(function* (
  threads: ChildReader,
  ref: NodeId,
) {
  if (!isChildName(ref)) return ref;
  return findChild(yield* callerChildren(threads), ref)?.latestTaskId ?? ref;
});
