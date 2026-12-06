import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatHostedThreadLink, formatThreadLink } from "@t3tools/shared/threadLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  delegatedTaskName,
  toolCallDigest,
  toolDigestText,
  toolResultDigest,
} from "./toolDigest.ts";

const TASK_ID =
  "node:delegated-task:command%3Amcp%3Aafa79ed0-62e1-4d07-8af6-6986c2c0db84%3Adelegate-task%3Awiki-perf-1";
const CHILD_THREAD_ID =
  "thread:delegated-task:command%3Amcp%3Aafa79ed0-62e1-4d07-8af6-6986c2c0db84%3Adelegate-task%3Awiki-perf-1";

const taskStatus = {
  taskId: TASK_ID,
  childThreadId: CHILD_THREAD_ID,
  childRunId: "run:thread:abc:ordinal:1",
  childNodeId: TASK_ID,
  status: "running",
  workState: "working",
  hasPendingChildRuns: false,
  latestTerminalStatus: null,
  latestTerminalSummary: null,
  providerInstanceId: "codex",
  model: "gpt-6.1-sol",
  summary: null,
  waitTimedOut: true,
};

const canvas = {
  path: "/repo/.canvases/auth-flow.excalidraw",
  projectId: "project-1",
  slug: "auth-flow",
  title: "Auth flow",
  displayPath: ".canvases/auth-flow.excalidraw",
  format: "excalidraw",
  readOnly: false,
  modifiedAt: "2026-10-13T00:00:00.000Z",
  elementCount: 7,
  imageCount: 0,
};

describe("toolResultDigest", () => {
  it("names the canvas an agent changed, what changed, and the file to open", () => {
    const digest = toolResultDigest("mcp__t3-code__canvas_update", {
      canvas,
      revision: "abc123",
      createdIds: ["api", "db"],
      updatedIds: ["title"],
      deletedIds: [],
    });
    expect(digest).toMatchObject({
      kind: "canvas",
      title: "Auth flow",
      canvasPath: "/repo/.canvases/auth-flow.excalidraw",
      meta: [
        { kind: "fact", text: ".canvases/auth-flow.excalidraw", icon: "folder" },
        { kind: "fact", text: "2 added, 1 changed" },
      ],
    });
    expect(
      toolResultDigest("mcp__t3-code__canvas_list", {
        folder: ".canvases",
        current: null,
        canvases: [],
      }),
    ).toMatchObject({
      kind: "canvas",
      empty: "No canvases yet",
    });
  });

  it("reads a task status as its name, model and thread, with ids tucked away", () => {
    const digest = toolResultDigest("mcp__t3-code__task_status", taskStatus, {
      taskId: TASK_ID,
      waitMs: "300000",
    });
    expect(digest).toMatchObject({
      status: { label: "Running", tone: "info" },
      title: "wiki-perf-1",
      meta: [
        { kind: "model", providerInstanceId: "codex", model: "gpt-6.1-sol" },
        { kind: "fact", text: "Still running after 5 min", icon: "clock" },
      ],
      threads: [{ threadId: CHILD_THREAD_ID, label: "Open task thread" }],
    });
    expect(digest?.details.map(([label]) => label)).toEqual([
      "Task id",
      "Child thread id",
      "Child run id",
      "Child node id",
    ]);
  });

  it("shows a finished task's summary as its result", () => {
    const digest = toolResultDigest(
      "t3-code.task_status",
      {
        ...taskStatus,
        status: "completed",
        latestTerminalStatus: "completed",
        latestTerminalSummary: "Saved 3 screenshots.",
        waitTimedOut: false,
      },
      { taskId: TASK_ID },
    );
    expect(digest).toMatchObject({
      status: { label: "Completed", tone: "success" },
      text: "Saved 3 screenshots.",
      textLabel: "Result",
      meta: [{ kind: "model", providerInstanceId: "codex", model: "gpt-6.1-sol" }],
    });
  });

  it("lists a broadcast's targets with each refusal's reason", () => {
    const peer = EnvironmentId.make("environment:peer");
    const digest = toolResultDigest("mcp__t3-code__t3_thread_send", {
      results: [
        {
          ok: true,
          threadId: "thread:a",
          name: "c1",
          runId: "run:a",
          delivery: "started",
          // A linked environment's receipt links the thread in its own environment.
          link: "[c1](t3-thread://v2/environment:peer/thread:a)",
        },
        {
          ok: true,
          threadId: "thread:c",
          runId: "run:c",
          delivery: "queued",
          link: "[Docs pass](t3-thread://v2/environment:local/thread:c)",
        },
        // Ids with brackets are wrapped in angle brackets.
        {
          ok: true,
          threadId: "thread:docs(pass)",
          runId: "run:d",
          delivery: "started",
          link: formatThreadLink(
            { environmentId: peer, threadId: ThreadId.make("thread:docs(pass)") },
            "Docs (pass)",
          ),
        },
        {
          ok: true,
          threadId: "thread:e",
          runId: "run:e",
          delivery: "started",
          link: formatHostedThreadLink(
            { environmentId: peer, threadId: ThreadId.make("thread:e") },
            "Review",
          ),
        },
        // An untitled thread's link is a bare autolink.
        {
          ok: true,
          threadId: "thread:f",
          runId: "run:f",
          delivery: "started",
          link: formatThreadLink({ environmentId: peer, threadId: ThreadId.make("thread:f") }, ""),
        },
        {
          ok: false,
          threadId: "thread:b",
          name: "c2",
          code: "thread_not_found",
          message: "No such thread.",
        },
      ],
    });
    expect(digest).toMatchObject({
      kind: "message",
      title: "Message sent to 5 of 6 threads",
      status: { label: "Partly sent", tone: "warning" },
      rows: [
        {
          title: "c1",
          threadId: "thread:a",
          environmentId: "environment:peer",
          status: { label: "Sent", tone: "success" },
        },
        // Sent by id: the receipt's link names the thread.
        { title: "Docs pass", threadId: "thread:c", status: { label: "Queued" } },
        { title: "Docs (pass)", threadId: "thread:docs(pass)", environmentId: "environment:peer" },
        { title: "Review", threadId: "thread:e", environmentId: "environment:peer" },
        { title: "thread:f", threadId: "thread:f", environmentId: "environment:peer" },
        {
          title: "c2",
          threadId: "thread:b",
          status: { label: "Refused", tone: "error" },
          detail: "No such thread.",
        },
      ],
    });
  });

  it("turns an error string into a failure", () => {
    expect(
      toolResultDigest("mcp__t3-code__preview_click", "Error: Preview automation timed out"),
    ).toMatchObject({
      status: { label: "Failed", tone: "error" },
      error: "Preview automation timed out",
    });
  });

  it("says when a list tool found nothing", () => {
    expect(toolResultDigest("mcp__t3-code__t3_thread_search", { threads: [] })).toMatchObject({
      empty: "No threads",
    });
  });

  it("names a page by its title and links its url", () => {
    expect(
      toolResultDigest("mcp__t3-code__preview_navigate", {
        url: "https://example.com/wiki",
        title: "Wiki",
        viewport: { width: 375, height: 812 },
        toolIcon: "globe",
      }),
    ).toMatchObject({
      title: "Wiki",
      href: "https://example.com/wiki",
      meta: [
        { kind: "fact", text: "example.com/wiki", icon: "link" },
        { kind: "fact", text: "375×812", icon: "viewport" },
      ],
      details: [],
    });
  });

  it("reads an empty thread wait as still running", () => {
    expect(toolResultDigest("mcp__t3-code__t3_thread_wait", null)).toMatchObject({
      status: { label: "Still running" },
    });
  });

  it("does not repeat the prompt a result echoes back", () => {
    const prompt = "Check the release run.";
    const digest = toolResultDigest(
      "mcp__t3-code__schedule_task",
      { title: "Release watch", prompt, schedule: { type: "interval", everyMs: 300000 } },
      { prompt },
    );
    expect(digest?.text).toBeUndefined();
    expect(digest?.meta).toContainEqual({ kind: "fact", text: "Every 5 min", icon: "repeat" });
  });

  it("leaves plain text to the caller", () => {
    expect(toolResultDigest("mcp__t3-code__preview_click", "Clicked.")).toBeNull();
  });
});

