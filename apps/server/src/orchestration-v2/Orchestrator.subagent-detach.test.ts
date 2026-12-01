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
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "subagent-detach" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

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
        messageItem("item:native-answer", "assistant", "The race is in the cache warmup", 2),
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
    assert.include(
      ["resolved_portable", "consumed"],
      started.contextTransfers.find((transfer) => transfer.type === "fork")?.status,
    );
    assert.include(
      started.contextHandoffs[0]?.summaryText ?? "",
      "The race is in the cache warmup",
    );
  }).pipe(Effect.provide(layerTest)),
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
