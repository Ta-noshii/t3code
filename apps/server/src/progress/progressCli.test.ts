// oxlint-disable effecttsgo/node-builtin-import -- test fixtures use real files and processes.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createProgressParser,
  createProgressReporter,
  parseProgressArgs,
  parseProgressLine,
  runProgressCommand,
  type SendResult,
  type SendUpdate,
} from "./progressCli.ts";

const collect = () => {
  const stream = new NodeStream.PassThrough();
  const chunks: Array<Buffer> = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    stream,
    bytes: () => Buffer.concat(chunks),
    text: () => Buffer.concat(chunks).toString(),
  };
};

const recordingSender = (result: SendResult = { ok: true, message: "" }) => {
  const sent: Array<Record<string, unknown>> = [];
  const send: SendUpdate = (body) => {
    sent.push(...(body.items as Array<Record<string, unknown>>));
    return Promise.resolve(result);
  };
  return { sent, send };
};

const run = async (
  args: Array<string>,
  options: { send?: SendUpdate; env?: NodeJS.ProcessEnv; stdin?: string } = {},
) => {
  const stdout = collect();
  const stderr = collect();
  const stdin = new NodeStream.PassThrough();
  stdin.end(options.stdin ?? "");
  const exitCode = await runProgressCommand({
    args,
    env: options.env ?? {},
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    ...(options.send === undefined ? {} : { send: options.send }),
    intervalMs: 0,
  });
  return { exitCode, stdout: stdout.bytes(), stderr: stderr.text() };
};

const node = (script: string) => ["--", process.execPath, "-e", script];

describe("parseProgressLine", () => {
  it("reads N/M counters and percents, taking the last on the line", () => {
    expect(parseProgressLine("[312/900] compiling")).toEqual({ completed: 312, total: 900 });
    expect(parseProgressLine("Downloading 45.5%")).toEqual({
      completed: 46,
      total: 100,
      detail: "45.5%",
    });
    expect(parseProgressLine("suite 1/4 at 80%")).toEqual({
      completed: 80,
      total: 100,
      detail: "80%",
    });
    expect(parseProgressLine("12% done, file 3 / 7")).toEqual({ completed: 3, total: 7 });
  });

  it("ignores paths, dates, ratios over the total and percents over 100", () => {
    expect(parseProgressLine("wrote src/1/2.ts")).toBeUndefined();
    expect(parseProgressLine("on 12/01/2026")).toBeUndefined();
    expect(parseProgressLine("9/3 odd")).toBeUndefined();
    expect(parseProgressLine("150% faster")).toBeUndefined();
    expect(parseProgressLine("no numbers here")).toBeUndefined();
  });
});

describe("createProgressParser", () => {
  it("counts lines matching --match up to --total", () => {
    const parse = createProgressParser({ match: /^ok /, total: 2 });
    expect(["ok a", "fail b", "ok c", "ok d"].map(parse)).toEqual([
      { completed: 1, total: 2 },
      undefined,
      { completed: 2, total: 2 },
      { completed: 2, total: 2 },
    ]);
    const open = createProgressParser({ match: /PASS/g });
    expect(["PASS", "PASS"].map(open)).toEqual([{ completed: 1 }, { completed: 2 }]);
  });
});

describe("parseProgressArgs", () => {
  it("parses each mode and refuses what does not fit", () => {
    expect(parseProgressArgs(["set", "build", "--count", "3/12", "--status=running"])).toEqual({
      mode: "set",
      id: "build",
      fields: { completed: 3, total: 12, status: "running" },
    });
    expect(parseProgressArgs(["run", "tests", "--label", "Tests", "--", "pnpm", "test"])).toEqual({
      mode: "run",
      id: "tests",
      label: "Tests",
      parse: {},
      command: ["pnpm", "test"],
    });
    expect(parseProgressArgs(["set", "x", "--count", "3"])).toHaveProperty("error");
    expect(parseProgressArgs(["set", "x"])).toHaveProperty("error");
    expect(parseProgressArgs(["run", "x", "--"])).toHaveProperty("error");
    expect(parseProgressArgs(["pipe", "x", "--total", "4"])).toHaveProperty("error");
    expect(parseProgressArgs(["pipe", "x", "--match", "("])).toHaveProperty("error");
    expect(parseProgressArgs(["run", "x", "--detail", "y", "--", "true"])).toHaveProperty("error");
  });
});

