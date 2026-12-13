import { NodeId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { findChild, isChildName, listedChildren, type NamedChild } from "./childNames.ts";

const child = (index: number, name: string | null, live = true): NamedChild => ({
  threadId: ThreadId.make(`thread:delegated-task:long-id-${index}`),
  active: true,
  latestTaskId: NodeId.make(`node:delegated-task:long-id-${index}`),
  name,
  live,
  alias: `c${index}`,
  label: name ?? `c${index}`,
});

describe("childNames", () => {
  it("never mistakes a real thread id for a name", () => {
    expect(isChildName("thread:delegated-task:command%3Amcp%3Aabc")).toBe(false);
    expect(isChildName("80b80e3f-1591-41b4-834f-5fc9d457045d")).toBe(false);
    expect(isChildName("p1")).toBe(true);
  });

  it("finds a chosen name without case and an alias by position", () => {
    const children = [child(1, null), child(2, "Sol"), child(3, null)];
    expect(findChild(children, "sol")?.threadId).toBe(children[1]?.threadId);
    expect(findChild(children, "c3")?.threadId).toBe(children[2]?.threadId);
    expect(findChild(children, "c9")).toBeUndefined();
  });

  it("prefers the live child when an old child had the same name", () => {
    const children = [child(1, "p1", false), child(2, "p1")];
    expect(findChild(children, "P1")?.threadId).toBe(children[1]?.threadId);
  });

  it("lists only live children in the not-found hint", () => {
    const hint = listedChildren([child(1, "gone", false), child(2, "Sol"), child(3, null)]);
    expect(hint).toContain("Sol = thread:delegated-task:long-id-2");
    expect(hint).toContain("c3 = thread:delegated-task:long-id-3");
    expect(hint).not.toContain("gone");
    expect(listedChildren([])).toBe("");
  });
});
