import type { OrchestrationV2ProviderTurn, OrchestratorMcpTaskUsage } from "@t3tools/contracts";

const FINISHED = new Set(["completed", "interrupted", "failed", "cancelled"]);

/** A child's token spend for its parent: finished turns summed, plus a running turn's context. */
export function delegatedTaskUsage(
  providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "status" | "tokenUsage" | "turnTokenUsage">
  >,
): OrchestratorMcpTaskUsage | undefined {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let finishedTurns = 0;
  let unmeasuredTurns = 0;
  let liveContextTokens: number | undefined;
  for (const turn of providerTurns) {
    if (turn.status === "running") {
      liveContextTokens = turn.tokenUsage?.usedTokens ?? liveContextTokens;
      continue;
    }
    if (!FINISHED.has(turn.status)) continue;
    finishedTurns += 1;
    const usage = turn.turnTokenUsage;
    // Partial or missing counts undercount the sums, so the caller learns how many turns did.
    if (usage === undefined || usage.usageStatus !== "complete") unmeasuredTurns += 1;
    if (usage === undefined) continue;
    inputTokens += usage.inputTokens ?? 0;
    cachedInputTokens += usage.cachedInputTokens ?? 0;
    outputTokens += usage.outputTokens ?? 0;
  }
  if (finishedTurns === 0 && liveContextTokens === undefined) return undefined;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    finishedTurns,
    ...(unmeasuredTurns === 0 ? {} : { unmeasuredTurns }),
    ...(liveContextTokens === undefined ? {} : { liveContextTokens }),
  };
}
