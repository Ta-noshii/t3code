import type {
  OrchestrationV2AgentProgress,
  OrchestrationV2AgentProgressUpdate,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentProgressFilled,
  agentProgressItemText,
  agentProgressListOrder,
  applyAgentProgressUpdate,
  combineAgentProgress,
  isAgentProgressComplete,
  summarizeAgentProgress,
} from "./agentProgress.ts";

const at = "2026-10-24T12:00:00.000Z";

function apply(
  current: OrchestrationV2AgentProgress | null,
  ...updates: ReadonlyArray<OrchestrationV2AgentProgressUpdate>
): OrchestrationV2AgentProgress | null {
  return updates.reduce<OrchestrationV2AgentProgress | null>((progress, update) => {
    const result = applyAgentProgressUpdate(progress, update, at);
    if (result._tag === "rejected") throw new Error(result.message);
    return result.progress;
  }, current);
}

const declared = apply(null, {
  title: "Fix bugs",
  items: [
    { id: "a", label: "Bug A" },
    { id: "b", label: "Bug B" },
    { id: "c", label: "Bug C" },
  ],
});

describe("applyAgentProgressUpdate", () => {
  it("declares items as pending in the order given", () => {
    expect(declared).toEqual({
      title: "Fix bugs",
      items: [
        { id: "a", label: "Bug A", status: "pending" },
        { id: "b", label: "Bug B", status: "pending" },
        { id: "c", label: "Bug C", status: "pending" },
      ],
      updatedAt: at,
    });
  });

  it("keeps the label and position of an item a call only marks", () => {
    const next = apply(declared, { items: [{ id: "b", status: "done" }] });
    expect(next?.items).toEqual([
      { id: "a", label: "Bug A", status: "pending" },
      { id: "b", label: "Bug B", status: "done" },
      { id: "c", label: "Bug C", status: "pending" },
    ]);
    expect(next?.title).toBe("Fix bugs");
  });

  it("merges out-of-order updates from different callers to the same result", () => {
    const first: OrchestrationV2AgentProgressUpdate = {
      items: [
        { id: "c", status: "done" },
        { id: "a", status: "running" },
      ],
    };
    const second: OrchestrationV2AgentProgressUpdate = {
      items: [
        { id: "b", status: "failed" },
        { id: "d", label: "Bug D", status: "running" },
      ],
    };
    const oneWay = apply(declared, first, second);
    const otherWay = apply(declared, second, first);
    expect(oneWay?.items).toEqual(otherWay?.items);
    expect(summarizeAgentProgress(oneWay)?.segments).toBe("rfdr");
  });

  it("replaces the tracker when clear and items come in one call", () => {
    const next = apply(declared, { clear: true, items: [{ id: "x" }] });
    expect(next).toEqual({
      title: "Progress",
      items: [{ id: "x", status: "pending" }],
      updatedAt: at,
    });
  });

  it("drops removed ids after applying items", () => {
    const next = apply(declared, { items: [{ id: "d" }], remove: ["a", "d", "missing"] });
    expect(next?.items.map((item) => item.id)).toEqual(["b", "c"]);
  });

  it("clears to nothing and reports no change when nothing was tracked", () => {
    expect(applyAgentProgressUpdate(declared, { clear: true }, at)).toEqual({
      _tag: "applied",
      progress: null,
      changed: true,
    });
    expect(applyAgentProgressUpdate(null, { clear: true, remove: ["a"] }, at)).toEqual({
      _tag: "applied",
      progress: null,
      changed: false,
    });
  });

  it("reports a repeated call as unchanged", () => {
    const result = applyAgentProgressUpdate(declared, { items: [{ id: "a", label: "Bug A" }] }, at);
    expect(result).toEqual({ _tag: "applied", progress: declared, changed: false });
  });

  it("rejects a call that would exceed the item cap and counts removals first", () => {
    const full = apply(null, {
      items: Array.from({ length: 200 }, (_, index) => ({ id: `item-${index}` })),
    });
    const over = applyAgentProgressUpdate(full, { items: [{ id: "extra" }] }, at);
    expect(over._tag).toBe("rejected");
    const swapped = applyAgentProgressUpdate(
      full,
      { items: [{ id: "extra" }], remove: ["item-0"] },
      at,
    );
    expect(swapped._tag === "applied" && swapped.progress?.items.length).toBe(200);
  });
});

