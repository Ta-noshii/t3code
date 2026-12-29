import {
  forkSession,
  getSessionMessages,
  getSubagentMessages,
} from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

import { forkFromLastCompaction, replaceClaudeHeadText } from "./claudeCompactionFork.ts";

// Bundled import.meta.main is always true; imports must have no side effects.
const decodeHistoryOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      includeSystemMessages: Schema.optionalKey(Schema.Boolean),
      upToMessageId: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      agentId: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Number),
      headText: Schema.optionalKey(Schema.String),
      fromLastCompaction: Schema.optionalKey(Schema.Literals(["only", "prefer"])),
    }),
  ),
);

export async function runClaudeHistoryWorker(
  method: string | undefined,
  sessionId: string | undefined,
  rawOptions: string | undefined,
): Promise<void> {
  const { agentId, fromLastCompaction, headText, ...options } = decodeHistoryOptions(
    rawOptions ?? "{}",
  );
  if (!sessionId) throw new Error("Claude history session id is required.");
  const fork = () =>
    forkSession(sessionId, options).then(async (forked) => {
      const headMessageId = await getSessionMessages(forked.sessionId, options)
        .then((messages) => messages.at(-1)?.uuid)
        .catch(() => undefined);
      if (headText !== undefined) {
        await replaceClaudeHeadText({
          sessionId: forked.sessionId,
          messageId: headMessageId,
          text: headText,
        });
      }
      return headMessageId === undefined ? forked : { ...forked, headMessageId };
    });
  const result =
    method === "getSessionMessages"
      ? await getSessionMessages(sessionId, options)
      : method === "forkSession"
        ? ((fromLastCompaction && options.upToMessageId !== undefined
            ? await forkFromLastCompaction({
                sessionId,
                messageId: options.upToMessageId,
                fork,
              })
            : undefined) ??
          (fromLastCompaction === "only"
            ? (() => {
                throw new Error("The session cannot be copied from its last compaction.");
              })()
            : await fork()))
        : method === "getSubagentMessages" && agentId !== undefined
          ? await getSubagentMessages(sessionId, agentId, options)
          : (() => {
              throw new Error("Unknown Claude history operation.");
            })();
  process.stdout.write(JSON.stringify(result));
}
