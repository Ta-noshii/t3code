import { assert, describe, it } from "@effect/vitest";
import {
  ProviderSessionId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Checkpoint Rollback & Conversation Rewind", () => {
  const story = Story.make({ name: "checkpoint-rollback" });

  it.effect(
    "rolls back later completed runs, retires their plans and task lists, and keeps earlier plans active",
    () => {
      const t1 = Thread.ref("rollback-plans");
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-kept-tasks",
            kind: "todo_list",
            steps: [{ id: "step-1", text: "Kept step", status: "completed" }],
          }),
        ),
        Story.emit(Provider.assistantMessage(t1, "Turn 1 done")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-discarded-tasks",
            kind: "todo_list",
            steps: [{ id: "step-2", text: "Discarded step", status: "running" }],
          }),
        ),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-discarded-proposed",
            kind: "proposed_plan",
            markdown: "# Discarded plan",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        // Roll back to after turn 1 (ordinal 1) without touching workspace files.
        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        Story.succeed(Provider.rollbackThread),

        Story.runs(t1, ["completed", "rolled_back"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, string>(p.plans.map((plan) => [plan.id, plan.status]));
          assert.equal(byId.get("plan-kept-tasks"), "active");
          assert.equal(byId.get("plan-discarded-tasks"), "superseded");
          assert.equal(byId.get("plan-discarded-proposed"), "superseded");
        }),
      );
    },
  );

  it.effect("restarts from an agent message in the middle of a turn", () => {
    const t1 = Thread.ref("restart-from-message");
    const visible = (p: OrchestrationV2ThreadProjection) =>
      p.visibleTurnItems.flatMap(({ item }) =>
        item.type === "assistant_message" || item.type === "user_message" ? [item.text] : [],
      );
    return Story.make({
      name: "restart-from-message",
      providers: { claude: { driver: "claudeAgent" } },
    })(
      Story.runningTurn(t1, "turn 1"),
      Story.emit(Provider.assistantMessage(t1, "Looking", "msg_1:text:0")),
      Story.emit(
        Provider.plan(t1, {
          id: "plan-after-message",
          kind: "todo_list",
          steps: [{ id: "step-1", text: "Later step", status: "running" }],
        }),
      ),
      Story.emit(Provider.assistantMessage(t1, "Went wrong", "msg_2:text:0")),
      Story.emit(Provider.turnCompleted(t1)),

      // The message is in the latest turn, so no whole turn goes.
      Story.when(
        Thread.rollback(t1, 1, {
          restoreFiles: false,
          afterMessage: { says: "Looking", text: "Looking at the right file" },
        }),
      ),
      Story.call(Provider.rollbackThread, {
        threadId: t1,
        target: {
          type: "provider_turn",
          afterItem: { nativeItemId: "msg_1:text:0", text: "Looking at the right file" },
        },
      }),
      Story.succeed(Provider.rollbackThread),
      Story.runs(t1, ["completed", "rolled_back"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(visible(p), ["turn 1", "Looking at the right file"]);
        assert.equal(p.plans[0]?.status, "superseded");
        assert.include(
          p.messages.map((message) => message.text),
          "Looking at the right file",
        );
      }),

      Story.when(Thread.send(t1, "turn 2")),
      Story.turnStarts(t1, "turn 2"),
      Story.emit(Provider.assistantMessage(t1, "Done", "msg_3:text:0")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "rolled_back", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(visible(p), ["turn 1", "Looking at the right file", "turn 2", "Done"]);
      }),

      // Later turns go too, and what an earlier restart discarded stays gone.
      Story.when(
        Thread.rollback(t1, 1, {
          restoreFiles: false,
          afterMessage: { says: "Looking at the right file" },
        }),
      ),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),
      Story.runs(t1, ["completed", "rolled_back", "rolled_back"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(visible(p), ["turn 1", "Looking at the right file"]);
      }),
    );
  });

  it.effect("forgets context usage measured before a rewind to the thread start", () => {
    const t1 = Thread.ref("rollback-context-usage");
    return story(
      Story.runningTurn(t1, "measure context"),
      Story.emit(Provider.contextUsage(t1, { usedTokens: 42_000, maxTokens: 200_000 })),
      Story.emit(Provider.turnCompleted(t1)),

      Story.projection(t1, (p) => {
        assert.equal(p.providerThreads[0]?.contextUsage?.usedTokens, 42_000);
      }),

      // Rewind to ordinal 0 (thread start) clears measured context usage.
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),

      Story.runs(t1, ["rolled_back"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.providerThreads[0]?.contextUsage ?? null);
        assert.isEmpty(p.visibleTurnItems);
      }),
      Story.shell(t1, (shell) => {
        assert.isNull(shell.latestVisibleMessage);
        assert.deepEqual(shell.pendingBackgroundTasks ?? [], []);
      }),
    );
  });

  it.effect("resends an edited only message in a fresh session without an empty handoff", () => {
    const t1 = Thread.ref("rollback-edit-only-message");
    return Story.make({
      name: "rollback-edit-only-message",
      providers: { codex: { scriptResumeThread: true } },
    })(
      Story.runningTurn(t1, "one"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.emit(Provider.streamEnded(t1)),

      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),

      Story.when(Thread.send(t1, "two")),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("story-session"),
            providerThreadId,
          }),
      ),
      Story.turnStarts(t1, "two"),
      Story.projection(t1, ({ contextHandoffs, turnItems }) => {
        assert.isEmpty(contextHandoffs);
        assert.isFalse(turnItems.some((item) => item.type === "handoff"));
      }),
    );
  });

  it.effect(
    "rewinds repeatedly across completed and interrupted runs without double-counting discarded turns",
    () => {
      const t1 = Thread.ref("rollback-repeated");
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 3 (stopped)")),
        Story.turnStarts(t1, "turn 3 (stopped)"),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),

        // First rewind: drop turn 3 -> rolls back to turn 2 out of 3 active provider turns.
        Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, {
          threadId: t1,
          target: { type: "provider_turn", appRunOrdinal: 2 },
          turnCount: 3,
        }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["completed", "completed", "rolled_back"]),

        // Second rewind to ordinal 0: only 2 active turns remain (discarded turn 3 is not counted again).
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, {
          threadId: t1,
          target: { type: "thread_start", appRunOrdinal: 0 },
          turnCount: 2,
        }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["rolled_back", "rolled_back", "rolled_back"]),
        Story.events(t1, (events) => {
          const rewound = events
            .filter((event) => event.type === "run.updated")
            .filter((event) => event.payload.status === "rolled_back");
          assert.lengthOf(rewound, 3);
          for (const event of rewound) {
            assert.equal(event.nodeId, event.payload.rootNodeId);
          }
        }),
      );
    },
  );

  it.effect("rewinds to a run whose end checkpoint the next run's baseline replaced", () => {
    const t1 = Thread.ref("rollback-replaced-checkpoint");
    // Older captures overwrote a missing end checkpoint with an unattributed baseline.
    const replaced = (checkpoint: OrchestrationV2Checkpoint): OrchestrationV2Checkpoint =>
      checkpoint.ordinalWithinScope === 2
        ? { ...checkpoint, status: "missing", runId: null, appRunOrdinal: null }
        : checkpoint;
    const withReplaced = <A extends object>(records: A): A =>
      "checkpoints" in records && Array.isArray(records.checkpoints)
        ? { ...records, checkpoints: records.checkpoints.map(replaced) }
        : records;
    const replacedStory = Story.make({
      name: "checkpoint-replaced",
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          store.getThreadRecords(threadId, fields, filter).pipe(Effect.map(withReplaced)),
        getCheckpointRollbackContext: (threadId, input) =>
          store.getCheckpointRollbackContext(threadId, input).pipe(
            Effect.map((context) => ({
              ...context,
              checkpoint: context.checkpoint && replaced(context.checkpoint),
            })),
          ),
      }),
    });
    return replacedStory(
      Story.runningTurn(t1, "turn 1"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "turn 2")),
      Story.turnStarts(t1, "turn 2"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "turn 3")),
      Story.turnStarts(t1, "turn 3"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, {
        threadId: t1,
        target: { type: "provider_turn", appRunOrdinal: 2 },
        turnCount: 3,
      }),
      Story.succeed(Provider.rollbackThread),
      Story.runs(t1, ["completed", "completed", "rolled_back"]),
    );
  });

  it.effect("completes a side chat run with a missing checkpoint without snapshotting git", () => {
    const parent = Thread.ref("side-chat-parent");
    const side = Thread.ref("side-chat-child");
    return story(
      Story.runningTurn(parent, "parent turn"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "quick question")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.call(Provider.startTurn, { threadId: side, text: /quick question/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(side)),
      Story.emit(Provider.assistantMessage(side, "quick answer")),
      Story.emit(Provider.turnCompleted(side)),

      Story.runs(side, ["completed"]),
      Story.projection(side, (p) => {
        const run = p.runs[0];
        assert.isNotNull(run?.checkpointId ?? null);
        const checkpoint = p.checkpoints.find((cp) => cp.id === run?.checkpointId);
        assert.equal(checkpoint?.status, "missing");
      }),
    );
  });
});