describe("item counts", () => {
  it("keeps counts and detail a later call leaves out, and clears them on null or empty", () => {
    const counted = apply(declared, {
      items: [{ id: "a", status: "running", completed: 312, total: 900, detail: "files" }],
    });
    expect(counted?.items[0]).toEqual({
      id: "a",
      label: "Bug A",
      status: "running",
      completed: 312,
      total: 900,
      detail: "files",
    });
    const advanced = apply(counted, { items: [{ id: "a", completed: 450 }] });
    expect(advanced?.items[0]).toMatchObject({ completed: 450, total: 900, detail: "files" });
    const cleared = apply(advanced, {
      items: [{ id: "a", completed: null, total: null, detail: "" }],
    });
    expect(cleared?.items[0]).toEqual({ id: "a", label: "Bug A", status: "running" });
  });

  it("counts running items' share in the summary and nothing for finished ones", () => {
    const summary = summarizeAgentProgress(
      apply(declared, {
        items: [
          { id: "a", status: "running", completed: 1, total: 4 },
          { id: "b", status: "running", completed: 9, total: 3 },
          { id: "c", status: "done", completed: 1, total: 4 },
        ],
      }),
    )!;
    expect(summary.partial).toBe(1.25);
    expect(agentProgressFilled(summary)).toBe(2.25);
    expect(summarizeAgentProgress(declared)).not.toHaveProperty("partial");
  });

  it("shows the detail over the counts", () => {
    expect(agentProgressItemText({ completed: 3, total: 9 })).toBe("3/9");
    expect(agentProgressItemText({ completed: 45, total: 100, detail: "45%" })).toBe("45%");
    expect(agentProgressItemText({})).toBeNull();
  });
});

describe("summarizeAgentProgress", () => {
  it("counts statuses and completes only when every item is terminal", () => {
    const partial = summarizeAgentProgress(
      apply(declared, {
        items: [
          { id: "a", status: "done" },
          { id: "b", status: "skipped" },
        ],
      }),
    )!;
    expect(partial).toMatchObject({ total: 3, done: 1, skipped: 1, failed: 0, segments: "dsp" });
    expect(isAgentProgressComplete(partial)).toBe(false);
    const finished = summarizeAgentProgress(
      apply(declared, {
        items: [
          { id: "a", status: "done" },
          { id: "b", status: "skipped" },
          { id: "c", status: "failed" },
        ],
      }),
    )!;
    expect(isAgentProgressComplete(finished)).toBe(true);
    expect(isAgentProgressComplete(summarizeAgentProgress(apply(null, { title: "Empty" }))!)).toBe(
      false,
    );
  });
});

describe("agentProgressListOrder", () => {
  it("lists running, failed, pending, then done", () => {
    const next = apply(declared, {
      items: [
        { id: "a", status: "done" },
        { id: "c", status: "running" },
        { id: "d", status: "failed" },
      ],
    });
    expect(agentProgressListOrder(next!.items).map((item) => item.id)).toEqual([
      "c",
      "d",
      "b",
      "a",
    ]);
  });
});

describe("combineAgentProgress", () => {
  const summary = (segments: string, partial?: number) => ({
    title: "t",
    total: segments.length,
    done: [...segments].filter((s) => s === "d").length,
    failed: [...segments].filter((s) => s === "f").length,
    skipped: 0,
    running: [...segments].filter((s) => s === "r").length,
    segments,
    ...(partial === undefined ? {} : { partial }),
    updatedAt: "2026-12-05T10:00:00.000Z",
  });

  it("adds the counts and keeps each tracker's items in order", () => {
    const combined = combineAgentProgress([summary("dr", 0.5), summary("fpp")], "Subagents");
    expect(combined).toMatchObject({
      title: "Subagents",
      total: 5,
      done: 1,
      failed: 1,
      running: 1,
      segments: "drfpp",
      partial: 0.5,
    });
    expect(combined === null ? null : isAgentProgressComplete(combined)).toBe(false);
  });

  it("has no tracker without any to combine and no partial without running fill", () => {
    expect(combineAgentProgress([], "Subagents")).toBeNull();
    expect(combineAgentProgress([summary("d"), summary("p")], "Subagents")).not.toHaveProperty(
      "partial",
    );
  });
});
