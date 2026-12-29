// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- the SDK's synchronous spawn hook drives Node streams over files that outlive the server.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import type * as LaunchedChild from "../../process/launchedChild.ts";

/**
 * A Claude CLI that outlives the server: stdin is a FIFO it holds open itself and stdout is a
 * file, so its background shells and Monitors survive a restart and the next server takes over.
 * `offset` is the stdout byte (at a line boundary) the last server consumed.
 */

const DIRECTORY = "claude-cli";
// Present in the CLI's environment only, so a reused pid never passes for the CLI.
const DETACHED_ID_ENV = "T3CODE_CLAUDE_DETACHED_ID";
const SHELL_AUTHORIZATION_ENV = "T3CODE_AGENT_SHELL_AUTHORIZATION";
const READ_CHUNK = 256 * 1024;
const TAIL_FALLBACK_MS = 500;
const LIVENESS_POLL_MS = 1_000;
const OFFSET_FLUSH_MS = 250;
// How much of a reattached CLI's stdout is read back to tell whether a turn is running.
const IDLE_SCAN_BYTES = 1024 * 1024;

// `setsid` leaves the launcher's process group, which the launcher kills when the server goes.
// A background child of a non-interactive shell is no group leader, so setsid execs in place
// and `$!` is the CLI. The FIFO is opened read-write so the CLI never reads EOF between servers.
const LAUNCH_SCRIPT = [
  'dir=$1; mkfifo -m 600 "$dir/in" || exit 126',
  'cd -P -- "$2" || exit 125',
  "shift 2",
  'setsid "$@" 0<>"$dir/in" >>"$dir/out" 2>>"$dir/err" &',
  'cli=$!; echo "$cli" >"$dir/pid.tmp" && mv "$dir/pid.tmp" "$dir/pid"',
  'echo "$cli"',
  'wait "$cli"; status=$?',
  'echo "exit $status"',
  'exit "$status"',
].join("\n");

export interface DetachedClaudeCliMeta {
  readonly version: 1;
  readonly id: string;
  readonly threadId: string;
  readonly sessionId: string | undefined;
  readonly shellTokenHash: string | undefined;
  readonly createdAt: string;
}

export interface DetachedClaudeCliEntry {
  readonly directory: string;
  readonly meta: DetachedClaudeCliMeta;
  readonly pid: number;
  /** The CLI's stdout ends a turn, so a reattach has nothing running to wait for. */
  readonly idle: boolean;
  /** The session its latest frames name, which `/clear` can move past the launch's. */
  readonly currentSessionId: string | undefined;
}

export const holdsSession = (entry: DetachedClaudeCliEntry, sessionId: string | null | undefined) =>
  sessionId != null && (entry.meta.sessionId === sessionId || entry.currentSessionId === sessionId);

export const detachedClaudeCliRoot = (stateDir: string) => NodePath.join(stateDir, DIRECTORY);

const readText = (path: string) => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export const processStartTime = (pid: number) => {
  const stat = readText(`/proc/${pid}/stat`);
  if (stat === undefined) return undefined;
  // Fields after the parenthesised command name; state is the first, start time the 20th.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
};

