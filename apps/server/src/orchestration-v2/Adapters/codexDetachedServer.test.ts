// oxlint-disable effecttsgo/node-builtin-import -- the app-server is a real process on a Unix socket.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  type DetachedCodexServer,
  launchDetachedCodex,
  liveDetachedCodexTurns,
  reattachDetachedCodex,
  releaseDetachedCodexServers,
} from "./codexDetachedServer.ts";

// One thread with one turn: `reply` finishes, `command` runs until the process gets SIGUSR2.
const FAKE_APP_SERVER = `
import * as Http from "node:http";
import { WebSocketServer } from ${JSON.stringify(import.meta.resolve("@effect/platform-node/NodeWS"))};
const http = Http.createServer();
const sockets = new WebSocketServer({ server: http, maxPayload: 64 << 20 });
const reply = { id: "reply", type: "agentMessage", text: "hi" };
const command = { id: "command", type: "commandExecution", status: "inProgress" };
const turn = { id: "turn", status: "inProgress", startedAt: 7, items: [reply, command] };
const ids = { threadId: "native", turnId: "turn" };
let subscriber;
const notify = (method, params) => subscriber?.send(JSON.stringify({ method, params }));
const end = (status) => {
  command.status = "completed";
  turn.status = status;
  notify("item/completed", { ...ids, item: command });
  notify("turn/completed", { threadId: "native", turn: { id: "turn", status } });
};
process.on("SIGUSR2", () => end("completed"));
sockets.on("connection", (socket) => {
  socket.on("close", () => { if (subscriber === socket) subscriber = undefined; });
  socket.on("message", (data) => {
    const { id, method, params } = JSON.parse(data);
    if (id === undefined) return;
    const answer = (result) => socket.send(JSON.stringify({ id, result }));
    if (method === "big") answer({ thread: { id: "big", turns: { length: params.text.length } } });
    else if (method === "thread/start") { subscriber = socket; answer({ thread: { id: "native", turns: [] } }); }
    else if (method === "thread/resume") {
      subscriber = socket;
      answer({ thread: { id: "native", turns: params.excludeTurns ? [] : [turn] } });
    } else if (method === "turn/start") {
      answer({ turn });
      notify("turn/started", { threadId: "native", turn });
      notify("item/completed", { ...ids, item: reply });
      notify("item/started", { ...ids, item: command });
    } else if (method === "turn/interrupt") { answer({}); end("interrupted"); }
    else answer({});
  });
});
http.listen(process.argv.at(-1).slice("unix://".length));
`;

const keys = { threadId: "thread", mcpServer: "mcp", shellAuthorization: "shell" };

/** Everything the app-server sends, with a way to wait for a method. */
const reader = (server: DetachedCodexServer) => {
  const seen: Array<string> = [];
  const waiting = new Set<() => void>();
  server.onLine = (line) => {
    const { id, method, params, result } = JSON.parse(line);
    seen.push(
      method === undefined
        ? `answer ${id} ${result?.thread?.turns?.length ?? "-"}`
        : `${method} ${params.item?.id ?? params.turn.id}`,
    );
    for (const check of waiting) check();
  };
  return {
    seen,
    until: (entry: string) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (!seen.includes(entry)) return;
          waiting.delete(check);
          resolve();
        };
        waiting.add(check);
        check();
      }),
  };
};

const request = (server: DetachedCodexServer, id: number, method: string, params: object) =>
  server.send(JSON.stringify({ id, method, params }));

/** An app-server with a running turn, released by the server that started it. */
const releasedWithRunningTurn = async (root: string) => {
  const script = NodePath.join(root, "fake.mjs");
  NodeFS.writeFileSync(script, FAKE_APP_SERVER);
  const options = { root: NodePath.join(root, "servers"), providerSessionId: "session", keys };
  const first = await launchDetachedCodex({
    ...options,
    command: process.execPath,
    args: [script],
    env: process.env,
    unit: undefined,
  });
  assert.isDefined(first);
  const { until } = reader(first!);
  request(first!, 1, "thread/start", { config: { thread: "t3-thread" } });
  await until("answer 1 0");
  request(first!, 2, "turn/start", { threadId: "native" });
  await until("item/started command");
  releaseDetachedCodexServers();
  assert.isTrue(first!.isReleased);
  await first!.stop();
  return { options, pid: first!.pid };
};

const withRoot = (run: (root: string) => Promise<void>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-"))),
    (root) => Effect.promise(() => run(root)),
    (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

// oxlint-disable-next-line t3code/no-global-process-runtime -- the test needs a real /proc, so the real platform decides
describe.skipIf(process.platform !== "linux")("detached Codex app-server", () => {
  it.live("hands a running turn over with only what the last server missed", () =>
    withRoot(async (root) => {
      const { options, pid } = await releasedWithRunningTurn(root);
      assert.deepStrictEqual(liveDetachedCodexTurns(options.root), [
        { threadId: "t3-thread", nativeThreadId: "native" },
      ]);

      const next = (await reattachDetachedCodex(options))!;
      assert.strictEqual(next.pid, pid);
      const { seen, until } = reader(next);
      request(next, 3, "thread/resume", { threadId: "native", excludeTurns: true });
      await until("answer 3 0");
      const turn = next.take("native")!;
      assert.strictEqual(turn.turnId, "turn");
      assert.deepStrictEqual(seen, ["answer 3 0"]);
      turn.release();
      process.kill(pid, "SIGUSR2");
      await until("turn/completed turn");
      assert.deepStrictEqual(seen, [
        "answer 3 0",
        "item/started command",
        "item/completed command",
        "turn/completed turn",
      ]);
      assert.isFalse(next.hasTurnToHandOver);
      await next.stop();
      assert.deepStrictEqual(NodeFS.readdirSync(options.root), []);
    }),
  );

  it.live("splits a large message and refuses one that would close the connection", () =>
    withRoot(async (root) => {
      const { options } = await releasedWithRunningTurn(root);
      const next = (await reattachDetachedCodex(options))!;
      const { until } = reader(next);
      request(next, 3, "big", { text: "ä".repeat(10_000_000) });
      await until("answer 3 10000000");
      request(next, 4, "big", { text: "x".repeat(61 << 20) });
      await until("answer 4 -");
      request(next, 5, "big", { text: "x" });
      await until("answer 5 1");
      await next.stop();
    }),
  );

  it.live("stops a leftover turn before its thread starts another", () =>
    withRoot(async (root) => {
      const { options } = await releasedWithRunningTurn(root);
      const next = (await reattachDetachedCodex(options))!;
      const { seen, until } = reader(next);
      request(next, 3, "thread/resume", { threadId: "native", excludeTurns: true });
      await until("answer 3 0");
      await next.abandon("native");
      assert.strictEqual(seen.at(-1), "turn/completed turn");
      assert.isUndefined(next.take("native"));
      assert.deepStrictEqual(liveDetachedCodexTurns(options.root), []);
      await next.stop();
    }),
  );
});
