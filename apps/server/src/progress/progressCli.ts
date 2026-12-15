// A fast path before the CLI graph loads, so it uses Node's http and child
// process modules and plain JSON rather than Effect services.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- runs as a CLI or helper without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeStringDecoder from "node:string_decoder";

/**
 * `t3 progress` for agent shells. `run` and `pipe` pass output through byte for byte and
 * keep the command's exit code; an unreachable tracker costs one warning on stderr.
 */

const PROGRESS_ROUTE = "/api/agent-shell/progress";
const URL_ENV = "T3CODE_AGENT_SHELL_URL";
const AUTHORIZATION_ENV = "T3CODE_AGENT_SHELL_AUTHORIZATION";
// Generous: under heavy load this process gets CPU late, and T3 itself answers in milliseconds.
const REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_INTERVAL_MS = 1_000;
/** T3 swaps or restarts its server in a few seconds; a failed update waits this long before retrying. */
const RETRY_MS = 5_000;
const FINAL_RETRY_MS = 3_000;
// Matches the contract caps; the server checks them again.
const MAX_ID_LENGTH = 64;
const MAX_COUNT = 1_000_000_000;
// A line without a newline this long is parsed and dropped instead of buffered.
const MAX_LINE_LENGTH = 64 * 1024;

export const PROGRESS_USAGE = `Usage:
  t3 progress set <id> [--status pending|running|done|failed|skipped] [--label TEXT] [--count N/M] [--detail TEXT]
  t3 progress run <id> [--label TEXT] [--match REGEX [--total N]] -- <command> [args...]
  <command> | t3 progress pipe <id> [--match REGEX [--total N]]

Updates an item on the progress tracker of the T3 thread whose agent shell runs it.
In a subagent, an id the orchestrating thread's tracker already has is marked there;
any other id goes on the subagent's own tracker.
run marks the item running, passes the command's output through, reads N/M or NN%
from each line (or counts lines matching --match), and marks it done or failed by
exit code, which it returns. pipe does the same for stdin and sets no final status.
Use \`run <id> -- bash -c '...'\` for a pipeline.
`;

const STATUSES = ["pending", "running", "done", "failed", "skipped"] as const;
type ItemStatus = (typeof STATUSES)[number];

/** One item's fields in a progress_update call. null clears a count, "" the detail. */
export interface ItemFields {
  readonly status?: ItemStatus;
  readonly label?: string;
  readonly completed?: number | null;
  readonly total?: number | null;
  readonly detail?: string;
}

export interface ParseOptions {
  readonly match?: RegExp;
  readonly total?: number;
}

export type ProgressArgs =
  | { readonly mode: "set"; readonly id: string; readonly fields: ItemFields }
  | {
      readonly mode: "run";
      readonly id: string;
      readonly label?: string;
      readonly parse: ParseOptions;
      readonly command: ReadonlyArray<string>;
    }
  | { readonly mode: "pipe"; readonly id: string; readonly parse: ParseOptions };

