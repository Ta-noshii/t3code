/* oxlint-disable t3code/no-mock-soup-in-tests -- fork suite from before the rule */
// oxlint-disable effecttsgo/node-builtin-import -- test fixtures use real files and processes.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2AgentProgress,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { applyAgentProgressUpdate, summarizeAgentProgress } from "@t3tools/shared/agentProgress";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { HttpRouter, HttpServer } from "effect/http";
import * as NodeStream from "node:stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { runProgressCommand } from "./progressCli.ts";
import * as ProgressHttp from "./ProgressHttp.ts";

const ROOT = ThreadId.make("thread-root");
const CHILD = ThreadId.make("thread-child");

/**
 * Serves the real route on a loopback port. The registry knows one shell
 * token, for a delegated child of ROOT; the thread service applies updates
 * with the real merge rules.
 */
const withRoute = <A, E>(
  body: (input: {
    readonly cli: (args: Array<string>, token?: string) => Effect.Effect<CliResult>;
    readonly progress: Effect.Effect<OrchestrationV2AgentProgress | null | undefined>;
    readonly childProgress: Effect.Effect<OrchestrationV2AgentProgress | null | undefined>;
    readonly declareOnRoot: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly dispatchedTo: Effect.Effect<ReadonlyArray<ThreadId>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const progress = yield* Ref.make(new Map<ThreadId, OrchestrationV2AgentProgress | null>());
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [ROOT, McpToolAccessTestkit.liveThreadShell(ROOT)],
      [
        CHILD,
        {
          ...McpToolAccessTestkit.liveThreadShell(CHILD),
          lineage: { rootThreadId: ROOT, parentThreadId: ROOT, relationshipToParent: "subagent" },
        },
      ],
    ]);
    const layerFakes = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        resolveShell: (raw) =>
          Effect.succeed(
            raw === "shell-child"
              ? ({
                  thread: { threadId: CHILD, providerInstanceId: ProviderInstanceId.make("codex") },
                } as never)
              : undefined,
          ),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Ref.get(progress).pipe(
            Effect.map((byId) => {
              const shell = shells.get(threadId);
              return shell === undefined
                ? null
                : { ...shell, progressSummary: summarizeAgentProgress(byId.get(threadId)) };
            }),
          ),
        getThreadRecords: (threadId) =>
          Ref.get(progress).pipe(
            Effect.map(
              (byId) =>
                ({ thread: { id: threadId, progress: byId.get(threadId) ?? null } }) as never,
            ),
          ),
        dispatch: (command) =>
          Effect.gen(function* () {
            yield* Ref.update(commands, (recorded) => [...recorded, command]);
            if (command.type === "thread.progress.update") {
              const byId = yield* Ref.get(progress);
              const result = applyAgentProgressUpdate(
                byId.get(command.threadId),
                command.update,
                "2026-12-01T00:00:00.000Z",
              );
              if (result._tag === "applied") {
                yield* Ref.set(progress, new Map(byId).set(command.threadId, result.progress));
              }
            }
            return { sequence: 1, storedEvents: [] };
          }),
      }),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(ProgressHttp.layer, { disableListenLog: true }).pipe(
        Layer.provide(layerFakes),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const address = Context.get(services, HttpServer.HttpServer).address;
    assert.isTrue("port" in address);
    const url = "port" in address ? `http://127.0.0.1:${address.port}` : "";
    const cli = (args: Array<string>, token = "Bearer shell-child") =>
      Effect.promise(async () => {
        const stdout = new NodeStream.PassThrough();
        const stderr = new NodeStream.PassThrough();
        let out = "";
        let err = "";
        stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
        const stdin = new NodeStream.PassThrough();
        stdin.end();
        const exitCode = await runProgressCommand({
          args,
          env: { T3CODE_AGENT_SHELL_URL: url, T3CODE_AGENT_SHELL_AUTHORIZATION: token },
          stdin,
          stdout,
          stderr,
          intervalMs: 0,
        });
        return { exitCode, stdout: out, stderr: err };
      });
    return yield* body({
      cli,
      progress: Ref.get(progress).pipe(Effect.map((byId) => byId.get(ROOT))),
      childProgress: Ref.get(progress).pipe(Effect.map((byId) => byId.get(CHILD))),
      declareOnRoot: (ids) =>
        Ref.update(progress, (byId) => {
          const result = applyAgentProgressUpdate(
            byId.get(ROOT),
            { title: "Release", items: ids.map((id) => ({ id })) },
            "2026-12-01T00:00:00.000Z",
          );
          return result._tag === "applied" ? new Map(byId).set(ROOT, result.progress) : byId;
        }),
      dispatchedTo: Ref.get(commands).pipe(
        Effect.map((recorded) =>
          recorded.flatMap((command) => ("threadId" in command ? [command.threadId] : [])),
        ),
      ),
    });
  }).pipe(Effect.scoped);

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

it.effect("marks an item the orchestrating thread handed a delegated child on its tracker", () =>
  withRoute(({ cli, progress, childProgress, declareOnRoot, dispatchedTo }) =>
    Effect.gen(function* () {
      yield* declareOnRoot(["build"]);
      const set = yield* cli(["set", "build", "--label", "Build", "--count", "3/12"]);
      assert.deepEqual(set, {
        exitCode: 0,
        stdout: "0/1 finished, 0 running on the orchestrating thread.\n",
        stderr: "",
      });
      const ran = yield* cli([
        "run",
        "build",
        "--",
        process.execPath,
        "-e",
        "console.log('[12/12] linked')",
      ]);
      assert.deepEqual(ran, { exitCode: 0, stdout: "[12/12] linked\n", stderr: "" });
      assert.deepEqual((yield* progress)?.items, [
        { id: "build", label: "Build", status: "done", completed: 12, total: 12 },
      ]);
      assert.isNull((yield* childProgress) ?? null);
      assert.isTrue((yield* dispatchedTo).every((threadId) => threadId === ROOT));
    }),
  ),
);

it.effect("puts a delegated child's own item on the child's tracker", () =>
  withRoute(({ cli, progress, childProgress, dispatchedTo }) =>
    Effect.gen(function* () {
      const set = yield* cli(["set", "tests", "--count", "4/10"]);
      assert.deepEqual(set, { exitCode: 0, stdout: "0/1 finished, 0 running.\n", stderr: "" });
      assert.deepEqual((yield* childProgress)?.items, [
        { id: "tests", status: "pending", completed: 4, total: 10 },
      ]);
      assert.isNull((yield* progress) ?? null);
      assert.deepEqual(yield* dispatchedTo, [CHILD]);
    }),
  ),
);

it.effect("refuses a credential it did not issue and changes nothing", () =>
  withRoute(({ cli, dispatchedTo }) =>
    Effect.gen(function* () {
      const refused = yield* cli(["set", "build", "--status", "done"], `Bearer ${CHILD}`);
      assert.equal(refused.exitCode, 3);
      assert.include(refused.stderr, "no longer valid");
      assert.deepEqual(yield* dispatchedTo, []);
      // run still runs the command and keeps its exit code.
      const ran = yield* cli(
        ["run", "build", "--", process.execPath, "-e", "process.exitCode = 4"],
        "Bearer nope",
      );
      assert.equal(ran.exitCode, 4);
      assert.include(ran.stderr, "could not update the tracker");
      assert.deepEqual(yield* dispatchedTo, []);
    }),
  ),
);
