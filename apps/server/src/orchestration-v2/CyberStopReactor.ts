import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";

/** The failure code Codex reports when OpenAI's cyber safeguards stop a turn. */
export const CYBER_POLICY_FAILURE_CODE = "cyberPolicy";

/**
 * When OpenAI's cyber safeguards stop a Codex turn, the thread switches to the model set in
 * Settings as `cyberStopModelSelection` and is told to go on. With no model set, the thread stays
 * stopped as before.
 */
export class CyberStopReactor extends Context.Service<
  CyberStopReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/CyberStopReactor") {}

export interface CyberStop {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly itemId: TurnItemId;
  readonly message: string;
}

/** A cyber-policy error item names the run it stopped. */
export const cyberStopFor = (event: OrchestrationV2DomainEvent): CyberStop | null => {
  if (event.type !== "turn-item.updated") return null;
  const item = event.payload;
  if (item.type !== "error" || item.runId === null) return null;
  if (item.failure.code !== CYBER_POLICY_FAILURE_CODE) return null;
  return {
    threadId: event.threadId,
    runId: item.runId,
    itemId: item.id,
    message: item.failure.message,
  };
};

/**
 * Switch only while the stopped run is still the thread's latest and the thread is not already on
 * the fallback, so a later message, a manual switch, or a fallback that stops too never loops.
 */
export const shouldSwitch = (
  shell: Pick<OrchestrationV2ThreadShell, "latestRunId" | "modelSelection" | "archivedAt">,
  stop: Pick<CyberStop, "runId">,
  fallback: ModelSelection | null,
): fallback is ModelSelection =>
  fallback !== null &&
  shell.archivedAt === null &&
  shell.latestRunId === stop.runId &&
  !modelSelectionsEqual(shell.modelSelection, fallback);

export const continueText = (stop: Pick<CyberStop, "message">, to: ModelSelection) =>
  [
    `Codex stopped the last turn: "${stop.message}"`,
    `This thread now runs on ${to.model}. Continue where the last turn left off.`,
  ].join("\n\n");

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  // The error item lands before its run is marked failed; switching waits for the run to end.
  const pending = new Map<RunId, CyberStop>();
  const failedRuns = new Set<RunId>();

  const switchThread = Effect.fn("CyberStopReactor.switchThread")(function* (stop: CyberStop) {
    const fallback = (yield* settings.getSettings).cyberStopModelSelection;
    const shell = yield* engine.getThreadShell(stop.threadId);
    if (shell === null || !shouldSwitch(shell, stop, fallback)) return;
    yield* Effect.logInfo("switching a thread after a Codex cyber-policy stop", {
      threadId: stop.threadId,
      runId: stop.runId,
      to: fallback,
    });
    yield* engine.dispatch({
      type: modelSelectionCommandType(shell.providerInstanceId, fallback),
      commandId: CommandId.make(`server:cyber-stop:model:${stop.itemId}`),
      threadId: stop.threadId,
      modelSelection: fallback,
    });
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:cyber-stop:continue:${stop.itemId}`),
      messageId: MessageId.make(`cyber-stop:${stop.itemId}`),
      threadId: stop.threadId,
      text: continueText(stop, fallback),
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const settle = (runId: RunId) => {
    const stop = pending.get(runId);
    if (stop === undefined || !failedRuns.has(runId)) return Effect.void;
    pending.delete(runId);
    failedRuns.delete(runId);
    return switchThread(stop).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("switching a thread after a Codex cyber-policy stop failed", {
          threadId: stop.threadId,
          cause,
        }),
      ),
    );
  };

  const handle: CyberStopReactor["Service"]["handle"] = (event) => {
    const stop = cyberStopFor(event);
    if (stop !== null) {
      pending.set(stop.runId, stop);
      return settle(stop.runId);
    }
    if (event.type !== "run.updated") return Effect.void;
    const run = event.payload;
    if (run.status === "failed") {
      if (!pending.has(run.id)) return Effect.void;
      failedRuns.add(run.id);
      return settle(run.id);
    }
    // A run that ended any other way (retried, interrupted) is not a stop to act on.
    if (run.status === "completed" || run.status === "interrupted" || run.status === "cancelled") {
      pending.delete(run.id);
    }
    return Effect.void;
  };

  const start: CyberStopReactor["Service"]["start"] = Effect.fn("CyberStopReactor.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cyber-stop event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies CyberStopReactor["Service"];
});

export const layer = Layer.effect(CyberStopReactor, make);
