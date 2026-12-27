// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- the process, its socket and its files outlive this server, so they are plain Node resources.
/**
 * A Codex app-server that listens on a Unix socket in its own session (Linux), so the next T3 server
 * can connect to it and take its running turns over. `state.json` holds what Codex cannot tell it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import { adoptMcpCredential } from "../../mcp/McpSessionRegistry.ts";
import * as DetachedProcess from "./claudeDetachedCli.ts";

const DIRECTORY = "codex-servers";
const DETACHED_ID_ENV = "T3CODE_CODEX_DETACHED_ID";
// Linux limits a socket path to 107 bytes.
const MAX_SOCKET_PATH = 107;
const CONNECT_TIMEOUT_MS = 20_000;
const CONNECT_RETRY_MS = 50;
const FORCE_KILL_MS = 2_000;
// A turn no thread took back by then (its thread was settled or deleted) is stopped.
const UNCLAIMED_STOP_MS = 15 * 60 * 1_000;
const ABANDON_TIMEOUT_MS = 10_000;
const STDERR_TAIL_BYTES = 8 * 1024;
const OWN_REQUEST_PREFIX = "t3-detached-";
// Codex closes the connection, which every thread shares, on a larger frame or message.
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 60 * 1024 * 1024;
const TOO_LARGE_ERROR = { code: -32600, message: "This message is too large for Codex." };
const RELEASED_ERROR = { code: -32000, message: "T3 Code is restarting." };

// The launcher waits only to report the exit. `setsid` keeps the app-server out of its group.
const LAUNCH_SCRIPT = [
  "dir=$1; shift",
  'setsid "$@" </dev/null >/dev/null 2>>"$dir/err" &',
  'cli=$!; echo "$cli" >"$dir/pid.tmp" && mv "$dir/pid.tmp" "$dir/pid"',
  'wait "$cli"',
].join("\n");

interface TurnState {
  readonly turnId: string;
  readonly startedAt: number | null;
  /** Items this server already recorded, so a takeover does not record them twice. */
  readonly done: Array<string>;
  /** Codex runs subagents of its own here, which a takeover cannot follow. */
  subagents: boolean;
}

interface Credentials {
  readonly mcp: string | undefined;
  readonly shell: string | undefined;
}

interface ThreadState {
  /** The T3 thread; absent on threads Codex opened itself, such as its subagents. */
  threadId?: string;
  /** Every credential the loaded thread may still hold, newest last. */
  credentials: Array<Credentials>;
  turn?: TurnState;
}

type State = Record<string, ThreadState>;

interface Meta {
  readonly version: 1;
  readonly id: string;
  readonly providerSessionId: string;
  readonly unit: string | undefined;
}

interface Entry {
  readonly directory: string;
  readonly meta: Meta;
  readonly pid: number;
}

type Frame = {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: any;
  readonly result?: any;
  readonly error?: unknown;
};

export const detachedCodexRoot = (stateDir: string) => NodePath.join(stateDir, DIRECTORY);

const readJson = <A>(path: string): A | undefined => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as A;
  } catch {
    return undefined;
  }
};

const writeFileAtomic = (path: string, text: string) => {
  NodeFS.writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  NodeFS.renameSync(`${path}.tmp`, path);
};

const isLive = (pid: number, id: string) =>
  DetachedProcess.processStartTime(pid) !== undefined &&
  DetachedProcess.environHas(pid, `${DETACHED_ID_ENV}=${id}`);

const readPid = (directory: string) => {
  try {
    const pid = Number(NodeFS.readFileSync(NodePath.join(directory, "pid"), "utf8").trim());
    return Number.isInteger(pid) && pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
};

/** Every live app-server under `root`. The directories of dead ones without an owner are removed. */
function scan(root: string): ReadonlyArray<Entry> {
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(root);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const directory = NodePath.join(root, name);
    const meta = readJson<Meta>(NodePath.join(directory, "meta.json"));
    const pid = readPid(directory);
    if (meta?.version === 1 && pid !== undefined && isLive(pid, meta.id))
      return [{ directory, meta, pid }];
    if (!DetachedProcess.ownerIsLive(directory))
      NodeFS.rmSync(directory, { recursive: true, force: true });
    return [];
  });
}

const canTakeOver = (thread: ThreadState | undefined) =>
  thread?.threadId !== undefined && thread.turn !== undefined && !thread.turn.subagents;

export interface LiveCodexTurn {
  readonly threadId: string;
  readonly nativeThreadId: string;
}