const parseCount = (value: string): number | undefined => {
  if (!/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return count <= MAX_COUNT ? count : undefined;
};

/** Parses the arguments after `progress`; `--flag value` and `--flag=value` both work. */
export function parseProgressArgs(
  args: ReadonlyArray<string>,
): ProgressArgs | { readonly error: string } {
  const [mode, id, ...rest] = args;
  if (mode !== "set" && mode !== "run" && mode !== "pipe") {
    return { error: mode === undefined ? "Missing a subcommand." : `Unknown subcommand: ${mode}` };
  }
  if (id === undefined || id.startsWith("-") || id.trim().length === 0) {
    return { error: "Missing the item id." };
  }
  if (id.trim().length > MAX_ID_LENGTH) {
    return { error: `The item id is longer than ${MAX_ID_LENGTH} characters.` };
  }
  const fields: {
    status?: ItemStatus;
    label?: string;
    completed?: number;
    total?: number;
    detail?: string;
  } = {};
  let match: RegExp | undefined;
  let total: number | undefined;
  let command: ReadonlyArray<string> | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--" && mode === "run") {
      command = rest.slice(index + 1);
      break;
    }
    const equals = arg.indexOf("=");
    const name = arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;
    const takeValue = () => {
      if (equals > 0 && arg.startsWith("--")) return arg.slice(equals + 1);
      index += 1;
      return rest[index];
    };
    const allowed: Record<string, ReadonlyArray<ProgressArgs["mode"]>> = {
      "--status": ["set"],
      "--count": ["set"],
      "--detail": ["set"],
      "--label": ["set", "run"],
      "--match": ["run", "pipe"],
      "--total": ["run", "pipe"],
    };
    if (!allowed[name]?.includes(mode)) return { error: `Unknown argument: ${arg}` };
    const value = takeValue();
    if (value === undefined) return { error: `${name} needs a value.` };
    switch (name) {
      case "--status":
        if (!STATUSES.includes(value as ItemStatus)) {
          return { error: `--status is one of ${STATUSES.join(", ")}.` };
        }
        fields.status = value as ItemStatus;
        break;
      case "--label":
        fields.label = value;
        break;
      case "--detail":
        fields.detail = value;
        break;
      case "--count": {
        const [done, of, extra] = value.split("/");
        const completed = done === undefined ? undefined : parseCount(done);
        const countTotal = of === undefined ? undefined : parseCount(of);
        if (completed === undefined || countTotal === undefined || extra !== undefined) {
          return { error: "--count is N/M, such as 3/12." };
        }
        fields.completed = completed;
        fields.total = countTotal;
        break;
      }
      case "--match":
        try {
          match = new RegExp(value);
        } catch {
          return { error: `--match is not a valid regular expression: ${value}` };
        }
        break;
      case "--total": {
        total = parseCount(value);
        if (total === undefined || total === 0) return { error: "--total is a positive number." };
        break;
      }
    }
  }
  if (total !== undefined && match === undefined) {
    return { error: "--total counts the lines --match finds, so it needs --match." };
  }
  const parse = {
    ...(match === undefined ? {} : { match }),
    ...(total === undefined ? {} : { total }),
  };
  const itemId = id.trim();
  switch (mode) {
    case "set":
      if (Object.keys(fields).length === 0) return { error: "Nothing to set." };
      return { mode, id: itemId, fields };
    case "run":
      if (command === undefined || command.length === 0) {
        return { error: "Give the command after --." };
      }
      return {
        mode,
        id: itemId,
        ...(fields.label === undefined ? {} : { label: fields.label }),
        parse,
        command,
      };
    case "pipe":
      return { mode, id: itemId, parse };
  }
}

export interface ParsedProgress {
  readonly completed: number;
  readonly total?: number;
  readonly detail?: string;
}

// A counter such as `[312/900]`, not a path (`a/1/2`), a date (`12/01/2026`) or a decimal.
const COUNTER = /(?<![\w./-])(\d+) ?\/ ?(\d+)(?![\w/]|\.\d)/g;
const PERCENT = /(?<![\w.])(\d{1,3}(?:\.\d+)?) ?%/g;

/** The last N/M counter or NN% on a line, whichever comes later. */
export function parseProgressLine(line: string): ParsedProgress | undefined {
  let best: { readonly index: number; readonly progress: ParsedProgress } | undefined;
  for (const found of line.matchAll(COUNTER)) {
    const completed = Number(found[1]);
    const total = Number(found[2]);
    if (total === 0 || completed > total || total > MAX_COUNT) continue;
    if (best === undefined || found.index >= best.index) {
      best = { index: found.index, progress: { completed, total } };
    }
  }
  for (const found of line.matchAll(PERCENT)) {
    const percent = Number(found[1]);
    if (percent > 100) continue;
    if (best === undefined || found.index >= best.index) {
      best = {
        index: found.index,
        progress: { completed: Math.round(percent), total: 100, detail: `${found[1]}%` },
      };
    }
  }
  return best?.progress;
}

/** Reads lines in order and returns the progress each one shows, if any. */
export function createProgressParser(
  options: ParseOptions,
): (line: string) => ParsedProgress | undefined {
  const { match, total } = options;
  if (match === undefined) return parseProgressLine;
  let count = 0;
  return (line) => {
    match.lastIndex = 0;
    if (!match.test(line)) return undefined;
    count += 1;
    return total === undefined
      ? { completed: count }
      : { completed: Math.min(count, total), total };
  };
}