describe("createProgressReporter", () => {
  it("sends status at once, counts at most once per interval and per whole percent", async () => {
    let clock = 0;
    const timers: Array<{ at: number; run: () => void }> = [];
    const { sent, send } = recordingSender();
    const reporter = createProgressReporter({
      id: "build",
      send,
      warn: () => {},
      now: () => clock,
      schedule: (fn, delay) => {
        const timer = { at: clock + delay, run: fn };
        timers.push(timer);
        return () => timers.splice(timers.indexOf(timer), 1);
      },
      intervalMs: 1_000,
    });
    reporter.mark({ status: "running" });
    await reporter.idle();
    reporter.progress({ completed: 1, total: 1000 });
    reporter.progress({ completed: 5, total: 1000 });
    reporter.progress({ completed: 30, total: 1000 });
    await reporter.idle();
    // Still inside the first interval: nothing new went out, one timer waits.
    expect(sent).toEqual([{ id: "build", status: "running" }]);
    expect(timers).toHaveLength(1);
    clock = 1_000;
    timers.shift()!.run();
    await reporter.idle();
    expect(sent.at(-1)).toEqual({ id: "build", completed: 30, total: 1000 });
    // 31/1000 is the same whole percent as 30/1000, so it does not send.
    reporter.progress({ completed: 31, total: 1000 });
    await reporter.idle();
    expect(timers).toHaveLength(0);
    await reporter.finish({ status: "done" });
    expect(sent.at(-1)).toEqual({ id: "build", completed: 31, total: 1000, status: "done" });
    expect(sent).toHaveLength(3);
  });

  it("re-sends an update T3 missed while restarting, including the final count", async () => {
    let clock = 0;
    const timers: Array<{ at: number; run: () => void }> = [];
    const sent: Array<Record<string, unknown>> = [];
    // Answers in this order; once the list runs out, every request succeeds.
    const answers: Array<SendResult> = [];
    const send: SendUpdate = (body) => {
      sent.push(...(body.items as Array<Record<string, unknown>>));
      return Promise.resolve(answers.shift() ?? { ok: true, message: "" });
    };
    const timeout: SendResult = { ok: false, exitCode: 3, error: "T3 did not answer in time." };
    const warnings: Array<string> = [];
    const reporter = createProgressReporter({
      id: "rec",
      send,
      warn: (message) => warnings.push(message),
      now: () => clock,
      schedule: (fn, delay) => {
        const timer = { at: clock + delay, run: fn };
        timers.push(timer);
        return () => timers.splice(timers.indexOf(timer), 1);
      },
      intervalMs: 1_000,
    });
    answers.push(timeout);
    reporter.mark({ status: "running", label: "Record takes" });
    await reporter.idle();
    expect(timers.map((timer) => timer.at)).toEqual([5_000]);
    clock = 5_000;
    timers.shift()!.run();
    await reporter.idle();
    expect(sent.at(-1)).toEqual({ id: "rec", status: "running", label: "Record takes" });

    reporter.progress({ completed: 9, total: 10 });
    answers.push(timeout);
    const finished = reporter.finish({ status: "done" });
    // The final send failed after T3 had answered, so one more try is scheduled.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    timers.shift()!.run();
    await finished;
    const last = { id: "rec", completed: 9, total: 10, status: "done" };
    expect(sent.slice(-2)).toEqual([last, last]);
    expect(warnings).toHaveLength(1);
  });
});