/** The turns a live app-server runs that the next server can take over. */
export const liveDetachedCodexTurns = (root: string): ReadonlyArray<LiveCodexTurn> =>
  scan(root).flatMap(({ directory }) =>
    Object.entries(readJson<State>(NodePath.join(directory, "state.json")) ?? {}).flatMap(
      ([nativeThreadId, thread]) =>
        canTakeOver(thread) ? [{ threadId: thread.threadId!, nativeThreadId }] : [],
    ),
  );

const connections = new Set<DetachedCodexServer>();

/** Leaves the app-servers running for the next server. Called once this server is stopping. */
export function releaseDetachedCodexServers() {
  for (const connection of connections) if (connection.hasTurnToHandOver) connection.release();
}

const hashBearer = (value: unknown) =>
  typeof value === "string" && value.startsWith("Bearer ")
    ? NodeCrypto.createHash("sha256").update(value.slice("Bearer ".length)).digest("hex")
    : undefined;

export interface DetachedCodexConfigKeys {
  readonly threadId: string;
  readonly mcpServer: string;
  readonly shellAuthorization: string;
}

export interface TakenOverTurn {
  readonly turnId: string;
  /** Seconds, as Codex reports it. */
  readonly startedAt: number | null;
  /** Lets the turn's held notifications through. Call it once the turn is registered. */
  readonly release: () => void;
}

export class DetachedCodexServer {
  readonly pid: number;
  readonly unit: string | undefined;
  readonly exited: Promise<void>;
  /** Receives each message as one line. */
  onLine: (line: string) => void = () => {};
  private readonly directory: string;
  private readonly keys: DetachedCodexConfigKeys;
  private readonly socket: NodeWS.WebSocket;
  private readonly state: State;
  /** Threads whose running turn waits for its run, with the messages that arrived meanwhile. */
  private readonly takeovers = new Map<string, { turn: TurnState; held: Array<string> | null }>();
  private readonly loads = new Map<string | number, Frame["params"]>();
  private readonly ownRequests = new Map<string, () => void>();
  private readonly turnEnds = new Map<string, () => void>();
  private readonly unclaimedTimer: NodeJS.Timeout | undefined;
  private nextOwnRequest = 0;
  private saving = false;
  private released = false;
  private settleExit = () => {};

  constructor(entry: Entry, socket: NodeWS.WebSocket, keys: DetachedCodexConfigKeys) {
    this.pid = entry.pid;
    this.unit = entry.meta.unit;
    this.directory = entry.directory;
    this.socket = socket;
    this.keys = keys;
    this.state = readJson<State>(NodePath.join(entry.directory, "state.json")) ?? {};
    this.exited = new Promise((resolve) => (this.settleExit = resolve));
    NodeFS.writeFileSync(NodePath.join(entry.directory, "owner"), DetachedProcess.serverIdentity());
    const leftover = Object.entries(this.state);
    for (const [nativeThreadId, thread] of leftover) {
      if (canTakeOver(thread))
        this.takeovers.set(nativeThreadId, { turn: thread.turn!, held: null });
    }
    socket.on("message", (data) => this.receive(data.toString()));
    socket.on("error", () => {});
    socket.on("close", () => {
      if (!this.released) this.settleExit();
    });
    if (this.takeovers.size > 0) {
      this.unclaimedTimer = setTimeout(() => {
        for (const nativeThreadId of this.takeovers.keys()) void this.abandon(nativeThreadId);
      }, UNCLAIMED_STOP_MS);
      this.unclaimedTimer.unref();
    }
    connections.add(this);
  }

  /** Stops leftover turns nothing can take over. Codex accepts requests only once initialized. */
  private stopLostTurns() {
    for (const [nativeThreadId, thread] of Object.entries(this.state)) {
      if (thread.turn === undefined || this.takeovers.has(nativeThreadId)) continue;
      void this.request("turn/interrupt", { threadId: nativeThreadId, turnId: thread.turn.turnId });
      delete thread.turn;
    }
    this.save();
  }

  readonly send = (line: string) => {
    const frame = JSON.parse(line) as Frame;
    if (this.released) {
      if (frame.id !== undefined && frame.method !== undefined)
        this.onLine(JSON.stringify({ id: frame.id, error: RELEASED_ERROR }));
      return;
    }
    const { id, method } = frame;
    if (id !== undefined && /^thread\/(start|resume|fork)$/.test(method ?? "")) {
      this.loads.set(id, frame.params);
      if (method === "thread/resume" && this.takeovers.has(frame.params.threadId)) {
        // The turns come with the subscription, so nothing falls between them and later messages.
        this.write(
          JSON.stringify({ ...frame, params: { ...frame.params, excludeTurns: false } }),
          id,
        );
        return;
      }
    }
    this.write(line, id);
    if (method === "initialized") this.stopLostTurns();
  };

