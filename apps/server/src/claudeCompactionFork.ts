// oxlint-disable effecttsgo/node-builtin-import -- runs in the plain Node history worker, without Effect services
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { claudeTranscriptLines } from "./orchestration-v2/Adapters/claudePreparedCompaction.ts";
import { field } from "./orchestration-v2/unknownField.ts";

const BOUNDARY = Buffer.from('"compact_boundary"');
const NEWLINE = Buffer.from("\n");

// Session state without a message id that Claude's own fork carries over.
const STATE_TYPES: ReadonlySet<unknown> = new Set([
  "content-replacement",
  "atis-latch",
  "tools-used",
  "data-flow-records",
  "data-flow-incomplete",
  "derived-from",
  "relocated",
]);

interface Line {
  readonly bytes: Uint8Array;
  readonly uuid: string | undefined;
  readonly parentUuid: unknown;
}

const parse = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The messages a boundary keeps from before it. */
function preservedUuids(boundary: unknown) {
  const metadata = field(boundary, "compactMetadata");
  const preserved = field(metadata, "preservedMessages");
  const uuids = field(preserved, "uuids");
  const all = field(preserved, "allUuids");
  const list = Array.isArray(uuids) ? uuids : all;
  if (Array.isArray(list)) {
    return {
      needed: new Set<unknown>(list),
      // This list also names messages Claude never wrote to the transcript.
      wanted: new Set<unknown>(Array.isArray(all) ? [...list, ...all] : list),
    };
  }
  // Older versions name only the ends of a segment.
  return preserved || field(metadata, "preservedSegment")
    ? undefined
    : { needed: new Set<unknown>(), wanted: new Set<unknown>() };
}

/**
 * The part of a transcript Claude still loads at `messageId`: from the compaction before it to
 * the next one, with the messages that compaction preserved. Undefined when the message is not
 * there or its branch started before that compaction.
 */
export async function claudeCompactionSegment(
  transcriptPath: string,
  messageId: string,
): Promise<ReadonlyArray<Uint8Array> | undefined> {
  let preserved: Array<Line> = [];
  let segment: Array<Line> = [];
  const state: Array<Uint8Array> = [];
  let complete = true;
  let found = false;
  let done = false;
  const add = (bytes: Uint8Array) => {
    if (done || bytes.length === 0) return;
    const entry = parse(bytes);
    if (entry === undefined) return;
    const uuid = stringOf(field(entry, "uuid"));
    if (
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes(BOUNDARY) &&
      field(entry, "type") === "system" &&
      field(entry, "subtype") === "compact_boundary"
    ) {
      if (found) {
        done = true;
        return;
      }
      const keep = preservedUuids(entry);
      preserved =
        keep === undefined
          ? []
          : [...preserved, ...segment].filter((line) => keep.wanted.has(line.uuid));
      const kept = new Set<unknown>(preserved.map((line) => line.uuid));
      complete = keep !== undefined && [...keep.needed].every((uuid) => kept.has(uuid));
      segment = [];
    } else if (STATE_TYPES.has(field(entry, "type"))) {
      state.push(Buffer.from(bytes));
      return;
    }
    // A chunk's lines share its memory; copy, or one kept line holds the whole chunk.
    segment.push({
      bytes: Buffer.from(bytes),
      uuid,
      parentUuid: field(entry, "parentUuid"),
    });
    if (uuid === messageId) found = true;
  };
  const lines = claudeTranscriptLines(add);
  for await (const chunk of NodeFS.createReadStream(transcriptPath, {
    highWaterMark: 1024 * 1024,
  })) {
    lines.push(chunk as Buffer);
    if (done) break;
  }
  add(lines.end());
  if (!found || !complete) return undefined;
  // The message's whole branch must be here, or the fork would silently lose its start.
  const byUuid = new Map(segment.map((line) => [line.uuid, line]));
  const visited = new Set<unknown>();
  for (let uuid: unknown = messageId; uuid !== null;) {
    const line = byUuid.get(uuid as string);
    if (line === undefined || visited.has(uuid)) return undefined;
    visited.add(uuid);
    uuid = line.parentUuid;
  }
  return [...state, ...preserved.map((line) => line.bytes), ...segment.map((line) => line.bytes)];
}