describe("toolCallDigest", () => {
  it("keeps the prompt and target model and drops ids", () => {
    expect(
      toolCallDigest("mcp__t3-code__delegate_task", {
        task: "Take proof screenshots.",
        target: {
          providerInstanceId: "codex",
          model: "gpt-6.1-sol",
          options: { reasoningEffort: "medium" },
        },
        mode: "async",
        clientRequestId: "proof-1",
      }),
    ).toEqual({
      meta: [
        {
          kind: "model",
          providerInstanceId: "codex",
          model: "gpt-6.1-sol",
          effort: "medium",
        },
      ],
      text: "Take proof screenshots.",
      textLabel: "Task",
      args: [["Mode", "async"]],
      threads: [],
    });
    expect(
      toolCallDigest("mcp__t3-code__task_status", { taskId: TASK_ID, waitMs: "300000" }),
    ).toMatchObject({ args: [["Wait", "5 min"]] });
  });

  it("reads a codex_review target as what it reviews", () => {
    expect(
      toolCallDigest("mcp__t3-code__codex_review", {
        target: { type: "commit", sha: "7a123a03e8f1", title: "fix: adapt patches" },
        providerInstanceId: "codex",
        mode: "wait",
      }),
    ).toEqual({
      meta: [{ kind: "model", providerInstanceId: "codex" }],
      args: [
        ["Reviews", "Commit 7a123a0, fix: adapt patches"],
        ["Mode", "wait"],
      ],
      threads: [],
    });
    expect(
      toolCallDigest("mcp__t3-code__codex_review", {
        target: { type: "custom", instructions: "Focus on the auth flow." },
      }),
    ).toEqual({
      meta: [],
      text: "Focus on the auth flow.",
      textLabel: "Instructions",
      args: [["Reviews", "Custom instructions"]],
      threads: [],
    });
  });

  it("leaves the model to the call when the result repeats its target", () => {
    const digest = toolResultDigest("mcp__t3-code__delegate_task", taskStatus, {
      task: "Take proof screenshots.",
      target: { providerInstanceId: "codex", model: "gpt-6.1-sol" },
    });
    expect(digest?.meta.some((meta) => meta.kind === "model")).toBe(false);
  });

  it("ignores tools that are not T3's", () => {
    expect(toolCallDigest("mcp__github__get_issue", { number: 1 })).toBeNull();
  });
});

describe("helpers", () => {
  it("reads the caller's task name from the id", () => {
    expect(delegatedTaskName(TASK_ID)).toBe("wiki-perf-1");
    expect(delegatedTaskName("task_123")).toBeUndefined();
  });

  it("prints a digest as plain text", () => {
    const digest = toolResultDigest("mcp__t3-code__task_status", taskStatus, { waitMs: 300000 });
    expect(toolDigestText(digest!)).toBe(
      "Running: wiki-perf-1\nCodex gpt-6.1-sol, Still running after 5 min",
    );
  });
});