  private write(line: string, id?: Frame["id"]) {
    // Shorter lines cannot reach the frame limit, whatever their characters take in UTF-8.
    if (line.length * 3 <= MAX_FRAME_BYTES) return this.socket.send(line);
    const bytes = Buffer.from(line);
    if (bytes.length > MAX_MESSAGE_BYTES) {
      if (id !== undefined) this.receive(JSON.stringify({ id, error: TOO_LARGE_ERROR }));
      return;
    }
    for (let start = 0; start < bytes.length; start += MAX_FRAME_BYTES) {
      const end = start + MAX_FRAME_BYTES;
      this.socket.send(bytes.subarray(start, end), { binary: false, fin: end >= bytes.length });
    }
  }

  private request(method: string, params: unknown) {
    return new Promise<void>((resolve) => {
      const id = `${OWN_REQUEST_PREFIX}${this.nextOwnRequest++}`;
      this.ownRequests.set(id, resolve);
      this.write(JSON.stringify({ id, method, params }));
    });
  }

  private receive(line: string) {
    if (this.released) return;
    // Streaming deltas are most of the traffic and need no parsing unless their thread is held.
    const holding = [...this.takeovers.values()].some(({ held }) => held !== null);
    if (
      !holding &&
      this.loads.size === 0 &&
      this.ownRequests.size === 0 &&
      !/"method":"(?:turn\/(?:started|completed)|item\/(?:started|completed)|thread\/closed)"/.test(
        line,
      )
    ) {
      this.onLine(line);
      return;
    }
    const frame = JSON.parse(line) as Frame;
    if (frame.method === undefined && frame.id !== undefined) {
      const own = this.ownRequests.get(String(frame.id));
      if (own !== undefined) {
        this.ownRequests.delete(String(frame.id));
        own();
        return;
      }
      const load = this.loads.get(frame.id);
      if (load !== undefined) {
        this.loads.delete(frame.id);
        if (typeof frame.result?.thread?.id === "string") {
          this.recordLoad(frame.result.thread.id, load);
          if (this.takeovers.has(frame.result.thread.id)) {
            const { thread } = frame.result;
            this.onLine(
              JSON.stringify({
                ...frame,
                result: { ...frame.result, thread: { ...thread, turns: [] } },
              }),
            );
            this.hold(thread.id, thread.turns ?? []);
            return;
          }
        }
      }
      this.onLine(line);
      return;
    }
    const nativeThreadId = frame.params?.threadId;
    const held = this.takeovers.get(nativeThreadId)?.held;
    if (held != null) held.push(line);
    else this.forward(line, frame);
  }

  /** Records what the frame settles, then hands it on. */
  private forward(line: string, frame: Frame) {
    this.track(frame);
    this.onLine(line);
  }

  private track({ method, params }: Frame) {
    if (method === undefined || typeof params?.threadId !== "string") return;
    const thread = (this.state[params.threadId] ??= { credentials: [] });
    if (method === "turn/started") {
      thread.turn = {
        turnId: params.turn.id,
        startedAt: params.turn.startedAt ?? null,
        done: [],
        subagents: false,
      };
    } else if (method === "turn/completed") {
      this.turnEnds.get(params.turn.id)?.();
      if (thread.turn?.turnId !== params.turn.id) return;
      delete thread.turn;
    } else if (method === "thread/closed") {
      delete this.state[params.threadId];
    } else if (method === "item/started" || method === "item/completed") {
      if (thread.turn?.turnId !== params.turnId) return;
      const { type } = params.item;
      if (type === "collabAgentToolCall" || type === "subAgentActivity")
        thread.turn!.subagents = true;
      else if (method === "item/completed") thread.turn!.done.push(params.item.id);
      else return;
    } else return;
    this.save();
  }

