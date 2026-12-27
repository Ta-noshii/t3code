import * as Effect from "effect/Effect";

import { isClaudeCompactBoundaryLine } from "./claudePreparedCompaction.ts";

const BOUNDARY = Buffer.from('"subtype":"compact_boundary"');

/**
 * Where the line of a transcript's last compaction starts, or 0 without one. Reads from the end,
 * so a session of hundreds of MB costs only what it wrote since.
 */
export const claudeLastCompactionOffset = Effect.fnUntraced(function* <E, R>(
  size: number,
  readAt: (start: number, length: number) => Effect.Effect<Uint8Array, E, R>,
  chunkBytes = 4 * 1024 * 1024,
) {
  let end = size;
  // The start of the bytes read last: the rest of the line that `end` cuts.
  let rest: Uint8Array = new Uint8Array();
  while (end > 0) {
    const start = Math.max(0, end - chunkBytes);
    const bytes = Buffer.concat([yield* readAt(start, end - start), rest]);
    let at = bytes.lastIndexOf(BOUNDARY);
    while (at >= 0) {
      const lineStart = bytes.lastIndexOf(0x0a, at) + 1;
      // This line starts before the bytes read so far.
      if (lineStart === 0 && start > 0) break;
      const lineEnd = bytes.indexOf(0x0a, at);
      const line = bytes.subarray(lineStart, lineEnd < 0 ? undefined : lineEnd);
      if (isClaudeCompactBoundaryLine(line.toString())) return start + lineStart;
      at = lineStart === 0 ? -1 : bytes.lastIndexOf(BOUNDARY, lineStart - 1);
    }
    const firstLineEnd = bytes.indexOf(0x0a);
    rest = Buffer.from(firstLineEnd < 0 ? bytes : bytes.subarray(0, firstLineEnd + 1));
    end = start;
  }
  return 0;
});