function newestTranscript(configDir: string, sessionId: string) {
  const projectsDir = NodePath.join(configDir, "projects");
  let newest: { readonly path: string; readonly mtimeMs: number } | undefined;
  for (const project of NodeFS.readdirSync(projectsDir)) {
    const path = NodePath.join(projectsDir, project, `${sessionId}.jsonl`);
    const info = NodeFS.statSync(path, { throwIfNoEntry: false });
    if (!info?.isFile()) continue;
    if (newest === undefined || info.mtimeMs > newest.mtimeMs) {
      newest = { path, mtimeMs: info.mtimeMs };
    }
  }
  return newest?.path;
}

const claudeConfigDir = () =>
  process.env.CLAUDE_CONFIG_DIR?.trim() || NodePath.join(NodeOS.homedir(), ".claude");

/**
 * Makes `text` all the session's last message says. For a fresh copy only: it is removed when its
 * last message is not Claude's. The whole block is replaced since thinking is signed.
 */
export async function replaceClaudeHeadText(input: {
  readonly sessionId: string;
  readonly messageId: string | undefined;
  readonly text: string;
}): Promise<void> {
  const path = newestTranscript(claudeConfigDir(), input.sessionId);
  if (path === undefined) throw new Error("The copied session was not found.");
  const partial = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    const bytes = NodeFS.readFileSync(path);
    const at =
      input.messageId === undefined ? -1 : bytes.lastIndexOf(`"uuid":"${input.messageId}"`);
    const start = at < 0 ? 0 : bytes.lastIndexOf(NEWLINE, at) + 1;
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline < 0 ? bytes.length : newline;
    const entry = at < 0 ? undefined : parse(bytes.subarray(start, end));
    const message = field(entry, "message");
    if (
      typeof entry !== "object" ||
      typeof message !== "object" ||
      field(entry, "uuid") !== input.messageId ||
      field(entry, "type") !== "assistant"
    ) {
      throw new Error("The session's last message is not Claude's, so it cannot be edited.");
    }
    const edited = {
      ...entry,
      message: { ...message, content: [{ type: "text", text: input.text }] },
    };
    NodeFS.writeFileSync(
      partial,
      Buffer.concat([
        bytes.subarray(0, start),
        Buffer.from(JSON.stringify(edited)),
        bytes.subarray(end),
      ]),
      { mode: 0o600 },
    );
    NodeFS.renameSync(partial, path);
  } catch (cause) {
    NodeFS.rmSync(partial, { force: true });
    NodeFS.rmSync(path, { force: true });
    throw cause;
  }
}

/**
 * Runs `fork` on a transcript cut down to what Claude still loads, in a Claude home of its own,
 * and moves the result next to the original. The original keeps the older history. Undefined when
 * the transcript cannot be cut down; nothing was written then.
 */
export async function forkFromLastCompaction<Forked extends { readonly sessionId: string }>(input: {
  readonly sessionId: string;
  readonly messageId: string;
  readonly fork: () => Promise<Forked>;
}): Promise<Forked | undefined> {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  const source = newestTranscript(claudeConfigDir(), input.sessionId);
  if (source === undefined) return undefined;
  const segment = await claudeCompactionSegment(source, input.messageId);
  if (segment === undefined) return undefined;
  const projectDir = NodePath.dirname(source);
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-fork-"));
  try {
    const scratch = NodePath.join(home, "projects", NodePath.basename(projectDir));
    NodeFS.mkdirSync(scratch, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(scratch, NodePath.basename(source)),
      Buffer.concat(segment.flatMap((line) => [line, NEWLINE])),
      { mode: 0o600 },
    );
    process.env.CLAUDE_CONFIG_DIR = home;
    const forked = await input.fork();
    const name = `${forked.sessionId}.jsonl`;
    const target = NodePath.join(projectDir, name);
    const partial = `${target}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      NodeFS.copyFileSync(NodePath.join(scratch, name), partial);
      NodeFS.renameSync(partial, target);
    } finally {
      NodeFS.rmSync(partial, { force: true });
    }
    return forked;
  } finally {
    if (configured === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configured;
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