  private recordLoad(nativeThreadId: string, params: Frame["params"]) {
    const config = params?.config ?? {};
    const current: Credentials = {
      mcp: hashBearer(config[this.keys.mcpServer]?.http_headers?.Authorization),
      shell: hashBearer(config[this.keys.shellAuthorization]),
    };
    const thread = (this.state[nativeThreadId] ??= { credentials: [] });
    const threadId = config[this.keys.threadId];
    if (typeof threadId === "string") thread.threadId = threadId;
    // A thread that stayed loaded keeps the credentials it was loaded with.
    for (const old of thread.credentials) {
      adoptMcpCredential(old.mcp, current.mcp);
      adoptMcpCredential(old.shell, current.shell);
    }
    if (
      !thread.credentials.some(({ mcp, shell }) => mcp === current.mcp && shell === current.shell)
    )
      thread.credentials = [...thread.credentials, current].slice(-8);
    this.save();
  }

  /** Queues what the turn did while no server listened, ahead of everything it still sends. */
  private hold(nativeThreadId: string, turns: ReadonlyArray<any>) {
    const takeover = this.takeovers.get(nativeThreadId)!;
    const turn = turns.find((candidate) => candidate.id === takeover.turn.turnId);
    if (turn === undefined) {
      this.takeovers.delete(nativeThreadId);
      delete this.state[nativeThreadId]?.turn;
      this.save();
      return;
    }
    const now = Date.now();
    const common = { threadId: nativeThreadId, turnId: turn.id };
    const ended = turn.status !== "inProgress";
    takeover.held = [
      ...turn.items
        .filter((item: any) => !takeover.turn.done.includes(item.id))
        .map((item: any) =>
          !ended && item.status === "inProgress"
            ? { method: "item/started", params: { ...common, item, startedAtMs: now } }
            : { method: "item/completed", params: { ...common, item, completedAtMs: now } },
        ),
      ...(ended ? [{ method: "turn/completed", params: { threadId: nativeThreadId, turn } }] : []),
    ].map((frame) => JSON.stringify(frame));
  }

  /** The running turn a restart continuation takes over instead of starting one. */
  readonly take = (nativeThreadId: string): TakenOverTurn | undefined => {
    const takeover = this.takeovers.get(nativeThreadId);
    if (takeover?.held == null) return undefined;
    return {
      turnId: takeover.turn.turnId,
      startedAt: takeover.turn.startedAt,
      release: () => this.releaseHeld(nativeThreadId),
    };
  };

  private releaseHeld(nativeThreadId: string) {
    const held = this.takeovers.get(nativeThreadId)?.held;
    this.takeovers.delete(nativeThreadId);
    if (this.takeovers.size === 0) clearTimeout(this.unclaimedTimer);
    for (const line of held ?? []) this.forward(line, JSON.parse(line) as Frame);
  }

  /** Stops a running turn its thread no longer continues, before the thread starts another. */
  readonly abandon = async (nativeThreadId: string) => {
    const takeover = this.takeovers.get(nativeThreadId);
    if (takeover === undefined) return;
    const { turnId } = takeover.turn;
    let timer: NodeJS.Timeout | undefined;
    const ended = new Promise<void>((resolve) => {
      this.turnEnds.set(turnId, resolve);
      timer = setTimeout(resolve, ABANDON_TIMEOUT_MS);
    });
    // Its messages reach the adapter without a run, which ignores them.
    this.releaseHeld(nativeThreadId);
    if (this.state[nativeThreadId]?.turn?.turnId === turnId) {
      await this.request("turn/interrupt", { threadId: nativeThreadId, turnId });
      await ended;
    }
    clearTimeout(timer);
    this.turnEnds.delete(turnId);
  };

  private save() {
    if (this.saving) return;
    this.saving = true;
    queueMicrotask(() => {
      this.saving = false;
      if (this.released) return;
      try {
        writeFileAtomic(NodePath.join(this.directory, "state.json"), JSON.stringify(this.state));
      } catch {}
    });
  }

  readonly stderrTail = () => {
    try {
      return NodeFS.readFileSync(NodePath.join(this.directory, "err"))
        .subarray(-STDERR_TAIL_BYTES)
        .toString();
    } catch {
      return "";
    }
  };

  /** Without one, the app-server stops with this server and the next one starts its own. */
  get hasTurnToHandOver() {
    return Object.values(this.state).some(canTakeOver);
  }

  get isReleased() {
    return this.released;
  }

  release() {
    if (this.released) return;
    try {
      writeFileAtomic(NodePath.join(this.directory, "state.json"), JSON.stringify(this.state));
      NodeFS.rmSync(NodePath.join(this.directory, "owner"), { force: true });
    } catch {}
    this.released = true;
    this.close();
  }

