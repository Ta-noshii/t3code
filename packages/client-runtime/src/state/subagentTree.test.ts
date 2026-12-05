import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  activeSubagentTrackers,
  buildSubagentTree,
  runningSubagentTree,
  type SubagentTreeNode,
} from "./subagentTree.ts";

const shell = (
  id: string,
  parent: string | null,
  createdMs: number,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  ({
    id: ThreadId.make(id),
    lineage: {
      parentThreadId: parent === null ? null : ThreadId.make(parent),
      relationshipToParent: parent === null ? null : "subagent",
      rootThreadId: ThreadId.make("root"),
    },
    createdAt: DateTime.makeUnsafe(createdMs),
    deletedAt: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const ids = (nodes: ReadonlyArray<SubagentTreeNode>): unknown =>
  nodes.map((node) =>
    node.children.length === 0 ? node.thread.id : [node.thread.id, ids(node.children)],
  );

describe("buildSubagentTree", () => {
  it("nests subagents under the thread, oldest first, without forks or deleted threads", () => {
    const threads = [
      shell("root", null, 0),
      shell("late", "root", 30),
      shell("early", "root", 10),
      shell("nested", "early", 20),
      shell("deleted", "root", 15, { deletedAt: DateTime.makeUnsafe(40) }),
      shell("fork", "root", 5, {
        lineage: {
          parentThreadId: ThreadId.make("root"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("root"),
        },
      }),
    ];
    expect(ids(buildSubagentTree(threads, ThreadId.make("root")))).toEqual([
      ["early", ["nested"]],
      "late",
    ]);
  });

  it("starts from a subagent's own children when the row is a subagent", () => {
    const threads = [shell("a", "root", 1), shell("b", "a", 2)];
    expect(ids(buildSubagentTree(threads, ThreadId.make("a")))).toEqual(["b"]);
  });

  it("stops at a lineage cycle", () => {
    const threads = [shell("a", "b", 1), shell("b", "a", 2), shell("c", "root", 3)];
    expect(ids(buildSubagentTree(threads, ThreadId.make("root")))).toEqual(["c"]);
  });
});

describe("runningSubagentTree", () => {
  it("keeps running subagents and the finished parents they sit under", () => {
    const running = { activityRunStatus: "running" } as Partial<OrchestrationV2ThreadShell>;
    const idle = { activityRunStatus: null } as Partial<OrchestrationV2ThreadShell>;
    const threads = [
      shell("root", null, 0),
      shell("done", "root", 10, idle),
      shell("parent", "root", 20, idle),
      shell("child", "parent", 30, running),
      shell("live", "root", 40, running),
    ];
    expect(ids(runningSubagentTree(buildSubagentTree(threads, ThreadId.make("root"))))).toEqual([
      ["parent", ["child"]],
      "live",
    ]);
  });

  it("keeps subagents waiting on awaited background work or a pending request", () => {
    const task = (awaited: boolean) =>
      ({ kind: "command", awaited, taskId: "t" }) as unknown as NonNullable<
        OrchestrationV2ThreadShell["pendingBackgroundTasks"]
      >[number];
    const threads = [
      shell("root", null, 0),
      shell("awaiting", "root", 10, {
        activityRunStatus: null,
        pendingBackgroundTasks: [task(true)],
      }),
      shell("dev-server", "root", 20, {
        activityRunStatus: null,
        pendingBackgroundTasks: [task(false)],
      }),
      shell("asking", "root", 30, {
        activityRunStatus: null,
        pendingRuntimeRequest: {} as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
      }),
    ];
    expect(ids(runningSubagentTree(buildSubagentTree(threads, ThreadId.make("root"))))).toEqual([
      "awaiting",
      "asking",
    ]);
  });
});

describe("activeSubagentTrackers", () => {
  const summary = (done: number, total: number) =>
    ({
      title: "Work",
      total,
      done,
      failed: 0,
      skipped: 0,
      running: 0,
      segments: "d".repeat(done) + "p".repeat(total - done),
      updatedAt: "2026-12-03T00:00:00.000Z",
    }) as OrchestrationV2ThreadShell["progressSummary"];

  it("lists active subagents with a tracker of their own, nested ones included", () => {
    const running = { activityRunStatus: "running" } as Partial<OrchestrationV2ThreadShell>;
    const threads = [
      shell("root", null, 0),
      shell("tracked", "root", 10, { ...running, progressSummary: summary(1, 4) }),
      shell("finished-list", "root", 20, { ...running, progressSummary: summary(4, 4) }),
      shell("idle-tracked", "root", 30, {
        activityRunStatus: null,
        progressSummary: summary(0, 2),
      }),
      shell("plain", "root", 40, running),
      shell("nested", "plain", 50, { ...running, progressSummary: summary(0, 3) }),
    ];
    expect(
      activeSubagentTrackers(buildSubagentTree(threads, ThreadId.make("root"))).map(
        (thread) => thread.id,
      ),
    ).toEqual(["tracked", "finished-list", "nested"]);
  });

  it("drops the group once every working subagent's tracker is finished", () => {
    const running = { activityRunStatus: "running" } as Partial<OrchestrationV2ThreadShell>;
    const threads = [
      shell("root", null, 0),
      shell("a", "root", 10, { ...running, progressSummary: summary(4, 4) }),
      shell("b", "root", 20, { ...running, progressSummary: summary(2, 2) }),
    ];
    expect(activeSubagentTrackers(buildSubagentTree(threads, ThreadId.make("root")))).toEqual([]);
  });
});
