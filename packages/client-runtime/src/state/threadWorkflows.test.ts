import { describe, expect, it } from "vite-plus/test";
import { RunId, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";

import {
  buildEarlierConversationTranscript,
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  getSendAllQueuedRuns,
  sendAllQueued,
  isCompactCommand,
  messageRestartMode,
  planEditInNewThread,
  resolveLatestMergeBackRun,
  queuedRunMoves,
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "./threadWorkflows.ts";

const capabilities = (input?: {
  readonly queued?: boolean;
  readonly steer?: boolean;
  readonly restartSteer?: boolean;
  readonly interrupt?: boolean;
  readonly nativeFork?: boolean;
  readonly portableFork?: boolean;
}) =>
  ({
    turns: {
      supportsQueuedMessages: input?.queued ?? false,
      supportsActiveSteering: input?.steer ?? false,
      supportsSteeringByInterruptRestart: input?.restartSteer ?? false,
      supportsInterrupt: input?.interrupt ?? false,
    },
    threads: {
      canForkThread: input?.nativeFork ?? false,
      canForkFromTurn: input?.nativeFork ?? false,
    },
    identity: { nativeThreadIds: input?.nativeFork ? "strong" : "none" },
    context: { supportsFullThreadHandoff: input?.portableFork ?? false },
  }) as never;

describe("thread workflows", () => {
  it.each([
    ["queue only", { queued: true }, false, false, false],
    ["session still attaching", undefined, false, false, true],
    ["native steering", { steer: true }, false, false, true],
    ["interrupt and restart", { interrupt: true, restartSteer: true }, false, false, true],
    ["explicit compaction", { steer: true }, true, false, false],
    ["a run Stop has reached", { steer: true }, false, true, false],
  ] as const)(
    "gates composer steering for %s",
    (_, turns, compactCommandIsActive, stopRequested, expected) => {
      const projection = {
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [{ id: "active", status: "running", providerThreadId: "provider-thread" }],
        providerThreads: [{ id: "provider-thread", providerSessionId: "session" }],
        providerSessions: [
          ...(turns === undefined
            ? []
            : [{ id: "session", status: "running", capabilities: capabilities(turns) }]),
          { id: "other", status: "ready", capabilities: capabilities({ steer: true }) },
        ],
        messages: [],
        turnItems: stopRequested ? [{ runId: "active", type: "run_interrupt_request" }] : [],
      } as unknown as OrchestrationV2ThreadProjection;
      expect(
        threadCanSteer(projection, {
          compactCommandIsActive,
          compactionRunning: false,
          activeRunId: projection.runs[0]!.id,
        }),
      ).toBe(expected);
    },
  );

  it("allows a completed thread to switch providers after its session detaches", () => {
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "cursor", model: "grok-4.7" },
      },
      runs: [{ id: "run", status: "completed" }],
      providerSessions: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "cursor",
          providerSessionId: "detached-session",
          nativeThreadRef: { driver: "cursor", nativeId: "agent-123", strength: "strong" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        runs: [{ ...projection.runs[0]!, status: "running" }],
      }),
    ).toBe(false);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
      }),
    ).toBe(true);
    expect(threadSupportsProviderHandoff({ ...projection, providerThreads: [] })).toBe(false);
  });

  it("keeps provider switching after the next-turn selection moved to another provider", () => {
    // t3_thread_configure saves the new provider before any turn runs on it.
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      },
      runs: [{ id: "run", status: "completed" }],
      providerSessions: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "codex",
          providerSessionId: "detached-session",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
  });

  it("sorts queued messages and gates promotion from capabilities", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      turnItems: [],
      runs: [
        {
          id: "active",
          status: "running",
          providerThreadId: "provider-thread",
          activeAttemptId: "attempt-active",
          ordinal: 1,
        },
        { id: "later", status: "queued", userMessageId: "message-later", ordinal: 3 },
        {
          id: "first",
          status: "queued",
          userMessageId: "message-first",
          ordinal: 2,
          queuePosition: 1,
        },
      ],
      messages: [
        {
          id: "message-first",
          text: "First",
          attachments: [
            {
              type: "image",
              id: "attachment-first",
              name: "first.png",
              mimeType: "image/png",
              sizeBytes: 64,
            },
          ],
        },
        { id: "message-later", text: "Later" },
      ],
      providerTurns: [
        {
          id: "provider-turn-active",
          runAttemptId: "attempt-active",
          status: "running",
        },
      ],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "provider-session",
        },
      ],
      providerSessions: [
        {
          id: "provider-session",
          status: "running",
          capabilities: capabilities({ queued: true, interrupt: true, restartSteer: true }),
        },
      ],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["first", "First"],
      ["later", "Later"],
    ]);
    expect(state.queuedRuns.map(({ attachments }) => attachments.map(({ id }) => id))).toEqual([
      ["attachment-first"],
      [],
    ]);
    expect(state.activeRun?.id).toBe("active");
    expect(state.canPromoteToSteer).toBe(true);
    expect(state.canSendNow).toBe(false);
  });

  it.each([
    ["a message before Stop", "Follow up", false, false],
    ["a message once Stop reaches the run", "Follow up", true, true],
  ] as const)("gates promoting %s", (_, text, stopped, blocked) => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "queued", ordinal: 2, status: "queued", userMessageId: "second" },
      ],
      messages: [
        { id: "first", text: "First" },
        { id: "second", text, attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        { id: "session", status: "running", capabilities: capabilities({ steer: true }) },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: stopped ? [{ runId: "active", type: "run_interrupt_request" }] : [],
    } as never);

    expect(state.canPromoteToSteer).toBe(true);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion }) => [run.id, stopBlocksPromotion]),
    ).toEqual([["queued", blocked]]);
  });

  it("marks queued runs that must start their own turn", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      turnItems: [],
      runs: [
        { id: "plain", status: "queued", userMessageId: "a", ordinal: 1 },
        { id: "fresh", status: "queued", userMessageId: "b", ordinal: 2, freshContext: true },
        { id: "result", status: "queued", userMessageId: "c", ordinal: 3, outputSchema: {} },
      ],
      messages: [
        { id: "a", text: "A" },
        { id: "b", text: "B" },
        { id: "c", text: "C" },
      ],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);

    expect(state.queuedRuns.map(({ run, startsOwnTurn }) => [run.id, startsOwnTurn])).toEqual([
      ["plain", false],
      ["fresh", true],
      ["result", true],
    ]);
  });

  it.each(["completed"])(
    "allows sending a held message after a %s turn without a live session",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        turnItems: [],
        runs: [
          { id: "previous", status, ordinal: 1 },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
        ],
        messages: [{ id: "message", text: "Send this" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);

      expect(state.canSendNow).toBe(true);
      expect(state.canPromoteToSteer).toBe(false);
      expect(state.isHeld).toBe(true);
    },
  );

  it.each(["running"])("does not offer send now while a turn is %s", (status) => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      turnItems: [],
      runs: [{ id: "active", status, ordinal: 1 }],
      messages: [],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);

    expect(state.canSendNow).toBe(false);
  });

  it("keeps held messages visible and clears the hold when they leave the queue", () => {
    for (const status of ["queued", "cancelled", "starting"] as const) {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        turnItems: [],
        runs: [{ id: "held", status, userMessageId: "message", ordinal: 1, queueHeld: true }],
        messages: [{ id: "message", text: "Saved message" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);
      expect(state.isHeld).toBe(status === "queued");
      expect(state.queuedRuns.map(({ text }) => text)).toEqual(
        status === "queued" ? ["Saved message"] : [],
      );
    }
  });

  it("hides automatic completion delivery from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      turnItems: [],
      runs: [
        {
          id: "provider-wake",
          status: "queued",
          userMessageId: "provider-wake",
          ordinal: 4,
          queuePosition: 3,
        },
        {
          id: "automatic",
          status: "queued",
          userMessageId: "message-automatic",
          ordinal: 2,
          queuePosition: 1,
        },
        {
          id: "visible",
          status: "queued",
          userMessageId: "message-visible",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        {
          id: "provider-wake",
          text: "Model-facing text",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
        },
        {
          id: "message-automatic",
          text: "A delegated task reached a terminal state.",
          delegatedCompletion: {
            generation: 1,
            parentRunId: "run:parent",
            taskIds: ["task:child"],
          },
        },
        { id: "message-visible", text: "Visible queued message" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["visible", "Visible queued message"],
    ]);
  });

  it("removes only the promoted head from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      turnItems: [],
      runs: [
        {
          id: "promoted",
          status: "starting",
          userMessageId: "message-promoted",
          providerThreadId: "provider-thread",
          ordinal: 2,
          queuePosition: null,
        },
        {
          id: "still-queued",
          status: "queued",
          userMessageId: "message-still-queued",
          providerThreadId: "provider-thread",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        { id: "message-promoted", text: "Run now" },
        { id: "message-still-queued", text: "Wait longer" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.activeRun?.id).toBe("promoted");
    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["still-queued", "Wait longer"],
    ]);
  });

  it.each(["preparing", "waiting"] as const)(
    "defers steering during setup and blocks it while waiting (%s)",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        turnItems: [],
        runs: [
          {
            id: "active",
            status,
            providerThreadId: "provider-thread",
            activeAttemptId: "attempt-active",
            ordinal: 1,
          },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
        ],
        messages: [{ id: "message", text: "Queued" }],
        providerTurns: [
          {
            id: "provider-turn-active",
            runAttemptId: "attempt-active",
            status: status === "waiting" ? "completed" : "starting",
          },
        ],
        providerThreads: [
          {
            id: "provider-thread",
            appThreadId: "thread",
            providerSessionId: "provider-session",
          },
        ],
        providerSessions: [
          {
            id: "provider-session",
            status: "running",
            capabilities: capabilities({ queued: true, steer: true }),
          },
        ],
      } as never);

      expect(state.canPromoteToSteer).toBe(status !== "waiting");
    },
  );

  it("allows native, portable, and capability-unknown exact-run forks", () => {
    const projectedItem = {
      item: { type: "assistant_message", runId: "run", status: "completed" },
    } as never;

    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ nativeFork: true }),
      }),
    ).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ portableFork: true }),
      }),
    ).toBe(true);
    expect(canForkProjectedAssistantItem({ projectedItem })).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem: {
          item: { type: "assistant_message", runId: "run", status: "running" },
        } as never,
      }),
    ).toBe(false);
  });

  it("restarts from a Claude message anywhere, and from others only at a turn that is not last", () => {
    const mode = (
      input: { driver?: string; nativeId?: string; runId?: string; visibility?: string },
      endsTurn = false,
      serverRestartsFromMessages = true,
    ) =>
      messageRestartMode({
        projectedItem: {
          visibility: input.visibility ?? "local",
          item: {
            type: "assistant_message",
            status: "completed",
            text: "Hi",
            runId: input.runId ?? "one",
            nativeItemRef: {
              driver: input.driver ?? "claudeAgent",
              nativeId: input.nativeId ?? "msg_1:text:0",
            },
          },
        } as never,
        runs: [
          { id: "one", ordinal: 1, status: "completed" },
          { id: "two", ordinal: 2, status: "completed" },
          { id: "gone", ordinal: 3, status: "rolled_back" },
        ] as never,
        endsTurn,
        serverRestartsFromMessages,
      });
    expect(mode({})).toBe("message");
    expect(mode({ runId: "two" }, true)).toBe("message");
    expect(mode({ nativeId: "b1f0c2ce-0000-4000-8000-000000000001" })).toBe("message");
    expect(mode({ nativeId: "assistant:run" })).toBeNull();
    expect(mode({ visibility: "inherited" }, true)).toBeNull();
    // An older server would keep the whole turn, so it only offers that.
    expect(mode({}, false, false)).toBeNull();
    expect(mode({}, true, false)).toBe("turn");
    expect(mode({ driver: "codex" })).toBeNull();
    expect(mode({ driver: "codex" }, true)).toBe("turn");
    expect(mode({ driver: "codex", runId: "two" }, true)).toBeNull();
  });

  it("merges the newest provider-finished run while checkpoint capture is pending", () => {
    const projection = {
      runs: [
        { id: "newest-queued", status: "queued", ordinal: 3 },
        { id: "older-completed", status: "completed", ordinal: 1 },
        { id: "newest-finished", status: "waiting", ordinal: 2 },
      ],
    } as never;

    expect(resolveLatestMergeBackRun(projection)?.id).toBe("newest-finished");
  });

  it.each(["running"] as const)(
    "does not merge older history while a newer run is %s",
    (status) => {
      const projection = {
        runs: [
          { id: "older-completed", status: "completed", ordinal: 1 },
          { id: "newer-active", status, ordinal: 2 },
        ],
      } as never;

      expect(resolveLatestMergeBackRun(projection)).toBeNull();
    },
  );

  it("resolves queued run reorder targets for move up and move down", () => {
    const a = RunId.make("run-a");
    const b = RunId.make("run-b");
    const c = RunId.make("run-c");
    const queued = [a, b, c].map((id) => ({ run: { id } }));
    const targets = (index: number) =>
      queuedRunMoves(queued, index).map((move) => move.beforeRunId);
    expect(targets(0)).toEqual([undefined, c]);
    expect(targets(1)).toEqual([a, null]);
    expect(targets(2)).toEqual([b, undefined]);
    expect(targets(-1)).toEqual([]);
    expect(queuedRunMoves(queued.slice(0, 1), 0)).toEqual([]);
  });
});