/** Splits decoded output into lines on \n, \r\n and the bare \r progress bars redraw with. */
export function createLineSplitter(onLine: (line: string) => void) {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let buffered = "";
  const take = (text: string) => {
    buffered += text;
    const lines = buffered.split(/\r\n|\r|\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) onLine(line);
    if (buffered.length > MAX_LINE_LENGTH) {
      onLine(buffered);
      buffered = "";
    }
  };
  return {
    write: (chunk: Buffer | string) =>
      take(typeof chunk === "string" ? chunk : decoder.write(chunk)),
    end: () => {
      take(decoder.end());
      if (buffered.length > 0) onLine(buffered);
      buffered = "";
    },
  };
}

export type SendResult =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: false; readonly exitCode: 1 | 3; readonly error: string };

export type SendUpdate = (body: { readonly items: ReadonlyArray<object> }) => Promise<SendResult>;

/** Posts one progress_update payload to the agent-shell route. Never rejects. */
export function createHttpSender(env: NodeJS.ProcessEnv): SendUpdate | { readonly error: string } {
  const base = env[URL_ENV]?.trim();
  const authorization = env[AUTHORIZATION_ENV]?.trim();
  if (!base || !authorization) return { error: "not running in a T3 agent shell." };
  let url: URL;
  try {
    url = new URL(PROGRESS_ROUTE, base);
  } catch {
    return { error: `${URL_ENV} is not a URL.` };
  }
  return (update) =>
    new Promise((resolve) => {
      const body = JSON.stringify(update);
      let settled = false;
      const finish = (result: SendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.destroy();
        resolve(result);
      };
      const request = NodeHttp.request(url, {
        method: "POST",
        agent: false,
        headers: {
          authorization,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      });
      // A starved process can wake with the reply and the timer both due; Node runs timers
      // before socket reads, so the timeout defers a turn to let a waiting reply land first.
      const timer = setTimeout(
        () =>
          setImmediate(() =>
            finish({ ok: false, exitCode: 3, error: "T3 did not answer in time." }),
          ),
        REQUEST_TIMEOUT_MS,
      );
      request.on("error", () => finish({ ok: false, exitCode: 3, error: "could not reach T3." }));
      request.on("response", (response) => {
        response.setEncoding("utf8");
        let text = "";
        response.on("data", (chunk: string) => (text += chunk));
        response.on("error", () =>
          finish({ ok: false, exitCode: 3, error: "lost the connection to T3." }),
        );
        response.on("end", () => {
          let reply: { readonly message?: unknown; readonly error?: unknown } = {};
          try {
            const parsed: unknown = JSON.parse(text);
            if (typeof parsed === "object" && parsed !== null) reply = parsed;
          } catch {
            // Reported below from the status code.
          }
          const status = response.statusCode ?? 0;
          if (status === 200) {
            return finish({ ok: true, message: String(reply.message ?? "") });
          }
          const error =
            typeof reply.error === "string" ? reply.error : `T3 answered with status ${status}.`;
          // 401/403: the credential is gone; 5xx: T3 failed. Both are "T3 can't do this here".
          const rejected = status >= 400 && status < 500 && status !== 401 && status !== 403;
          finish({ ok: false, exitCode: rejected ? 1 : 3, error });
        });
      });
      request.end(body);
    });
}

export interface ReporterOptions {
  readonly id: string;
  readonly send: SendUpdate;
  readonly warn: (message: string) => void;
  readonly now?: () => number;
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
  readonly intervalMs?: number;
}

const defaultSchedule = (run: () => void, delayMs: number) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

/**
 * Sends one item's updates in order: status at once, counts at most once per
 * interval and per whole percent. The first failure warns once; an update T3
 * missed while restarting is queued again, so no status or final count is lost.
 */
export function createProgressReporter(options: ReporterOptions) {
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? defaultSchedule;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let pending: ItemFields | undefined;
  let urgent = false;
  let inFlight: Promise<void> | undefined;
  let cancelTimer: (() => void) | undefined;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let lastKey: string | undefined;
  let latest: ParsedProgress | undefined;
  let warned = false;
  let finishing = false;
  let reached = false;
  let retryAt = Number.NEGATIVE_INFINITY;

  /** Resolves false when the update should be sent again. */
  const send = (fields: ItemFields) =>
    options.send({ items: [{ id: options.id, ...fields }] }).then((result) => {
      if (result.ok) {
        reached = true;
        return true;
      }
      if (!warned) {
        warned = true;
        options.warn(
          `t3 progress: could not update the tracker: ${result.error} The command's output and exit code are unaffected.`,
        );
      }
      return result.exitCode !== 3;
    });

  const kick = () => {
    if (finishing || inFlight !== undefined || pending === undefined) return;
    const retryWait = retryAt - now();
    const wait = urgent ? retryWait : Math.max(lastSentAt + intervalMs - now(), retryWait);
    if (wait > 0) {
      cancelTimer ??= schedule(() => {
        cancelTimer = undefined;
        kick();
      }, wait);
      return;
    }
    cancelTimer?.();
    cancelTimer = undefined;
    const fields = pending;
    pending = undefined;
    urgent = false;
    lastSentAt = now();
    inFlight = send(fields)
      .then((delivered) => {
        if (delivered) return;
        // Newer fields win over the ones being retried.
        pending = { ...fields, ...pending };
        retryAt = now() + Math.max(intervalMs, RETRY_MS);
      })
      .finally(() => {
        inFlight = undefined;
        kick();
      });
  };

  const merge = (fields: ItemFields) => {
    pending = { ...pending, ...fields };
  };

  return {
    /** Sends status or label changes without waiting for the interval. */
    mark(fields: ItemFields) {
      merge(fields);
      urgent = true;
      kick();
    },
    progress(parsed: ParsedProgress) {
      latest = parsed;
      const key =
        parsed.total === undefined
          ? `${parsed.completed}`
          : `${Math.floor((parsed.completed / parsed.total) * 100)}/${parsed.total}`;
      if (key === lastKey) return;
      lastKey = key;
      merge({
        completed: parsed.completed,
        total: parsed.total ?? null,
        ...(parsed.detail === undefined ? {} : { detail: parsed.detail }),
      });
      kick();
    },
    /** Settles when the request in flight, if any, has answered. */
    idle: (): Promise<void> => inFlight ?? Promise.resolve(),
    /** Sends what is left, including the exact last count, plus `fields`, and waits for it. */
    async finish(fields: ItemFields = {}) {
      finishing = true;
      cancelTimer?.();
      cancelTimer = undefined;
      if (inFlight !== undefined) await inFlight;
      const last =
        latest === undefined
          ? {}
          : {
              completed: latest.completed,
              total: latest.total ?? null,
              ...(latest.detail === undefined ? {} : { detail: latest.detail }),
            };
      const rest = { ...pending, ...(lastKey === undefined ? {} : last), ...fields };
      pending = undefined;
      if (Object.keys(rest).length === 0 || (await send(rest)) || !reached) return;
      // T3 answered earlier in the run, so it is likely mid-restart: one more try.
      await new Promise<void>((resolve) => schedule(resolve, FINAL_RETRY_MS));
      await send(rest);
    },
  };
}

interface Streams {
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
}

export interface ProgressRunOptions extends Streams {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  /** Replaces the HTTP sender, for tests. */
  readonly send?: SendUpdate;
  readonly intervalMs?: number;
  /** Receives the child of `run`, so the caller can forward signals to it. */
  readonly onChild?: (
    child: NodeJS.EventEmitter & { kill(signal?: NodeJS.Signals): boolean },
  ) => void;
  /** The signal that stopped `t3 progress` itself, if any, so the item says why it ended. */
  readonly stoppedBy?: () => NodeJS.Signals | undefined;
}

const SETPRIV_PATHS = ["/usr/bin/setpriv", "/bin/setpriv"];

/**
 * On Linux the command gets SIGTERM if `t3 progress` dies without a chance to forward a signal
 * (SIGKILL of its process group, as a harness tearing down a background shell does). Without this,
 * a command that leads its own process group, such as `timeout ...`, keeps running untracked.
 */
function withParentDeathSignal(command: ReadonlyArray<string>): ReadonlyArray<string> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The fast path runs before the Effect runtime loads.
  if (process.platform !== "linux") return command;
  const setpriv = SETPRIV_PATHS.find((path) => NodeFS.existsSync(path));
  return setpriv === undefined ? command : [setpriv, "--pdeathsig", "TERM", "--", ...command];
}