describe("runProgressCommand run", () => {
  it("passes output through byte for byte and marks the item by exit code", async () => {
    const { sent, send } = recordingSender();
    const script = String.raw`
      process.stdout.write(Buffer.from([0xff, 0x00, 0x0a]));
      process.stdout.write("[1/4] a\n[2/4] b\r[4/4] c\n");
      process.stderr.write("warn 50%\n");
      process.exitCode = 7;
    `;
    const result = await run(["run", "build", "--label", "Build", ...node(script)], { send });
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toEqual(
      Buffer.concat([Buffer.from([0xff, 0x00, 0x0a]), Buffer.from("[1/4] a\n[2/4] b\r[4/4] c\n")]),
    );
    expect(result.stderr).toBe("warn 50%\n");
    expect(sent[0]).toEqual({
      id: "build",
      status: "running",
      completed: null,
      total: null,
      detail: "",
      label: "Build",
    });
    expect(sent.at(-1)).toMatchObject({ id: "build", status: "failed" });
    expect(sent.some((item) => item.completed === 4 && item.total === 4)).toBe(true);
  });

  it("marks done on exit 0", async () => {
    const { sent, send } = recordingSender();
    const result = await run(["run", "t", ...node("console.log('ok')")], { send });
    expect(result.exitCode).toBe(0);
    expect(sent.at(-1)).toMatchObject({ status: "done" });
  });

  it("keeps the command's output and exit code when T3 is unreachable or absent", async () => {
    const script = "console.log('3/9'); process.exitCode = 3;";
    const failing = recordingSender({ ok: false, exitCode: 3, error: "could not reach T3." });
    const unreachable = await run(["run", "x", ...node(script)], { send: failing.send });
    const outside = await run(["run", "x", ...node(script)]);
    for (const result of [unreachable, outside]) {
      expect(result.exitCode).toBe(3);
      expect(result.stdout.toString()).toBe("3/9\n");
      expect(result.stderr.match(/t3 progress: could not update the tracker/g)).toHaveLength(1);
    }
  });

  it("says the item was stopped when t3 progress itself got a signal", async () => {
    const { sent, send } = recordingSender();
    let child: { kill(signal?: NodeJS.Signals): boolean } | undefined;
    let stoppedBy: NodeJS.Signals | undefined;
    const stdout = collect();
    const stderr = collect();
    const stdin = new NodeStream.PassThrough();
    stdin.end();
    const running = runProgressCommand({
      args: ["run", "x", ...node("console.log('1/9'); setTimeout(() => {}, 30_000);")],
      env: {},
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      send,
      intervalMs: 0,
      onChild: (spawned) => {
        child = spawned;
      },
      stoppedBy: () => stoppedBy,
    });
    await new Promise((resolve) => stdout.stream.once("data", resolve));
    stoppedBy = "SIGTERM";
    child!.kill("SIGTERM");
    expect(await running).toBe(143);
    expect(sent.at(-1)).toMatchObject({
      status: "failed",
      detail: "t3 progress was stopped by SIGTERM",
    });
  });

  it("returns 127 when the command cannot start", async () => {
    const { sent, send } = recordingSender();
    const result = await run(["run", "x", "--", "/nonexistent/t3-progress-test"], { send });
    expect(result.exitCode).toBe(127);
    expect(sent.at(-1)).toMatchObject({ status: "failed" });
  });
});

describe("runProgressCommand pipe and set", () => {
  it("echoes stdin, counts matches, and leaves the final status to the caller", async () => {
    const { sent, send } = recordingSender();
    const input = "ok 1\nnope\nok 2\n";
    const result = await run(["pipe", "lint", "--match", "^ok", "--total", "2"], {
      send,
      stdin: input,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(input);
    expect(sent[0]).toEqual({ id: "lint", status: "running" });
    expect(sent.at(-1)).toMatchObject({ completed: 2, total: 2 });
    expect(sent.every((item) => item.status === undefined || item.status === "running")).toBe(true);
  });

  it("explains itself outside an agent shell", async () => {
    const result = await run(["set", "x", "--status", "done"]);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain("not running in a T3 agent shell");
    const usage = await run(["bogus"]);
    expect(usage.exitCode).toBe(2);
    expect(usage.stderr).toContain("Usage:");
  });
});

const servers: Array<NodeHttp.Server> = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

const serve = async (status: number, body: unknown) => {
  const requests: Array<{ authorization: string | undefined; body: string }> = [];
  const server = NodeHttp.createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      requests.push({ authorization: request.headers.authorization, body: text });
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  return {
    requests,
    env: { T3CODE_AGENT_SHELL_URL: url, T3CODE_AGENT_SHELL_AUTHORIZATION: "Bearer shell-token" },
  };
};

describe("the HTTP sender", () => {
  it("posts with the shell credential and maps answers to exit codes", async () => {
    const ok = await serve(200, { status: "ok", message: "1/3 finished, 0 running." });
    const saved = await run(["set", "a", "--status", "done"], { env: ok.env });
    expect(saved).toMatchObject({ exitCode: 0 });
    expect(saved.stdout.toString()).toBe("1/3 finished, 0 running.\n");
    expect(ok.requests).toEqual([
      {
        authorization: "Bearer shell-token",
        body: JSON.stringify({ items: [{ id: "a", status: "done" }] }),
      },
    ]);
    const full = await serve(400, { status: "error", error: "at most 200 items" });
    expect(await run(["set", "a", "--status", "done"], { env: full.env })).toMatchObject({
      exitCode: 1,
      stderr: "t3 progress: at most 200 items\n",
    });
    const revoked = await serve(401, { status: "error", error: "no longer valid" });
    expect(await run(["set", "a", "--status", "done"], { env: revoked.env })).toMatchObject({
      exitCode: 3,
    });
  });
});
