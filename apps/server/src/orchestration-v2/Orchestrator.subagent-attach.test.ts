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
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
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
      { name: "subagent-attach" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        ...(wrapProjectionStore ? { wrapProjectionStore } : {}),
      },
    ),
  );
const layerTest = makeTestLayer();

const createParent = (threadId: ThreadId, projectId = "project:detach", start = true) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make(projectId),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    if (!start) return undefined;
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
    return (yield* projections.getThreadProjection(threadId)).runs[0];
  });

const attach = (
  threadId: ThreadId,
  parentRun: {
    readonly threadId: ThreadId;
    readonly id: RunId;
    readonly rootNodeId: NodeId | null;
  },
  task?: string,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.subagent.attach",
      commandId: CommandId.make(`attach:${parentRun.threadId}:${threadId}:${task ?? "running"}`),
      threadId,
      parentThreadId: parentRun.threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      ...(task === undefined ? {} : { task }),
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    }),
  );

const detach = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.subagent.detach",
      commandId: CommandId.make(`detach:${threadId}`),
      threadId,
    }),
  );

const complete = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
      (candidate) => candidate.id === runId,
    )!;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:completed:${runId}`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTask(threadId, { sourceRunId: runId });
  });

const rejection = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => String((error as { cause?: unknown }).cause)),
  );

it.effect("attaches a running thread, reports its turn to the parent, and detaches again", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:attach-parent");
    const parentRun = (yield* createParent(parentThreadId))!;
    const childThreadId = ThreadId.make("thread:attach-child");
    const childRun = (yield* createParent(childThreadId))!;

    yield* attach(childThreadId, parentRun);

    const child = yield* projections.getThreadProjection(childThreadId);
    assert.deepEqual(child.thread.lineage, {
      parentThreadId,
      relationshipToParent: "subagent",
      rootThreadId: parentThreadId,
    });
    assert.isFalse(isListedThreadLineage(child.thread.lineage));
    const parent = yield* projections.getThreadProjection(parentThreadId);
    const task = parent.subagents.find((candidate) => candidate.childThreadId === childThreadId)!;
    assert.equal(task.status, "running");
    assert.equal(task.runId, parentRun.id);
    assert.deepEqual(child.thread.forkedFrom, { type: "node", nodeId: task.id });
    assert.isTrue(
      child.turnItems.some(
        (item) => item.type === "system_notice" && item.title === "Attached as a subagent",
      ),
    );

    yield* complete(childThreadId, childRun.id);
    const reported = (yield* projections.getThreadProjection(parentThreadId)).subagents.find(
      (candidate) => candidate.id === task.id,
    )!;
    assert.equal(reported.status, "completed");
    assert.isNotNull(reported.result);
    assert.include(["pending", "claimed", "delivered"], reported.completionDelivery?.state);

    yield* detach(childThreadId);
    const back = yield* projections.getThreadProjection(childThreadId);
    assert.isTrue(isListedThreadLineage(back.thread.lineage));
    assert.equal(back.thread.lineage.rootThreadId, childThreadId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("sends an idle thread its task and refuses one with nothing to report", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:attach-idle-parent");
    const parentRun = (yield* createParent(parentThreadId))!;
    const childThreadId = ThreadId.make("thread:attach-idle-child");
    yield* createParent(childThreadId, "project:detach", false);

    assert.include(yield* rejection(attach(childThreadId, parentRun)), "has no turn running");
    assert.isTrue(
      isListedThreadLineage((yield* projections.getThreadProjection(childThreadId)).thread.lineage),
    );

    yield* attach(childThreadId, parentRun, "Summarize the logs");
    const child = yield* projections.getThreadProjection(childThreadId);
    assert.isFalse(isListedThreadLineage(child.thread.lineage));
    const childRun = child.runs[0]!;
    const message = child.messages.find((candidate) => candidate.runId === childRun.id);
    assert.equal(message?.text, "Summarize the logs");

    yield* complete(childThreadId, childRun.id);
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents.find(
      (candidate) => candidate.childThreadId === childThreadId,
    )!;
    assert.equal(task.prompt, "Summarize the logs");
    assert.equal(task.status, "completed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses its own thread, another project, a subagent, and an ancestor", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:attach-refuse-parent");
    const parentRun = (yield* createParent(parentThreadId))!;

    assert.include(yield* rejection(attach(parentThreadId, parentRun)), "its own subagent");

    const elsewhere = ThreadId.make("thread:attach-elsewhere");
    yield* createParent(elsewhere, "project:other");
    assert.include(yield* rejection(attach(elsewhere, parentRun)), "another project");

    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("attach-refuse-delegate"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const delegated = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = delegated.childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    assert.include(yield* rejection(attach(childThreadId, parentRun)), "already inside");
    // The parent's own subagent cannot take the parent in.
    assert.include(
      yield* rejection(attach(parentThreadId, { ...childRun, threadId: childThreadId })),
      "ancestor",
    );
    assert.isTrue(
      isListedThreadLineage(
        (yield* projections.getThreadProjection(parentThreadId)).thread.lineage,
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);