const SIGNAL_NUMBERS: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGPIPE: 13,
  SIGTERM: 15,
};

/** Runs `t3 progress ...` and resolves with the exit code. */
export async function runProgressCommand(options: ProgressRunOptions): Promise<number> {
  const parsed = parseProgressArgs(options.args);
  if ("error" in parsed) {
    options.stderr.write(`t3 progress: ${parsed.error}\n${PROGRESS_USAGE}`);
    return 2;
  }
  const sender = options.send ?? createHttpSender(options.env);

  if (parsed.mode === "set") {
    if (typeof sender !== "function") {
      options.stderr.write(`t3 progress: ${sender.error}\n`);
      return 3;
    }
    const result = await sender({ items: [{ id: parsed.id, ...parsed.fields }] });
    if (!result.ok) {
      options.stderr.write(`t3 progress: ${result.error}\n`);
      return result.exitCode;
    }
    if (result.message.length > 0) options.stdout.write(`${result.message}\n`);
    return 0;
  }

  const send: SendUpdate =
    typeof sender === "function"
      ? sender
      : () => Promise.resolve({ ok: false, exitCode: 3, error: sender.error });
  const reporter = createProgressReporter({
    id: parsed.id,
    send,
    warn: (message) => options.stderr.write(`${message}\n`),
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
  });
  const parseLine = createProgressParser(parsed.parse);
  const onLine = (line: string) => {
    const progress = parseLine(line);
    if (progress !== undefined) reporter.progress(progress);
  };
  // A reader that went away (`| head`) must not crash the tracker or the command.
  const ignoreWriteError = () => {};
  options.stdout.on("error", ignoreWriteError);
  options.stderr.on("error", ignoreWriteError);

  if (parsed.mode === "pipe") {
    // Counts only fill the overall bar while the item is running.
    reporter.mark({ status: "running" });
    const lines = createLineSplitter(onLine);
    await new Promise<void>((resolve) => {
      options.stdin.on("data", (chunk: Buffer | string) => lines.write(chunk));
      options.stdin.on("end", resolve);
      options.stdin.on("error", () => resolve());
      options.stdin.pipe(options.stdout, { end: false });
    });
    lines.end();
    await reporter.finish();
    options.stdout.off("error", ignoreWriteError);
    options.stderr.off("error", ignoreWriteError);
    return 0;
  }

  // Old counts from an earlier run of the same item would otherwise show until the first match.
  reporter.mark({
    status: "running",
    completed: null,
    total: null,
    detail: "",
    ...(parsed.label === undefined ? {} : { label: parsed.label }),
  });
  const [file, ...commandArgs] = withParentDeathSignal(parsed.command);
  const exitCode = await new Promise<number>((resolve) => {
    const child = NodeChildProcess.spawn(file!, commandArgs, {
      stdio: ["inherit", "pipe", "pipe"],
    });
    options.onChild?.(child);
    const outLines = createLineSplitter(onLine);
    const errLines = createLineSplitter(onLine);
    child.stdout.on("data", (chunk: Buffer) => outLines.write(chunk));
    child.stderr.on("data", (chunk: Buffer) => errLines.write(chunk));
    child.stdout.pipe(options.stdout, { end: false });
    child.stderr.pipe(options.stderr, { end: false });
    child.on("error", (error) => {
      options.stderr.write(`t3 progress: could not start ${file}: ${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => {
      outLines.end();
      errLines.end();
      resolve(code ?? 128 + (signal === null ? 0 : (SIGNAL_NUMBERS[signal] ?? 0)));
    });
  });
  const stoppedBy = options.stoppedBy?.();
  await reporter.finish(
    stoppedBy === undefined
      ? { status: exitCode === 0 ? "done" : "failed" }
      : { status: "failed", detail: `t3 progress was stopped by ${stoppedBy}` },
  );
  options.stdout.off("error", ignoreWriteError);
  options.stderr.off("error", ignoreWriteError);
  return exitCode;
}

const FORWARDED_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/** `t3 progress ...` before the CLI graph loads. Ends the process with the command's exit code. */
export async function runProgressCliFastPath(args: ReadonlyArray<string>): Promise<void> {
  let child: { kill(signal?: NodeJS.Signals): boolean } | undefined;
  let stoppedBy: NodeJS.Signals | undefined;
  const handlers = FORWARDED_SIGNALS.map((signal) => {
    // The wrapped command decides how to stop; its exit code then ends this process.
    const handler = () => {
      stoppedBy ??= signal;
      if (child === undefined) process.exit(128 + (SIGNAL_NUMBERS[signal] ?? 0));
      child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  const code = await runProgressCommand({
    args,
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    onChild: (spawned) => {
      child = spawned;
    },
    stoppedBy: () => stoppedBy,
  });
  for (const [signal, handler] of handlers) process.off(signal, handler);
  process.exitCode = code;
}
