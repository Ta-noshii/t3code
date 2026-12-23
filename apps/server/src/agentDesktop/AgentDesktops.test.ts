import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AgentDesktopHost from "./AgentDesktopHost.ts";
import * as AgentDesktopHttp from "./AgentDesktopHttp.ts";
import * as AgentDesktops from "./AgentDesktops.ts";
import { encodeAvccChunk, makeFlvVideoParser } from "./flvVideo.ts";
import * as RustudioSlots from "./RustudioSlots.ts";

const entry = (name: string, thread: string | null = null): AgentDesktopHost.AgentDesktopEntry => ({
  name,
  socket: "wayland-2",
  instance: "instance",
  createdAt: 1_000,
  thread,
  threadTitle: "Title from the tool",
  threadProject: "Project",
  apps: [{ className: "chromium", title: "Docs" }],
});

const FLV_HEADER = Uint8Array.from([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]);

/** One FLV video tag carrying an AVC packet, followed by its PreviousTagSize. */
const flvVideoTag = (frameType: 1 | 2, packetType: 0 | 1, payload: ReadonlyArray<number>) => {
  const data = [(frameType << 4) | 7, packetType, 0, 0, 0, ...payload];
  const tag = [9, 0, 0, data.length, 0, 0, 0, 0, 0, 0, 0, ...data];
  return Uint8Array.from([...tag, 0, 0, 0, tag.length]);
};
const description = flvVideoTag(1, 0, [1, 0x64, 0, 0x28]);
const keyframe = flvVideoTag(1, 1, [0, 0, 0, 1, 0x65]);
const delta = flvVideoTag(2, 1, [0, 0, 0, 1, 0x41]);
const tagOf = (framed: Uint8Array) => framed[4];

describe("parseAgentDesktopList", () => {
  it.effect("keeps well-formed desktops and normalizes the tool's fields", () =>
    Effect.gen(function* () {
      const desktops = yield* AgentDesktopHost.parseAgentDesktopList(
        JSON.stringify([
          {
            name: "pbf-studio",
            workspace: "agent-pbf-studio",
            instance: "abc",
            socket: "wayland-2",
            pid: 1,
            created: 1700000000,
            thread: "",
            windows: ["Studio"],
            apps: [{ class: "studio", initialClass: "studio", title: "Studio" }],
            threadTitle: "",
            threadProject: "",
          },
          { name: "bad name", instance: "x", socket: "wayland-3" },
          { name: "odd-socket", instance: "x", socket: "../../tmp/socket" },
        ]),
      );
      expect(desktops).toEqual([
        {
          name: "pbf-studio",
          socket: "wayland-2",
          instance: "abc",
          createdAt: 1700000000_000,
          thread: null,
          threadTitle: "",
          threadProject: "",
          apps: [{ className: "studio", title: "Studio" }],
        },
      ]);
    }),
  );
});

describe("parseRustudioList", () => {
  it.effect("lists running slots under their own names and drops malformed ones", () =>
    Effect.gen(function* () {
      const generation = "0123456789abcdef";
      const slots = yield* RustudioSlots.parseRustudioList(
        JSON.stringify([
          {
            name: "shiny4-1",
            generation,
            created: 1700000000,
            thread: "root-thread",
            threadTitle: "Shiny",
            players: 2,
            parentThread: "ignored",
          },
          { name: "bare", generation },
          { name: "--slot", generation },
          { name: "old", generation: "not-hex" },
        ]),
      );
      expect(slots).toEqual([
        {
          name: "rustudio.shiny4-1",
          socket: "",
          instance: "",
          rustudio: { name: "shiny4-1", generation },
          createdAt: 1700000000_000,
          thread: "root-thread",
          threadTitle: "Shiny",
          threadProject: "",
          apps: [{ className: "rustudio", title: "Rustudio (2 players)" }],
        },
        expect.objectContaining({
          name: "rustudio.bare",
          thread: null,
          apps: [{ className: "rustudio", title: "Rustudio" }],
        }),
      ]);
    }),
  );
});

describe("FLV video parser", () => {
  it("splits FLV tags that arrive in arbitrary pieces into AVCC chunks", () => {
    const parser = makeFlvVideoParser();
    const bytes = Uint8Array.from([...FLV_HEADER, ...description, ...keyframe, ...delta]);
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 7) {
      chunks.push(...(parser.push(bytes.subarray(offset, offset + 7)) ?? []));
    }
    expect(chunks.map((chunk) => [chunk.type, [...chunk.payload]])).toEqual([
      ["description", [1, 0x64, 0, 0x28]],
      ["keyframe", [0, 0, 0, 1, 0x65]],
      ["delta", [0, 0, 0, 1, 0x41]],
    ]);
    expect([...encodeAvccChunk(chunks[1]!)]).toEqual([0, 0, 0, 6, 2, 0, 0, 0, 1, 0x65]);
  });

  it("reports output that is not FLV", () => {
    expect(makeFlvVideoParser().push(new Uint8Array(32))).toBeNull();
  });
});

