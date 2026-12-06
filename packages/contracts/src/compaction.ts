import * as Schema from "effect/Schema";

/**
 * A thread's own compaction timing. betweenTurns: T3 Code compacts right after a turn once the
 * context nears Claude's threshold. claude: Claude compacts when it decides, mid-turn too.
 * whenFull: no compaction from T3 Code, idle or between turns; Claude compacts only at its limit.
 */
export const ThreadCompaction = Schema.Literals(["betweenTurns", "claude", "whenFull"]);
export type ThreadCompaction = typeof ThreadCompaction.Type;
