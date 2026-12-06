import { describe, expect, it } from "@effect/vitest";

import { delegatedTaskUsage } from "./taskUsage.ts";

const usage = (inputTokens: number, outputTokens: number, cachedInputTokens = 0) => ({
  usageScope: "main_agent" as const,
  usageStatus: "complete" as const,
  hasSubagents: false,
  inputTokens,
  outputTokens,
  cachedInputTokens,
});

describe("delegatedTaskUsage", () => {
  it("sums finished turns and reports a running turn's context", () => {
    expect(
      delegatedTaskUsage([
        { status: "completed", turnTokenUsage: usage(1_000, 200, 800) },
        { status: "interrupted", turnTokenUsage: usage(500, 50) },
        {
          status: "running",
          tokenUsage: { usedTokens: 42_000, updatedAt: "2026-12-05T10:00:00Z" },
        },
      ]),
    ).toEqual({
      inputTokens: 1_500,
      cachedInputTokens: 800,
      outputTokens: 250,
      finishedTurns: 2,
      liveContextTokens: 42_000,
    });
  });

  it("has nothing to report before any turn finishes", () => {
    expect(delegatedTaskUsage([{ status: "pending" }])).toBeUndefined();
  });

  it("counts turns without full counts apart from measured zeroes", () => {
    expect(
      delegatedTaskUsage([
        { status: "completed", turnTokenUsage: usage(0, 0) },
        {
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
          },
        },
        { status: "failed" },
      ]),
    ).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      finishedTurns: 3,
      unmeasuredTurns: 2,
    });
  });
});