describe("commands that run as their own turn", () => {
  it("matches a bare /compact and nothing else", () => {
    expect(isCompactCommand(" /COMPACT ", [])).toBe(true);
    expect(isCompactCommand("/compact", [{}])).toBe(false);
    expect(isCompactCommand("/compact now", [])).toBe(false);
    expect(isCompactCommand("/logout", [])).toBe(false);
  });
});

describe("send all queued messages", () => {
  it("keeps queue order and leaves out messages that cannot join a steer", () => {
    const queued = [
      { text: "First", attachments: [] },
      { text: "/compact", attachments: [] },
      { text: "/goal ship it", attachments: [] },
      { text: "/compact", attachments: [{}] },
      { text: " /logout", attachments: [] },
      { text: "Second", attachments: [] },
    ];
    expect(getSendAllQueuedRuns(queued).map(({ text }) => text)).toEqual([
      "First",
      "/compact",
      "Second",
    ]);
    expect(getSendAllQueuedRuns(queued)[1]?.attachments).toHaveLength(1);
  });

  it("is offered while a turn takes messages and while nothing runs", () => {
    const queuedRuns = [
      { text: "a", attachments: [] },
      { text: "b", attachments: [] },
    ] as never;
    const last = RunId.make("run:last");
    const idle = {
      activeRun: null,
      latestRunId: last,
      queuedRuns,
      canSendNow: true,
      canPromoteToSteer: false,
      promoteSkipsCompaction: false,
    };
    const running = { ...idle, activeRun: { id: last } as never, canSendNow: false };
    expect(sendAllQueued(idle)).toEqual({ count: 2, targetRunId: last, steers: false });
    expect(sendAllQueued({ ...running, canPromoteToSteer: true })?.steers).toBe(true);
    expect(sendAllQueued(running)).toBeNull();
    expect(sendAllQueued({ ...idle, canSendNow: false })).toBeNull();
  });
});

