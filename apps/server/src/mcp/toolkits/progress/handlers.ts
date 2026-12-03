import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ProgressToolkit } from "./tools.ts";
import { updateAgentProgress } from "./updateAgentProgress.ts";

export const layer = McpToolAccess.toLayer(ProgressToolkit, {
  // The caller must be a live thread; the owner is then found by lineage and the update.
  // writesThreads would hold the parent to the caller's runtime mode, which a
  // delegated child at a lower mode would fail.
  progress_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "progress_update");
      const { tracker, ...update } = input;
      return yield* updateAgentProgress(thread.threadId, update, tracker);
    }),
  ),
});
