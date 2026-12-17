import type { ModelSelection, OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as CyberStopReactor from "./CyberStopReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";

const codex = { instanceId: "codex", model: "gpt-6.3-astra" } as unknown as ModelSelection;
const fable = {
  instanceId: "claudeAgent_tanoshii",
  model: "claude-fable-5-2",
} as unknown as ModelSelection;

const errorItem = (code: string | null, runId = "run:1") =>
  ({
    type: "turn-item.updated",
    threadId: "thread:a",
    payload: {
      type: "error",
      id: "item:err",
      runId,
      failure: {
        class: "provider_error",
        message: "This content was flagged for possible cybersecurity risk.",
        code,
        retryable: null,
      },
    },
  }) as unknown as OrchestrationV2DomainEvent;

const runEnded = (status: string, id = "run:1") =>
  ({
    type: "run.updated",
    threadId: "thread:a",
    payload: { id, status },
  }) as unknown as OrchestrationV2DomainEvent;

const harness = (input: {
  fallback: ModelSelection | null;
  latestRunId?: string;
  modelSelection?: ModelSelection;
}) => {
  const dispatched: Array<Record<string, unknown>> = [];
  const layer = CyberStopReactor.layer.pipe(
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadShell: () =>
          Effect.succeed({
            providerInstanceId: (input.modelSelection ?? codex).instanceId,
            modelSelection: input.modelSelection ?? codex,
            latestRunId: input.latestRunId ?? "run:1",
            archivedAt: null,
          } as never),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command as never);
            return { sequence: dispatched.length } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest({ cyberStopModelSelection: input.fallback } as never)),
  );
  const run = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    Effect.gen(function* () {
      const reactor = yield* CyberStopReactor.CyberStopReactor;
      for (const event of events) yield* reactor.handle(event);
      return dispatched;
    }).pipe(Effect.provide(layer));
  return run;
};

describe("CyberStopReactor", () => {
  it.effect("switches to the fallback and continues once the stopped run fails", () =>
    Effect.gen(function* () {
      const run = harness({ fallback: fable });
      const dispatched = yield* run([errorItem("cyberPolicy"), runEnded("failed")]);
      expect(dispatched.map((command) => command.type)).toEqual([
        "provider.switch",
        "message.dispatch",
      ]);
      expect(dispatched[0]?.modelSelection).toEqual(fable);
      expect(dispatched[1]?.text).toContain("now runs on claude-fable-5-2");
      expect(dispatched[1]?.commandId).toBe("server:cyber-stop:continue:item:err");
    }),
  );

  it.effect("leaves the thread stopped when no fallback is set", () =>
    Effect.gen(function* () {
      const run = harness({ fallback: null });
      expect(yield* run([errorItem("cyberPolicy"), runEnded("failed")])).toEqual([]);
    }),
  );

  it.effect("ignores other failures and runs that recovered", () =>
    Effect.gen(function* () {
      expect(
        yield* harness({ fallback: fable })([errorItem("rateLimited"), runEnded("failed")]),
      ).toEqual([]);
      expect(
        yield* harness({ fallback: fable })([errorItem("cyberPolicy"), runEnded("completed")]),
      ).toEqual([]);
    }),
  );

  it.effect("does nothing once a newer run started or the thread is already on the fallback", () =>
    Effect.gen(function* () {
      expect(
        yield* harness({ fallback: fable, latestRunId: "run:2" })([
          errorItem("cyberPolicy"),
          runEnded("failed"),
        ]),
      ).toEqual([]);
      expect(
        yield* harness({ fallback: fable, modelSelection: fable })([
          errorItem("cyberPolicy"),
          runEnded("failed"),
        ]),
      ).toEqual([]);
    }),
  );
});