  private close() {
    clearTimeout(this.unclaimedTimer);
    connections.delete(this);
    this.socket.terminate();
  }

  /** Ends the app-server, unless it was released to the next server. */
  readonly stop = async () => {
    if (this.released) return;
    this.close();
    const alive = () => DetachedProcess.processStartTime(this.pid) !== undefined;
    signal(this.pid, "SIGTERM");
    for (let waited = 0; waited < FORCE_KILL_MS && alive(); waited += CONNECT_RETRY_MS)
      await sleep(CONNECT_RETRY_MS);
    if (alive()) signal(this.pid, "SIGKILL");
    NodeFS.rmSync(this.directory, { recursive: true, force: true });
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    signalProcessGroup(pid, name);
  } catch {}
};

/** Stops the app-servers no session took back by then, such as those of an idle instance. */
export function reapUnclaimedDetachedCodex(root: string) {
  if (scan(root).length === 0) return;
  setTimeout(() => {
    for (const { directory, pid } of scan(root)) {
      if (DetachedProcess.ownerIsLive(directory)) continue;
      signal(pid, "SIGKILL");
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, UNCLAIMED_STOP_MS).unref();
}

const connectOnce = (path: string) =>
  new Promise<NodeWS.WebSocket | undefined>((resolve) => {
    const socket = new NodeWS.WebSocket(`ws+unix://${path}:/`, {
      perMessageDeflate: false,
      maxPayload: 0,
    });
    socket.once("open", () => {
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", () => resolve(undefined));
  });

const connect = async (directory: string, running: () => boolean) => {
  const path = NodePath.join(directory, "s");
  for (const deadline = Date.now() + CONNECT_TIMEOUT_MS; Date.now() < deadline;) {
    if (NodeFS.existsSync(path)) {
      const socket = await connectOnce(path);
      if (socket !== undefined) return socket;
    }
    if (!running()) return undefined;
    await sleep(CONNECT_RETRY_MS);
  }
  return undefined;
};

export interface OpenDetachedCodexOptions {
  readonly root: string;
  readonly providerSessionId: string;
  readonly keys: DetachedCodexConfigKeys;
}

/** Connects to the app-server a previous server left for this session. */
export async function reattachDetachedCodex(
  options: OpenDetachedCodexOptions,
): Promise<DetachedCodexServer | undefined> {
  for (const entry of scan(options.root)) {
    if (
      entry.meta.providerSessionId !== options.providerSessionId ||
      DetachedProcess.ownerIsLive(entry.directory)
    )
      continue;
    const socket = await connect(entry.directory, () => isLive(entry.pid, entry.meta.id));
    if (socket !== undefined) return new DetachedCodexServer(entry, socket, options.keys);
    signal(entry.pid, "SIGKILL");
  }
  return undefined;
}

/** Starts an app-server that outlives this server, or nothing when it cannot listen on a socket. */
export async function launchDetachedCodex(
  options: OpenDetachedCodexOptions & {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
    readonly unit: string | undefined;
  },
): Promise<DetachedCodexServer | undefined> {
  const id = NodeCrypto.randomBytes(4).toString("hex");
  const directory = NodePath.join(options.root, id);
  const path = NodePath.join(directory, "s");
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH) return undefined;
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const meta: Meta = {
    version: 1,
    id,
    providerSessionId: options.providerSessionId,
    unit: options.unit,
  };
  NodeFS.writeFileSync(NodePath.join(directory, "owner"), DetachedProcess.serverIdentity());
  NodeFS.writeFileSync(NodePath.join(directory, "meta.json"), JSON.stringify(meta), {
    mode: 0o600,
  });
  let running = true;
  const launcher = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      LAUNCH_SCRIPT,
      "t3-codex",
      directory,
      options.command,
      ...options.args,
      "--listen",
      `unix://${path}`,
    ],
    { env: { ...options.env, [DETACHED_ID_ENV]: id }, stdio: "ignore", detached: true },
  );
  launcher.once("error", () => (running = false));
  launcher.once("exit", () => (running = false));
  launcher.unref();
  const socket = await connect(directory, () => running);
  const pid = readPid(directory);
  if (socket !== undefined && pid !== undefined)
    return new DetachedCodexServer({ directory, meta, pid }, socket, options.keys);
  socket?.terminate();
  if (pid !== undefined) signal(pid, "SIGKILL");
  NodeFS.rmSync(directory, { recursive: true, force: true });
  return undefined;
}