describe("edit in new thread", () => {
  const loaded = { hasEarlierHistory: false };
  const row = (
    sourceThreadId: string,
    item: {
      readonly type: "user_message" | "assistant_message" | "reasoning";
      readonly id: string;
      readonly runId: string | null;
      readonly text?: string;
      readonly inputIntent?: string;
      readonly attachments?: ReadonlyArray<{ readonly name: string }>;
    },
  ) =>
    ({
      sourceThreadId,
      item: {
        ...item,
        messageId: item.id,
        text: item.text ?? "",
        attachments: item.attachments ?? [],
      },
    }) as never;

  it("forks at the end of the run that answered the previous message", () => {
    const rows = [
      row("parent", { type: "user_message", id: "u1", runId: "r1", inputIntent: "turn_start" }),
      row("parent", { type: "assistant_message", id: "a1", runId: "r1" }),
      row("fork", { type: "user_message", id: "u2", runId: "r2", inputIntent: "turn_start" }),
      row("fork", { type: "reasoning", id: "think", runId: "r2" }),
      row("fork", { type: "assistant_message", id: "a2", runId: "r2" }),
      row("fork", { type: "user_message", id: "u3", runId: "r3", inputIntent: "queued_turn" }),
    ];

    expect(planEditInNewThread(rows, "u3" as never, loaded)).toMatchObject({
      type: "fork",
      sourceThreadId: "fork",
      runId: "r2",
      message: { messageId: "u3" },
    });
    // An inherited answer forks the parent thread it came from.
    expect(planEditInNewThread(rows, "u2" as never, loaded)).toMatchObject({
      type: "fork",
      sourceThreadId: "parent",
      runId: "r1",
    });
  });

  it("starts empty with a transcript when no run precedes the message", () => {
    const rows = [
      row("t", { type: "user_message", id: "u1", runId: null, text: "Old question" }),
      row("t", { type: "assistant_message", id: "a1", runId: null, text: "Old answer" }),
      row("t", { type: "user_message", id: "u2", runId: null, inputIntent: "turn_start" }),
    ];

    const plan = planEditInNewThread(rows, "u2" as never, loaded);
    expect(plan?.type).toBe("fresh");
    expect(plan?.type === "fresh" ? plan.earlierMessages.map((item) => item.id) : []).toEqual([
      "u1",
      "a1",
    ]);
    expect(planEditInNewThread(rows.slice(0, 1), "u1" as never, loaded)).toMatchObject({
      type: "fresh",
      earlierMessages: [],
    });
    // A run may precede the loaded window; never drop that history silently.
    expect(planEditInNewThread(rows, "u2" as never, { hasEarlierHistory: true })).toEqual({
      type: "history_not_loaded",
    });
  });

  it("does not cut a steer out of the run it joined", () => {
    const rows = [
      row("t", { type: "user_message", id: "u1", runId: "r1", inputIntent: "turn_start" }),
      row("t", { type: "user_message", id: "s1", runId: "r1", inputIntent: "steer" }),
    ];

    expect(planEditInNewThread(rows, "s1" as never, loaded)).toBeNull();
    expect(planEditInNewThread(rows, "missing" as never, loaded)).toBeNull();
  });

  it("writes the transcript with context links reduced to their labels", () => {
    const transcript = buildEarlierConversationTranscript({
      title: "Parser",
      messages: [
        {
          type: "user_message",
          text: "Read [parser.ts](t3-context://v1/mention/ctx_1)",
          attachments: [{ name: "log.txt" }],
        },
        { type: "assistant_message", text: "Done." },
        { type: "assistant_message", text: "   " },
      ] as never,
    });

    expect(transcript).toContain('continues "Parser"');
    expect(transcript).toContain("## User\n\nRead parser.ts\n\n(Attached: log.txt)");
    expect(transcript).toContain("## Assistant\n\nDone.");
    expect(transcript.match(/## Assistant/g)).toHaveLength(1);
  });
});
