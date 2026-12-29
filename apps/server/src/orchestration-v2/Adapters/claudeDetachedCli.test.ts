// oxlint-disable effecttsgo/node-builtin-import -- the detached CLI is driven through Node streams and files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { spawnNative } from "../../process/launchedChild.ts";
import {
  launchDetachedClaude,
  reattachDetachedClaude,
  runningBackgroundTaskIds,
  scanDetachedClaudeClis,
} from "./claudeDetachedCli.ts";

// Echoes each stdin line, as stream-json frames come back from the CLI.
const ECHO = 'while IFS= read -r line; do printf "%s\\n" "$line"; done';

const lines = (stream: NodeStream.Readable) => {
  let text = "";
  const waiting: Array<() => void> = [];
  stream.setEncoding("utf8").on("data", (chunk: string) => {
    text += chunk;
    for (const wake of waiting.splice(0)) wake();
  });
  return (count: number) =>
    new Promise<Array<string>>((resolve) => {
      const check = () => {
        const complete = text.split("\n").slice(0, -1);
        if (complete.length >= count) resolve(complete.slice(0, count));
        else waiting.push(check);
      };
      check();
    });
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("detached Claude CLI", () => {
  it("knows which background tasks ran where the last server stopped reading", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-cli-"));
    const level = (...ids: Array<string>) =>
      `${JSON.stringify({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: ids.map((task_id) => ({ task_id, task_type: "local_bash" })),
      })}\n`;
    const entry = (offset: number) => {
      NodeFS.writeFileSync(NodePath.join(directory, "offset"), String(offset));
      return { directory } as Parameters<typeof runningBackgroundTaskIds>[0];
    };
    const filler = `${JSON.stringify({ type: "user", text: "x".repeat(600_000) })}\n`;
    const read = `${level("a")}${level("a", "b")}${filler}${filler}`;
    NodeFS.writeFileSync(NodePath.join(directory, "out"), `${read}${level()}`);
    assert.deepStrictEqual([...runningBackgroundTaskIds(entry(read.length))], ["a", "b"]);
    assert.deepStrictEqual([...runningBackgroundTaskIds(entry(level("a").length))], ["a"]);
    assert.deepStrictEqual([...runningBackgroundTaskIds(entry(0))], []);
    NodeFS.rmSync(directory, { recursive: true });
  });

  it.live("outlives its release, is taken back with an idle result, and cleans up on exit", () =>
    Effect.promise(async () => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-cli-"));
      const sessionId = "6f1b3c1e-1111-4222-8333-944455556666";
      const first = launchDetachedClaude({
        root,
        threadId: "thread-1",
        command: "/bin/sh",
        args: ["-c", ECHO, "claude", "--session-id", sessionId],
        cwd: root,
        env: { PATH: "/usr/bin:/bin", T3CODE_AGENT_SHELL_AUTHORIZATION: "Bearer old-shell" },
        spawn: spawnNative,
        process: {},
      });
      const readFirst = lines(first.stdout);
      first.stdin.write('{"type":"assistant","parent_tool_use_id":null}\n');
      first.stdin.write('{"type":"result","session_id":"s-1"}\n');
      assert.deepStrictEqual(await readFirst(2), [
        '{"type":"assistant","parent_tool_use_id":null}',
        '{"type":"result","session_id":"s-1"}',
      ]);
      const pid = first.pid!;
      first.release();
      assert.isTrue(alive(pid));

      const [entry, ...others] = scanDetachedClaudeClis(root).values();
      assert.isDefined(entry);
      assert.lengthOf(others, 0);
      assert.strictEqual(entry!.pid, pid);
      assert.isTrue(entry!.idle);
      assert.strictEqual(entry!.meta.sessionId, sessionId);
      assert.strictEqual(entry!.currentSessionId, "s-1");
      assert.isString(entry!.meta.shellTokenHash);

      const second = reattachDetachedClaude(entry!, { settleIdle: true });
      const exited = new Promise((resolve) => second.once("exit", resolve));
      const readSecond = lines(second.stdout);
      const [synthetic] = await readSecond(1);
      assert.strictEqual(JSON.parse(synthetic!).type, "result");
      assert.strictEqual(JSON.parse(synthetic!).session_id, "s-1");
      second.stdin.write('{"type":"user","parent_tool_use_id":null}\n');
      assert.strictEqual((await readSecond(2))[1], '{"type":"user","parent_tool_use_id":null}');

      // Closing stdin outside a shutdown stops the CLI, as EOF would.
      second.stdin.end();
      await exited;
      assert.isFalse(alive(pid));
      await new Promise<void>((resolve) => second.stdout.once("end", resolve).resume());
      assert.deepStrictEqual(NodeFS.readdirSync(root), []);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
  );
});