const makeHost = (input: {
  readonly entries: ReadonlyArray<AgentDesktopHost.AgentDesktopEntry> | null;
  readonly video?: Stream.Stream<Uint8Array>;
  readonly stills?: { count: number };
}) =>
  AgentDesktopHost.AgentDesktopHost.of({
    list: Effect.succeed(input.entries),
    still: () =>
      Effect.sync(() => {
        if (input.stills) input.stills.count += 1;
        return Uint8Array.from([0xff, 0xd8]);
      }),
    video: () => input.video ?? Stream.empty,
  });

const shells = {
  "sub-thread": {
    title: "Subagent",
    lineage: { parentThreadId: "root-thread", relationshipToParent: "subagent" },
  },
  "root-thread": {
    title: "Root",
    lineage: { parentThreadId: null, relationshipToParent: null },
  },
} as const;

const serviceLayer = (host: AgentDesktopHost.AgentDesktopHost["Service"]) =>
  AgentDesktops.layer.pipe(
    Layer.provide(Layer.succeed(AgentDesktopHost.AgentDesktopHost, host)),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId) =>
          Effect.succeed((shells[threadId as keyof typeof shells] ?? null) as never),
      }),
    ),
  );

const PROBE_OK = {
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
};

/** A host whose encoder probe runs `probe` and whose encoder spawns only count. */
function hostWithProbe(probe: ProcessRunner.ProcessRunner["Service"]["run"]) {
  const counts = { spawns: 0, codec: "" };
  const spawner = ChildProcessSpawner.make((command) => {
    counts.spawns += 1;
    const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
    counts.codec = args[args.indexOf("-c:v") + 1] ?? "";
    return Effect.die("this test runs no encoder");
  });
  const layer = AgentDesktopHost.layer.pipe(
    Layer.provide(
      Layer.succeed(ProcessRunner.ProcessRunner, ProcessRunner.ProcessRunner.of({ run: probe })),
    ),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  );
  return { counts, layer };
}

