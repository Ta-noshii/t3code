import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  isListedThreadLineage,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayer = (
  wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "subagent-detach" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        ...(wrapProjectionStore ? { wrapProjectionStore } : {}),
      },
    ),
  );
const layerTest = makeTestLayer();

const isSubagentOfParent = (lineage: { readonly relationshipToParent: string | null }) =>
  lineage.relationshipToParent === "subagent";

const createParent = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:detach"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: "Delegate the research",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    return (yield* projections.getThreadProjection(threadId)).runs[0]!;
  });

const delegate = (
  parentThreadId: ThreadId,
  completionWake: "always" | "settled_only" = "always",
  runtimeMode: "full-access" | "approval-required" = "full-access",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentRun = yield* createParent(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${parentThreadId}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake,
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    return { parentRun, task, childThreadId, childRun };
  });

const detach = (threadId: ThreadId, commandId = `detach:${threadId}`) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.subagent.detach",
      commandId: CommandId.make(commandId),
      threadId,
    }),
  );

it.effect("moves a delegated child out from under its parent while its turn runs", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:detach-parent");
    const parentRun = yield* createParent(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-detach"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    const parentMessagesBefore = (yield* projections.getThreadProjection(parentThreadId)).messages
      .length;

    yield* orchestrator.dispatch({
      type: "thread.subagent.detach",
      commandId: CommandId.make("detach-child"),
      threadId: childThreadId,
    });

    const child = yield* projections.getThreadProjection(childThreadId);
    assert.deepEqual(child.thread.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: childThreadId,
    });
    assert.isTrue(isListedThreadLineage(child.thread.lineage));
    assert.isNull(child.thread.forkedFrom);
    // The child's turn keeps running; it just reports nowhere.
    assert.equal(child.runs.find((run) => run.id === childRun.id)?.status, childRun.status);
    const childNotice = child.turnItems.find((item) => item.type === "system_notice");
    assert.include(
      childNotice?.type === "system_notice" ? childNotice.message : "",
      "no longer reports",
    );

    const parent = yield* projections.getThreadProjection(parentThreadId);
    const settled = parent.subagents.find((candidate) => candidate.id === task.id)!;
    assert.equal(settled.status, "completed");
    assert.include(settled.result, "Moved to its own thread");
    assert.equal(settled.completionDelivery?.state, "disposed");
    assert.equal(parent.nodes.find((node) => node.id === task.id)?.status, "completed");
    const card = parent.turnItems.find(
      (item) => item.type === "subagent" && item.subagentId === task.id,
    );
    assert.equal(card?.type === "subagent" ? card.result : null, settled.result);
    assert.isTrue(parent.turnItems.some((item) => item.type === "system_notice"));

    // The child's finished turn no longer reaches the parent.
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:detached-child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
    const after = yield* projections.getThreadProjection(parentThreadId);
    assert.equal(after.messages.length, parentMessagesBefore);
    assert.equal(
      after.subagents.find((candidate) => candidate.id === task.id)?.result,
      settled.result,
    );
    assert.isFalse(
      after.contextTransfers.some(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourceThreadId === childThreadId,
      ),
    );

    const again = yield* orchestrator
      .dispatch({
        type: "thread.subagent.detach",
        commandId: CommandId.make("detach-child-again"),
        threadId: childThreadId,
      })
      .pipe(Effect.flip);
    assert.include(String((again as { cause?: unknown }).cause), "is not a subagent");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("forks a provider's own subagent into a standalone thread from its transcript", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:native-parent");
    yield* createParent(parentThreadId);
    const parent = yield* projections.getThreadProjection(parentThreadId);
    const childThreadId = ThreadId.make("thread:native-child");
    const rootNodeId = NodeId.make("node:native-child-root");
    const now = yield* DateTime.now;
    const messageItem = (id: string, role: "user" | "assistant", text: string, ordinal: number) => {
      const base = {
        id: TurnItemId.make(id),
        threadId: childThreadId,
        runId: null,
        nodeId: rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(id),
        text,
      };
      return {
        id: EventId.make(`event:${id}`),
        type: "turn-item.updated" as const,
        threadId: childThreadId,
        occurredAt: now,
        payload:
          role === "user"
            ? {
                ...base,
                type: "user_message" as const,
                createdBy: "agent" as const,
                creationSource: "provider" as const,
                inputIntent: "turn_start" as const,
                attachments: [],
              }
            : { ...base, type: "assistant_message" as const, streaming: false },
      };
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:native-child"),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...parent.thread,
            id: childThreadId,
            title: "Native research",
            createdBy: "agent",
            creationSource: "provider",
            activeProviderThreadId: null,
            lineage: {
              parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: parent.thread.lineage.rootThreadId,
            },
            forkedFrom: { type: "node", nodeId: NodeId.make("node:native-task") },
            createdAt: now,
            updatedAt: now,
          },
        },
        messageItem("item:native-prompt", "user", "Find the flaky test", 1),
        {
          id: EventId.make("event:item:native-command"),
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:native-command"),
            threadId: childThreadId,
            runId: null,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "pnpm test cache",
            output: "FAIL cache.test.ts: warmup raced the first read",
            exitCode: 1,
          },
        },
        messageItem("item:native-answer", "assistant", "The race is in the cache warmup", 3),
        {
          id: EventId.make("event:item:native-watch"),
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:native-watch"),
            threadId: childThreadId,
            runId: null,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            status: "running",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "command_execution",
            input: "pnpm test --watch",
          },
        },
      ],
    });

    const refused = yield* orchestrator
      .dispatch({
        type: "thread.subagent.detach",
        commandId: CommandId.make("detach-native"),
        threadId: childThreadId,
      })
      .pipe(Effect.flip);
    assert.include(String((refused as { cause?: unknown }).cause), "fork it");

    const targetThreadId = ThreadId.make("thread:native-standalone");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork-native"),
      sourceThreadId: childThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      standalone: true,
      title: "Native research",
      createdBy: "user",
      creationSource: "web",
    });
    const fork = yield* projections.getThreadProjection(targetThreadId);
    assert.deepEqual(fork.thread.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: targetThreadId,
    });
    assert.equal(fork.thread.creationSource, "web");
    // A copy of the still-running watch would never finish.
    assert.deepEqual(
      fork.turnItems.flatMap((item) => (item.type === "command_execution" ? [item.input] : [])),
      ["pnpm test cache"],
    );
    assert.deepEqual(
      fork.messages.map((message) => [message.role, message.text]),
      [
        ["user", "Find the flaky test"],
        ["assistant", "The race is in the cache warmup"],
      ],
    );

    // The fork owns its copy, so deleting the source before the first message loses nothing.
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-native-parent"),
      threadId: parentThreadId,
    });
    assert.isNotNull((yield* projections.getThreadProjection(childThreadId)).thread.deletedAt);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("continue-native"),
      threadId: targetThreadId,
      messageId: MessageId.make("message:continue-native"),
      text: "Fix it",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const started = yield* projections.getThreadProjection(targetThreadId);
    const summary = started.contextHandoffs[0]?.summaryText ?? "";
    assert.include(summary, "The race is in the cache warmup");
    assert.include(summary, "warmup raced the first read");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps run-less forks to a provider's own subagent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sourceThreadId = ThreadId.make("thread:empty-source");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-empty-source"),
      threadId: sourceThreadId,
      projectId: ProjectId.make("project:detach"),
      title: "Empty",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const failure = yield* orchestrator
      .dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork-empty-source"),
        sourceThreadId,
        targetThreadId: ThreadId.make("thread:empty-fork"),
        sourcePoint: { type: "latest_stable" },
        standalone: true,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.flip);
    assert.include(String((failure as { cause?: unknown }).cause), "No stable source run");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("takes the moved thread's own subagents along and out of the old family", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:family-parent");
    const { childThreadId } = yield* delegate(parentThreadId);
    const child = yield* projections.getThreadProjection(childThreadId);
    const grandchildId = ThreadId.make("thread:family-grandchild");
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:family-grandchild"),
          type: "thread.created",
          threadId: grandchildId,
          occurredAt: now,
          payload: {
            ...child.thread,
            id: grandchildId,
            creationSource: "provider",
            lineage: {
              parentThreadId: childThreadId,
              relationshipToParent: "subagent",
              rootThreadId: child.thread.lineage.rootThreadId,
            },
            forkedFrom: { type: "node", nodeId: NodeId.make("node:family-task") },
          },
        },
      ],
    });

    yield* detach(childThreadId);
    assert.equal(
      (yield* projections.getThreadProjection(grandchildId)).thread.lineage.rootThreadId,
      childThreadId,
    );

    // The old parent's delete leaves the moved family alone; the moved thread's takes its own.
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-family-parent"),
      threadId: parentThreadId,
    });
    assert.isNull((yield* projections.getThreadProjection(childThreadId)).thread.deletedAt);
    assert.isNull((yield* projections.getThreadProjection(grandchildId)).thread.deletedAt);
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-family-child"),
      threadId: childThreadId,
    });
    assert.isNotNull((yield* projections.getThreadProjection(grandchildId)).thread.deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("takes along a subagent that joins the family while detach waits for its locks", () =>
  Effect.gen(function* () {
    const familyRead = yield* Deferred.make<void>();
    const releaseRead = yield* Deferred.make<void>();
    let watched: ThreadId | undefined;
    const testLayer = makeTestLayer((store) => ({
      ...store,
      listLiveNestedThreads: (threadId) =>
        store.listLiveNestedThreads(threadId).pipe(
          Effect.tap(() => {
            if (threadId !== watched) return Effect.void;
            watched = undefined;
            return Deferred.succeed(familyRead, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRead)),
            );
          }),
        ),
    }));
    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("thread:late-family-parent");
      const { childThreadId } = yield* delegate(parentThreadId);
      const child = yield* projections.getThreadProjection(childThreadId);
      const now = yield* DateTime.now;
      const nativeChild = (id: ThreadId, parentId: ThreadId) =>
        ({
          id: EventId.make(`event:${id}`),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: {
            ...child.thread,
            id,
            creationSource: "provider",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: child.thread.lineage.rootThreadId,
            },
            forkedFrom: { type: "node", nodeId: NodeId.make(`node:${id}`) },
          },
        }) satisfies OrchestrationV2DomainEvent;
      const grandchildId = ThreadId.make("thread:late-family-grandchild");
      const lateId = ThreadId.make("thread:late-family-late");
      yield* eventSink.write({ events: [nativeChild(grandchildId, childThreadId)] });

      watched = childThreadId;
      const detaching = yield* detach(childThreadId).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(familyRead);
      // Joins after detach read the family, before it holds the grandchild's lock.
      yield* eventSink.write({ events: [nativeChild(lateId, grandchildId)] });
      yield* Deferred.succeed(releaseRead, undefined);
      yield* Fiber.join(detaching);

      assert.equal(
        (yield* projections.getThreadProjection(lateId)).thread.lineage.rootThreadId,
        childThreadId,
      );
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("a Stop meant for the old parent's subagent leaves the moved thread running", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:stop-parent");
    const { childThreadId, childRun } = yield* delegate(parentThreadId);
    yield* detach(childThreadId);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-moved-child"),
      threadId: childThreadId,
      stopDelegatedTasks: false,
      onlyIfSubagentOf: parentThreadId,
    });
    const child = yield* projections.getThreadRecords(childThreadId, ["runs"]);
    assert.equal(child.runs.find((run) => run.id === childRun.id)?.status, childRun.status);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves the notice on the running turn behind three queued messages", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:queued-parent");
    const { childThreadId, childRun } = yield* delegate(parentThreadId);
    for (const index of [1, 2, 3]) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`queue-child-${index}`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:queue-child-${index}`),
        text: `Also check source ${index}`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const queued = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.filter(
      (run) => run.status === "queued",
    );
    assert.lengthOf(queued, 3);
    yield* detach(childThreadId);
    const notice = (yield* projections.getThreadProjection(childThreadId)).turnItems.find(
      (item) => item.type === "system_notice",
    );
    assert.equal(notice?.runId, childRun.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("disposes a result the child finished before it moved", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:owed-parent");
    const { task, childThreadId, childRun } = yield* delegate(parentThreadId);
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:owed-child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
    const owed = (yield* projections.getThreadProjection(parentThreadId)).subagents.find(
      (candidate) => candidate.id === task.id,
    )!;
    assert.include(["pending", "claimed"], owed.completionDelivery?.state);

    yield* detach(childThreadId);
    const parent = yield* projections.getThreadProjection(parentThreadId);
    const settled = parent.subagents.find((candidate) => candidate.id === task.id)!;
    assert.equal(settled.completionDelivery?.state, "disposed");
    assert.equal(settled.result, owed.result);
    assert.isFalse(parent.runs.some((run) => run.status === "queued"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a failed detach leaves a result the parent is still owed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:failed-detach-parent");
    const { task, childThreadId, childRun } = yield* delegate(parentThreadId);
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:failed-detach-child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
    const owed = (yield* projections.getThreadProjection(parentThreadId)).subagents.find(
      (candidate) => candidate.id === task.id,
    )!;
    // A command id another thread already used makes the whole command fail.
    yield* detach(childThreadId, `create:${parentThreadId}`).pipe(Effect.flip);
    const after = yield* projections.getThreadProjection(parentThreadId);
    assert.deepEqual(
      after.subagents.find((candidate) => candidate.id === task.id)?.completionDelivery,
      owed.completionDelivery,
    );
    assert.isTrue(
      isSubagentOfParent((yield* projections.getThreadProjection(childThreadId)).thread.lineage),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a detach when the parent runs above the caller's mode", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:guarded-parent");
    const { childThreadId } = yield* delegate(parentThreadId, "always", "approval-required");
    const refused = yield* detach(childThreadId).pipe(
      Effect.provideService(DispatchModeLimit, {
        runtimeMode: "approval-required",
        interactionMode: "default",
      }),
      Effect.flip,
    );
    assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
    assert.equal(
      (yield* projections.getThreadProjection(childThreadId)).thread.lineage.parentThreadId,
      parentThreadId,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels a question wake the parent still holds for the moved thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const parentThreadId = ThreadId.make("thread:question-parent");
    const { task, childThreadId, childRun } = yield* delegate(parentThreadId);
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:moved-question"),
      type: "runtime-request.updated",
      threadId: childThreadId,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:moved-question"),
        nodeId: childRun.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [question] });
    yield* reactor.handle(question);
    const wake = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) => run.status === "queued",
    );
    assert.isDefined(wake);

    yield* detach(childThreadId);
    const settled = (yield* projections.getThreadProjection(parentThreadId)).subagents.find(
      (candidate) => candidate.id === task.id,
    )!;
    yield* reactor.handle({
      id: EventId.make("event:moved-task-settled"),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: settled,
    });
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === wake!.id,
      )?.status,
      "cancelled",
    );
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("refuses to detach a top-level thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:top-level");
    yield* createParent(threadId);
    const failure = yield* orchestrator
      .dispatch({
        type: "thread.subagent.detach",
        commandId: CommandId.make("detach-top-level"),
        threadId,
      })
      .pipe(Effect.flip);
    assert.include(String((failure as { cause?: unknown }).cause), "is not a subagent");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("detaches and stops a child whose parent turn was rewound, not a kept turn's", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const release = ThreadManagementService.makeReleaseRolledBackChildren(orchestrator);
    const rewound = yield* delegate(ThreadId.make("thread:rewound-parent"));
    const kept = yield* delegate(ThreadId.make("thread:kept-parent"));
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:rewound-parent-run"),
          type: "run.updated",
          threadId: rewound.parentRun.threadId,
          runId: rewound.parentRun.id,
          occurredAt: now,
          payload: { ...rewound.parentRun, status: "rolled_back", completedAt: now },
        },
      ],
    });

    for (const { parentRun } of [rewound, kept]) {
      yield* release({
        threadId: parentRun.threadId,
        commandId: CommandId.make(`rewind:${parentRun.threadId}`),
      });
    }

    const child = yield* projections.getThreadProjection(rewound.childThreadId);
    assert.isTrue(isListedThreadLineage(child.thread.lineage));
    assert.notEqual(
      child.runs.find((run) => run.id === rewound.childRun.id)?.status,
      rewound.childRun.status,
    );
    const parent = yield* projections.getThreadProjection(rewound.parentRun.threadId);
    const task = parent.subagents.find((candidate) => candidate.id === rewound.task.id)!;
    assert.include(task.result, "Moved to its own thread");
    assert.equal(task.completionDelivery?.state, "disposed");

    const keptChild = yield* projections.getThreadProjection(kept.childThreadId);
    assert.isTrue(isSubagentOfParent(keptChild.thread.lineage));
    assert.equal(
      keptChild.runs.find((run) => run.id === kept.childRun.id)?.status,
      kept.childRun.status,
    );
  }).pipe(Effect.provide(layerTest)),
);