export const environHas = (pid: number, entry: string) => {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/environ`)
      .toString("latin1")
      .split("\0")
      .includes(entry);
  } catch {
    return false;
  }
};

const isLiveCli = (pid: number, id: string) =>
  processStartTime(pid) !== undefined && environHas(pid, `${DETACHED_ID_ENV}=${id}`);

export const serverIdentity = () => `${process.pid} ${processStartTime(process.pid) ?? ""}`;

export const ownerIsLive = (directory: string) => {
  const owner = readText(NodePath.join(directory, "owner"))?.trim();
  if (owner === undefined || owner.length === 0) return false;
  const [pid, startTime] = owner.split(" ");
  const ownerPid = Number(pid);
  return Number.isInteger(ownerPid) && ownerPid > 1 && processStartTime(ownerPid) === startTime;
};

const readMeta = (directory: string): DetachedClaudeCliMeta | undefined => {
  try {
    const meta = JSON.parse(NodeFS.readFileSync(NodePath.join(directory, "meta.json"), "utf8"));
    return meta?.version === 1 && typeof meta.id === "string" && typeof meta.threadId === "string"
      ? meta
      : undefined;
  } catch {
    return undefined;
  }
};

const sha256Hex = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** The hash the MCP registry keys the agent shell credential by, from the CLI's environment. */
export const shellTokenHashFromEnvironment = (
  env: Readonly<Record<string, string | undefined>>,
) => {
  const value = env[SHELL_AUTHORIZATION_ENV];
  return value?.startsWith("Bearer ") ? sha256Hex(value.slice("Bearer ".length)) : undefined;
};

/** The session a CLI launch continues or starts, from its argv. */
const claudeSessionIdFromArgs = (args: ReadonlyArray<string>) => {
  for (const [index, arg] of args.entries()) {
    for (const flag of ["--resume", "--session-id"]) {
      if (arg === flag) return args[index + 1];
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    }
  }
  return undefined;
};

type ClaudeFrame = {
  readonly type?: unknown;
  readonly parent_tool_use_id?: unknown;
  readonly subtype?: unknown;
  readonly session_id?: unknown;
};

/**
 * Whether the last root frame on stdout ends a turn, where that turn's result starts, and the
 * session the frames name.
 */
function scanStdout(path: string): {
  readonly idle: boolean;
  readonly lastResultStart: number;
  readonly sessionId: string | undefined;
} {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(path, "r");
    const size = NodeFS.fstatSync(fd).size;
    const length = Math.min(size, IDLE_SCAN_BYTES);
    const buffer = Buffer.alloc(length);
    NodeFS.readSync(fd, buffer, 0, length, size - length);
    const starts: Array<number> = [];
    const lines: Array<string> = [];
    let lineStart = 0;
    for (let index = buffer.indexOf(10); index !== -1; index = buffer.indexOf(10, lineStart)) {
      starts.push(size - length + lineStart);
      lines.push(buffer.toString("utf8", lineStart, index));
      lineStart = index + 1;
    }
    let idle: boolean | undefined;
    let lastResultStart = -1;
    let sessionId: string | undefined;
    for (let index = lines.length - 1; index >= 0; index--) {
      let frame: ClaudeFrame;
      try {
        frame = JSON.parse(lines[index]!);
      } catch {
        continue;
      }
      if (sessionId === undefined && typeof frame.session_id === "string")
        sessionId = frame.session_id;
      if (frame.type === "result" && lastResultStart === -1) lastResultStart = starts[index]!;
      if (idle === undefined) {
        if (frame.type === "result") idle = true;
        else if (
          ((frame.type === "assistant" || frame.type === "user" || frame.type === "stream_event") &&
            frame.parent_tool_use_id == null) ||
          (frame.type === "system" && frame.subtype === "init")
        )
          idle = false;
      }
      if (idle !== undefined && sessionId !== undefined && lastResultStart !== -1) break;
    }
    return { idle: idle ?? true, lastResultStart, sessionId };
  } catch {
    return { idle: true, lastResultStart: -1, sessionId: undefined };
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
}

const readOffset = (directory: string) => {
  const offset = Number(readText(NodePath.join(directory, "offset"))?.trim() ?? 0);
  return Number.isFinite(offset) && offset >= 0 ? offset : 0;
};

/**
 * The background tasks the CLI had running where the last server stopped reading. The CLI only
 * announces changes, so whoever takes it over would otherwise believe it has none.
 */
export function runningBackgroundTaskIds(entry: DetachedClaudeCliEntry): ReadonlySet<string> {
  const marker = '"background_tasks_changed"';
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(NodePath.join(entry.directory, "out"), "r");
    let end = readOffset(entry.directory);
    // The start of a line whose rest was in the chunk read before.
    let tail = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - READ_CHUNK);
      const chunk = Buffer.alloc(end - start);
      NodeFS.readSync(fd, chunk, 0, chunk.length, start);
      const text = Buffer.concat([chunk, tail]);
      const firstLine = start === 0 ? 0 : text.indexOf(10) + 1;
      if (start > 0 && firstLine === 0) {
        tail = text;
        end = start;
        continue;
      }
      const lines = text.toString("utf8", firstLine).split("\n");
      for (const line of lines.toReversed()) {
        if (!line.includes(marker)) continue;
        try {
          const frame = JSON.parse(line);
          if (frame.type !== "system" || frame.subtype !== "background_tasks_changed") continue;
          return new Set(
            frame.tasks.flatMap((task: { readonly task_id?: unknown }) =>
              typeof task.task_id === "string" ? [task.task_id] : [],
            ),
          );
        } catch {}
      }
      tail = text.subarray(0, firstLine);
      end = start;
    }
  } catch {
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
  return new Set();
}

const removeDirectory = (directory: string) => {
  try {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  } catch {}
};

/**
 * Live CLIs a previous server left, read once per server. Entries a live server owns are left
 * alone; dead ones are removed.
 */
export function scanDetachedClaudeClis(
  root: string,
  options: { readonly includeOwned?: boolean } = {},
): Map<string, DetachedClaudeCliEntry> {
  const found = new Map<string, DetachedClaudeCliEntry>();
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(root);
  } catch {
    return found;
  }
  for (const name of names) {
    const directory = NodePath.join(root, name);
    const owned = ownerIsLive(directory);
    if (owned && options.includeOwned !== true) continue;
    const meta = readMeta(directory);
    const pid = Number(readText(NodePath.join(directory, "pid"))?.trim());
    if (meta === undefined || !Number.isInteger(pid) || pid < 2 || !isLiveCli(pid, meta.id)) {
      if (!owned) removeDirectory(directory);
      continue;
    }
    const scan = scanStdout(NodePath.join(directory, "out"));
    found.set(meta.id, { directory, meta, pid, idle: scan.idle, currentSessionId: scan.sessionId });
  }
  return found;
}

// A CLI no thread took back by then (its thread was deleted, or never ran again) is stopped.
const UNCLAIMED_REAP_MS = 15 * 60 * 1_000;
const leftoversByRoot = new Map<string, Map<string, DetachedClaudeCliEntry>>();

/** The CLIs a previous server left under `root`, scanned once per server. */
function leftoverDetachedClaudeClis(root: string): Map<string, DetachedClaudeCliEntry> {
  let leftovers = leftoversByRoot.get(root);
  if (leftovers === undefined) {
    leftovers = scanDetachedClaudeClis(root);
    leftoversByRoot.set(root, leftovers);
    if (leftovers.size > 0) {
      const scanned = leftovers;
      setTimeout(() => {
        for (const entry of scanned.values()) killDetachedClaudeCli(entry);
        scanned.clear();
      }, UNCLAIMED_REAP_MS).unref?.();
    }
  }
  return leftovers;
}

/**
 * Every live CLI under `root`, read fresh from disk. Recovery runs both in the stopping server,
 * which still owns the CLIs it is about to release, and in the next one.
 */
export const liveDetachedClaudeClis = (root: string): ReadonlyArray<DetachedClaudeCliEntry> => [
  ...scanDetachedClaudeClis(root, { includeOwned: true }).values(),
];

/**
 * Takes the thread's leftover CLI for `sessionId`. Any other CLI left for the thread is stopped,
 * so two processes never work on one session.
 */
export function claimLeftoverDetachedClaudeCli(
  root: string,
  threadId: string,
  sessionId: string | undefined,
): DetachedClaudeCliEntry | undefined {
  const leftovers = leftoverDetachedClaudeClis(root);
  let claimed: DetachedClaudeCliEntry | undefined;
  for (const [id, entry] of leftovers) {
    if (entry.meta.threadId !== threadId) continue;
    leftovers.delete(id);
    if (claimed === undefined && holdsSession(entry, sessionId) && isLiveCli(entry.pid, id)) {
      claimed = entry;
    } else {
      killDetachedClaudeCli(entry);
    }
  }
  return claimed;
}

/** Stops a CLI no server took back, and everything it started. */
function killDetachedClaudeCli(entry: DetachedClaudeCliEntry) {
  if (isLiveCli(entry.pid, entry.meta.id)) {
    try {
      signalProcessGroup(entry.pid, "SIGKILL");
    } catch {}
  }
  removeDirectory(entry.directory);
}

let releasingForShutdown = false;

/**
 * Called before a graceful server stop: from here on, closing a query lets its CLI keep running
 * for the next server instead of stopping it.
 */
export function releaseDetachedClaudeClisOnClose() {
  releasingForShutdown = true;
}

export const detachedClaudeClisReleasing = () => releasingForShutdown;

interface TailOptions {
  readonly path: string;
  readonly position: number;
  readonly onChunk: (chunk: Buffer, endPosition: number) => boolean;
  readonly onEnd: () => void;
  readonly finished: () => boolean;
}

/** Follows a file another process appends to, pausing while the reader applies backpressure. */
class FileTail {
  private fd: number | undefined;
  private position: number;
  private reading = false;
  private paused = false;
  private closed = false;
  private watcher: NodeFS.FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly options: TailOptions;

  constructor(options: TailOptions) {
    this.options = options;
    this.position = options.position;
    this.fd = NodeFS.openSync(options.path, "r");
    try {
      // Neither the watch nor the timer below may keep a stopping server alive.
      this.watcher = NodeFS.watch(options.path, { persistent: false }, () => this.pump());
      this.watcher.on("error", () => {});
    } catch {}
  }

  resume() {
    this.paused = false;
    this.pump();
  }

  pump() {
    if (this.closed || this.reading || this.paused || this.fd === undefined) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.reading = true;
    // Checked before the read, so bytes written up to the exit are always read before the end.
    const finished = this.options.finished();
    const buffer = Buffer.allocUnsafe(READ_CHUNK);
    NodeFS.read(this.fd, buffer, 0, READ_CHUNK, this.position, (error, bytesRead) => {
      this.reading = false;
      if (this.closed) return;
      if (error !== null || bytesRead === 0) {
        if (finished || error !== null) {
          this.close();
          this.options.onEnd();
          return;
        }
        this.timer = setTimeout(() => this.pump(), TAIL_FALLBACK_MS);
        this.timer.unref?.();
        return;
      }
      this.position += bytesRead;
      if (!this.options.onChunk(buffer.subarray(0, bytesRead), this.position)) {
        this.paused = true;
        return;
      }
      this.pump();
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.watcher?.close();
    if (this.fd !== undefined) NodeFS.close(this.fd, () => {});
    this.fd = undefined;
  }
}

export interface DetachedClaudeProcessOptions {
  readonly onStderr?: (text: string) => void;
  readonly onStderrClose?: () => void;
  /** Runs once the CLI has really exited, never when it is released for the next server. */
  readonly onExit?: () => void;
}

/**
 * The SDK's view of a detached CLI. Closing stdin asks the CLI to exit, as EOF would, unless the
 * server is stopping; then it releases the CLI for the next server.
 */
export class DetachedClaudeProcess extends NodeEvents.EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stdin: NodeStream.Writable;
  readonly stdout: NodeStream.Readable;
  private stdinFd: number | undefined;
  private stdinWaiters: Array<() => void> = [];
  private stdoutTail: FileTail | undefined;
  private stderrTail: FileTail | undefined;
  private exited = false;
  private released = false;
  private poll: ReturnType<typeof setInterval> | undefined;
  private offsetTimer: ReturnType<typeof setTimeout> | undefined;
  private committedOffset: number;
  private pendingLineStart: number;
  /** Stops what this server started to launch the CLI, which must not hold the server open. */
  onRelease: (() => void) | undefined;
  readonly directory: string;
  private readonly options: DetachedClaudeProcessOptions;

  constructor(
    directory: string,
    startOffset: number,
    options: DetachedClaudeProcessOptions,
    idleResult: string | undefined,
  ) {
    super();
    this.directory = directory;
    this.options = options;
    this.committedOffset = startOffset;
    this.pendingLineStart = startOffset;
    const self = this;
    this.stdin = new NodeStream.Writable({
      write(chunk: Buffer, encoding, callback) {
        if (
          self.stdinFd === undefined &&
          !self.exited &&
          !self.released &&
          self.pid === undefined
        ) {
          // The launch script makes the FIFO; writes wait until the CLI is running.
          self.stdinWaiters.push(() => this._write(chunk, encoding, callback));
          return;
        }
        const fd = self.stdinFd;
        if (fd === undefined) return callback();
        const writeAll = (offset: number) =>
          NodeFS.write(fd, chunk, offset, chunk.length - offset, null, (error, written) => {
            if (error) return callback(error);
            if (offset + written < chunk.length) return writeAll(offset + written);
            callback();
          });
        writeAll(0);
      },
      final(callback) {
        self.closeStdin();
        if (!self.exited && !releasingForShutdown) self.kill("SIGTERM");
        callback();
      },
    });
    this.stdin.on("error", () => {});
    let idlePending = idleResult !== undefined;
    this.stdout = new NodeStream.Readable({
      read() {
        self.stdoutTail?.resume();
      },
    });
    this.stdoutTail = new FileTail({
      path: NodePath.join(directory, "out"),
      position: startOffset,
      finished: () => this.exited,
      onChunk: (chunk, end) => {
        const lastNewline = chunk.lastIndexOf(10);
        if (lastNewline !== -1) this.pendingLineStart = end - chunk.length + lastNewline + 1;
        this.scheduleOffsetFlush();
        const more = this.stdout.push(chunk);
        return more;
      },
      onEnd: () => {
        this.flushOffset();
        this.stdout.push(null);
        if (this.exited) removeDirectory(directory);
      },
    });
    // The synthetic result follows everything the CLI wrote before the reattach.
    if (idlePending) {
      const injectWhenCaughtUp = () => {
        if (!idlePending) return;
        const size = NodeFS.statSync(NodePath.join(directory, "out")).size;
        if (this.pendingLineStart < size) return void setTimeout(injectWhenCaughtUp, 50);
        idlePending = false;
        this.stdout.push(Buffer.from(`${idleResult}\n`));
      };
      setTimeout(injectWhenCaughtUp, 0);
    }
    const stderrPath = NodePath.join(directory, "err");
    this.stderrTail = new FileTail({
      path: stderrPath,
      position: (() => {
        try {
          return startOffset === 0 ? 0 : NodeFS.statSync(stderrPath).size;
        } catch {
          return 0;
        }
      })(),
      finished: () => this.exited,
      onChunk: (chunk) => {
        options.onStderr?.(chunk.toString("utf8"));
        return true;
      },
      onEnd: () => options.onStderrClose?.(),
    });
    this.stdoutTail.pump();
    this.stderrTail.pump();
  }

  /** Sets the CLI's pid once known; a CLI this server did not start is watched by polling. */
  attach(pid: number, watch: boolean) {
    this.pid = pid;
    NodeFS.writeFileSync(NodePath.join(this.directory, "owner"), serverIdentity());
    if (this.stdinFd === undefined && !this.exited && !this.released) {
      // O_RDWR never blocks on a FIFO.
      try {
        this.stdinFd = NodeFS.openSync(
          NodePath.join(this.directory, "in"),
          NodeFS.constants.O_RDWR,
        );
      } catch {}
    }
    for (const waiter of this.stdinWaiters.splice(0)) waiter();
    if (!watch) return;
    const startTime = processStartTime(pid);
    this.poll = setInterval(() => {
      if (startTime === undefined || processStartTime(pid) !== startTime)
        this.markExited(null, null);
    }, LIVENESS_POLL_MS);
    this.poll.unref?.();
  }

  markExited(code: number | null, signal: NodeJS.Signals | null) {
    if (this.exited || this.released) return;
    this.exited = true;
    if (this.poll !== undefined) clearInterval(this.poll);
    // As before, the group goes with the CLI so its MCP servers stop.
    if (this.pid !== undefined) {
      try {
        signalProcessGroup(this.pid, "SIGKILL");
      } catch {}
    }
    this.closeStdin();
    this.exitCode = code;
    this.signalCode = signal;
    this.stdoutTail?.pump();
    this.stderrTail?.pump();
    this.options.onExit?.();
    this.emit("exit", code, signal);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (releasingForShutdown) {
      this.release();
      return true;
    }
    if (this.exited || this.pid === undefined) return false;
    this.killed = true;
    try {
      process.kill(this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  get isReleased() {
    return this.released;
  }

  /** Stops reading and writing, and leaves the CLI to the next server. */
  release() {
    if (this.released || this.exited) return;
    this.released = true;
    this.onRelease?.();
    if (this.poll !== undefined) clearInterval(this.poll);
    this.flushOffset();
    this.stdoutTail?.close();
    this.stderrTail?.close();
    this.closeStdin();
    try {
      NodeFS.rmSync(NodePath.join(this.directory, "owner"), { force: true });
    } catch {}
    this.exitCode = null;
    this.signalCode = "SIGTERM";
    this.stdout.push(null);
    this.emit("exit", null, "SIGTERM");
  }

  private closeStdin() {
    const fd = this.stdinFd;
    this.stdinFd = undefined;
    for (const waiter of this.stdinWaiters.splice(0)) waiter();
    if (fd !== undefined) NodeFS.close(fd, () => {});
  }

  private scheduleOffsetFlush() {
    if (this.offsetTimer !== undefined) return;
    this.offsetTimer = setTimeout(() => {
      this.offsetTimer = undefined;
      this.flushOffset();
    }, OFFSET_FLUSH_MS);
    this.offsetTimer.unref?.();
  }

  private flushOffset() {
    if (this.offsetTimer !== undefined) clearTimeout(this.offsetTimer);
    this.offsetTimer = undefined;
    if (this.pendingLineStart === this.committedOffset || this.exited) return;
    this.committedOffset = this.pendingLineStart;
    try {
      const path = NodePath.join(this.directory, "offset");
      NodeFS.writeFileSync(`${path}.tmp`, String(this.committedOffset));
      NodeFS.renameSync(`${path}.tmp`, path);
    } catch {}
  }
}

export interface LaunchDetachedClaudeOptions {
  readonly root: string;
  readonly threadId: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly spawn: LaunchedChild.Spawn;
  readonly process: DetachedClaudeProcessOptions;
}

/** Starts a CLI that outlives this server; its launcher's exit reports the CLI's. */
export function launchDetachedClaude(options: LaunchDetachedClaudeOptions): DetachedClaudeProcess {
  const id = NodeCrypto.randomUUID();
  const directory = NodePath.join(options.root, id);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const meta: DetachedClaudeCliMeta = {
    version: 1,
    id,
    threadId: options.threadId,
    sessionId: claudeSessionIdFromArgs(options.args),
    shellTokenHash: shellTokenHashFromEnvironment(options.env),
    createdAt: new Date().toISOString(),
  };
  NodeFS.writeFileSync(NodePath.join(directory, "meta.json"), JSON.stringify(meta), {
    mode: 0o600,
  });
  NodeFS.writeFileSync(NodePath.join(directory, "owner"), serverIdentity());
  NodeFS.writeFileSync(NodePath.join(directory, "out"), "", { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(directory, "err"), "", { mode: 0o600 });
  const cli = new DetachedClaudeProcess(directory, 0, options.process, undefined);
  const cwd = options.cwd ?? ".";
  const launcher = options.spawn(
    "/bin/sh",
    [
      "-c",
      LAUNCH_SCRIPT,
      "t3-claude",
      directory,
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      options.command,
      ...options.args,
    ],
    {
      env: { ...options.env, [DETACHED_ID_ENV]: id },
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
    },
  );
  // The launch script waits on the CLI only to report its exit; the CLI has its own session.
  cli.onRelease = () => void launcher.kill("SIGKILL");
  let reported = "";
  let sawExit = false;
  launcher.stdout?.setEncoding("utf8").on("data", (text: string) => {
    reported += text;
    const lines = reported.split("\n");
    reported = lines.pop() ?? "";
    for (const line of lines) {
      if (cli.pid === undefined && /^\d+$/.test(line)) {
        cli.attach(Number(line), false);
        cli.emit("spawn");
      } else if (line.startsWith("exit ")) {
        sawExit = true;
        const status = Number(line.slice(5));
        cli.markExited(
          status > 128 ? null : status,
          status > 128 ? signalName(status - 128) : null,
        );
      }
    }
  });
  launcher.once("error", (error: Error) => cli.emit("error", error));
  launcher.once("exit", (code: number | null) => {
    if (sawExit || cli.isReleased) return;
    // The launcher failed before the CLI ran, or was stopped while the CLI keeps running.
    if (cli.pid === undefined) cli.markExited(code ?? 1, null);
    else cli.attach(cli.pid, true);
  });
  return cli;
}

/** Takes over a CLI a previous server left. An idle one gets a synthetic empty result. */
export function reattachDetachedClaude(
  entry: DetachedClaudeCliEntry,
  options: DetachedClaudeProcessOptions & { readonly settleIdle: boolean },
): DetachedClaudeProcess {
  const outPath = NodePath.join(entry.directory, "out");
  const scan = scanStdout(outPath);
  // Only a CLI that was already idle when the last server stopped reading needs one; a turn
  // that ended since brings its own result in the replay.
  const startOffset = readOffset(entry.directory);
  const idleResult =
    options.settleIdle && scan.idle && scan.lastResultStart < startOffset
      ? JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 0,
          duration_api_ms: 0,
          num_turns: 0,
          result: "",
          stop_reason: null,
          session_id: scan.sessionId ?? entry.meta.sessionId ?? "",
          total_cost_usd: 0,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          uuid: NodeCrypto.randomUUID(),
        })
      : undefined;
  const cli = new DetachedClaudeProcess(entry.directory, startOffset, options, idleResult);
  cli.attach(entry.pid, true);
  queueMicrotask(() => cli.emit("spawn"));
  return cli;
}

function signalName(number: number): NodeJS.Signals | null {
  const signals: Record<string, number> = NodeOS.constants.signals;
  return (Object.keys(signals).find((name) => signals[name] === number) as NodeJS.Signals) ?? null;
}