describe("AgentDesktopHost", () => {
  const desktop = entry("one", "root-thread");
  const profile = AgentDesktopHost.videoProfile("low");

  it.effect("probes the encoder once, even when the first viewer leaves mid-probe", () => {
    let probes = 0;
    const { counts, layer } = hostWithProbe(() =>
      Effect.sync(() => {
        probes += 1;
      }).pipe(Effect.andThen(Effect.sleep("2 seconds")), Effect.as(PROBE_OK)),
    );
    return Effect.gen(function* () {
      const host = yield* AgentDesktopHost.AgentDesktopHost;
      const first = yield* Stream.runDrain(host.video(desktop, profile)).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(first);
      const second = yield* Stream.runDrain(host.video(desktop, profile)).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(probes).toBe(1);
      yield* Fiber.join(second);
      expect(counts.spawns).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("starts x264 at the probe deadline when a killed probe never exits", () => {
    const cleanup = Deferred.makeUnsafe<void>();
    const { counts, layer } = hostWithProbe(() =>
      Effect.never.pipe(Effect.onInterrupt(() => Deferred.await(cleanup))),
    );
    return Effect.gen(function* () {
      const host = yield* AgentDesktopHost.AgentDesktopHost;
      const viewer = yield* Stream.runDrain(host.video(desktop, profile)).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* TestClock.adjust("3 seconds");
      expect(counts.spawns).toBe(0);
      yield* TestClock.adjust("1 second");
      expect(counts.spawns).toBe(1);
      expect(counts.codec).toBe("libx264");
      yield* Fiber.interrupt(viewer);
    }).pipe(Effect.ensuring(Deferred.succeed(cleanup, undefined)), Effect.provide(layer));
  });
});

describe("AgentDesktopHost.list", () => {
  const desktops = JSON.stringify([{ name: "one", instance: "abc", socket: "wayland-2" }]);
  const slots = JSON.stringify([{ name: "slot", generation: "0123456789abcdef" }]);
  const answer = (stdout: string, code = 0) =>
    Effect.succeed({ ...PROBE_OK, stdout, code: ChildProcessSpawner.ExitCode(code) });
  type Run = ReturnType<ProcessRunner.ProcessRunner["Service"]["run"]>;
  const missing = (command: string): Run =>
    Effect.fail(
      new ProcessRunner.ProcessSpawnError({ command, argumentCount: 2, cause: "ENOENT" }),
    );
  const late = (command: string): Run =>
    Effect.fail(
      new ProcessRunner.ProcessTimeoutError({ command, argumentCount: 2, timeoutMs: 3_000 }),
    );
  const names = (run: (command: string) => Run) =>
    Effect.gen(function* () {
      const host = yield* AgentDesktopHost.AgentDesktopHost;
      return (yield* host.list)?.map((entry) => entry.name) ?? null;
    }).pipe(
      Effect.provide(hostWithProbe((input) => run(input.command)).layer),
      Effect.provideService(HostProcess.Platform, "linux"),
    );

  it.effect("lists Rustudio playtests after the desktops", () =>
    Effect.gen(function* () {
      expect(
        yield* names((command) => answer(command === "pbf-rustudio" ? slots : desktops)),
      ).toEqual(["one", "rustudio.slot"]);
    }),
  );

  it.effect("needs only one of the two tools", () =>
    Effect.gen(function* () {
      expect(
        yield* names((command) => (command === "pbf-rustudio" ? answer(slots) : missing(command))),
      ).toEqual(["rustudio.slot"]);
      expect(yield* names(missing)).toBeNull();
    }),
  );

  it.effect("keeps the desktops when Rustudio cannot list", () =>
    Effect.gen(function* () {
      for (const broken of [answer("", 2), answer("not json"), missing("pbf-rustudio")]) {
        expect(
          yield* names((command) => (command === "pbf-rustudio" ? broken : answer(desktops))),
        ).toEqual(["one"]);
      }
    }),
  );

  it.effect("keeps the last playtests while a busy machine answers late", () => {
    let calls = 0;
    const { layer } = hostWithProbe(({ command }) =>
      Effect.suspend(() => {
        if (command !== "pbf-rustudio") return answer(desktops);
        calls += 1;
        return calls === 1 ? answer(slots) : late(command);
      }),
    );
    return Effect.gen(function* () {
      const host = yield* AgentDesktopHost.AgentDesktopHost;
      yield* host.list;
      expect((yield* host.list)?.map((entry) => entry.name)).toEqual(["one", "rustudio.slot"]);
      expect(calls).toBe(2);
    }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));
  });
});

describe("AgentDesktops", () => {
  it.effect("lists desktops with the threads they run under", () =>
    Effect.gen(function* () {
      const desktops = yield* AgentDesktops.AgentDesktops;
      const state = yield* Stream.runHead(desktops.changes);
      expect(state._tag === "Some" && state.value).toEqual({
        supported: true,
        desktops: [
          {
            name: "one",
            threadId: "sub-thread",
            threadIds: ["sub-thread", "root-thread"],
            threadTitle: "Subagent",
            projectTitle: "Project",
            apps: [{ className: "chromium", title: "Docs" }],
            createdAt: 1_000,
          },
        ],
      });
    }).pipe(Effect.provide(serviceLayer(makeHost({ entries: [entry("one", "sub-thread")] })))),
  );

  it.effect("hides desktops whose thread this environment does not know", () =>
    Effect.gen(function* () {
      const desktops = yield* AgentDesktops.AgentDesktops;
      const state = yield* Stream.runHead(desktops.changes);
      expect(state._tag === "Some" && state.value.desktops.map((desktop) => desktop.name)).toEqual([
        "local",
      ]);
      for (const name of ["other-server", "no-thread"]) {
        const missing = yield* Effect.flip(desktops.still(name));
        expect(missing._tag).toBe("AgentDesktopNotFoundError");
        const noVideo = yield* Effect.flip(desktops.video(name, "low"));
        expect(noVideo._tag).toBe("AgentDesktopNotFoundError");
      }
    }).pipe(
      Effect.provide(
        serviceLayer(
          makeHost({
            entries: [
              entry("local", "root-thread"),
              entry("other-server", "thread-of-another-server"),
              entry("no-thread"),
            ],
          }),
        ),
      ),
    ),
  );

  it.effect("reports hosts without the tool as unsupported", () =>
    Effect.gen(function* () {
      const desktops = yield* AgentDesktops.AgentDesktops;
      const state = yield* Stream.runHead(desktops.changes);
      expect(state._tag === "Some" && state.value).toEqual({ supported: false, desktops: [] });
      const missing = yield* Effect.flip(desktops.still("one"));
      expect(missing._tag).toBe("AgentDesktopNotFoundError");
    }).pipe(Effect.provide(serviceLayer(makeHost({ entries: null })))),
  );

  it.effect("captures one still a second for every viewer", () => {
    const stills = { count: 0 };
    return Effect.gen(function* () {
      const desktops = yield* AgentDesktops.AgentDesktops;
      yield* Effect.all([desktops.still("one"), desktops.still("one")], { concurrency: 2 });
      yield* desktops.still("one");
      expect(stills.count).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* desktops.still("one");
      expect(stills.count).toBe(2);
    }).pipe(
      Effect.provide(serviceLayer(makeHost({ entries: [entry("one", "root-thread")], stills }))),
    );
  });

  it.effect(
    "shares one encoder, starts late viewers at a keyframe, and stops after the last leaves",
    () =>
      Effect.gen(function* () {
        const source = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const stopped = yield* Deferred.make<void>();
        let started = 0;
        const video = Stream.unwrap(
          Effect.sync(() => {
            started += 1;
            return Stream.fromQueue(source);
          }),
        ).pipe(Stream.ensuring(Deferred.succeed(stopped, undefined)));
        yield* Effect.gen(function* () {
          const desktops = yield* AgentDesktops.AgentDesktops;
          const watch = Effect.fn(function* () {
            const received = yield* Queue.unbounded<Uint8Array>();
            const stream = yield* desktops.video("one", "high");
            const fiber = yield* stream.pipe(
              Stream.runForEach((chunk) => Queue.offer(received, chunk)),
              Effect.forkChild,
            );
            return { received, fiber };
          });
          const first = yield* watch();
          yield* Queue.offerAll(source, [
            Uint8Array.from([...FLV_HEADER, ...description]),
            keyframe,
            delta,
          ]);
          expect((yield* Queue.takeN(first.received, 3)).map(tagOf)).toEqual([1, 2, 3]);

          const second = yield* watch();
          expect(tagOf(yield* Queue.take(second.received))).toBe(1);
          yield* Queue.offerAll(source, [delta, keyframe]);
          expect((yield* Queue.takeN(first.received, 2)).map(tagOf)).toEqual([3, 2]);
          expect(tagOf(yield* Queue.take(second.received))).toBe(2);
          expect(started).toBe(1);

          yield* Fiber.interrupt(first.fiber);
          expect(yield* Deferred.isDone(stopped)).toBe(false);
          yield* Fiber.interrupt(second.fiber);
          yield* Deferred.await(stopped);
        }).pipe(
          Effect.provide(serviceLayer(makeHost({ entries: [entry("one", "root-thread")], video }))),
        );
      }),
  );
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const routes = (scopes: ReadonlyArray<AuthEnvironmentScope>) => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    AgentDesktopHttp.layer.pipe(
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("test"),
              subject: "test",
              method: "bearer-access-token",
              scopes,
            }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(AgentDesktops.AgentDesktops)({
          changes: Stream.empty,
          still: (name) =>
            name === "one"
              ? Effect.succeed(Uint8Array.from([0xff, 0xd8]))
              : Effect.fail(new AgentDesktops.AgentDesktopNotFoundError({ desktop: name })),
          video: () =>
            Effect.succeed(
              Stream.make(encodeAvccChunk({ type: "delta", payload: Uint8Array.of(1) })),
            ),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore, {
          cookieName: "test",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        }),
      ),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return handler;
};

describe("agent desktop routes", () => {
  it("require the orchestration read scope", async () => {
    const response = await routes([])(
      new Request("http://t3.test/api/agent-desktops/one/still.jpg"),
    );
    expect(response.status).toBe(403);
  });

  it("serve stills and video as uncached media", async () => {
    const handler = routes([AuthOrchestrationReadScope]);
    const still = await handler(new Request("http://t3.test/api/agent-desktops/one/still.jpg"));
    expect(still.status).toBe(200);
    expect(still.headers.get("content-type")).toBe("image/jpeg");
    expect(still.headers.get("cache-control")).toBe("no-store, no-transform");
    const video = await handler(
      new Request("http://t3.test/api/agent-desktops/one/video.avcc?quality=low"),
    );
    expect([...new Uint8Array(await video.arrayBuffer())]).toEqual([0, 0, 0, 2, 3, 1]);
    const missing = await handler(new Request("http://t3.test/api/agent-desktops/two/still.jpg"));
    expect(missing.status).toBe(404);
    const traversal = await handler(
      new Request("http://t3.test/api/agent-desktops/..%2Fx/still.jpg"),
    );
    expect(traversal.status).toBe(404);
  });
});
