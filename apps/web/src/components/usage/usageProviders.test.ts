import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  PROVIDER_ORDER,
  moveProvider,
  orderedProviders,
  sortByProviderOrder,
  usageProviderForDriver,
} from "./usageProviders";

describe("orderedProviders", () => {
  it("uses the built-in order when nothing is saved", () => {
    expect(orderedProviders(undefined)).toEqual(PROVIDER_ORDER);
  });

  it("puts saved providers first and appends ones the save predates", () => {
    const order = orderedProviders(["opencode", "claude", "claude"]);
    expect(order.slice(0, 2)).toEqual(["opencode", "claude"]);
    expect(order).toHaveLength(PROVIDER_ORDER.length);
    expect(new Set(order)).toEqual(new Set(PROVIDER_ORDER));
  });
});

describe("moveProvider", () => {
  it("moves by steps and clamps at the ends", () => {
    expect(moveProvider(["codex", "claude", "grok"], "grok", -1)).toEqual([
      "codex",
      "grok",
      "claude",
    ]);
    expect(moveProvider(["codex", "claude", "grok"], "codex", -5)).toEqual([
      "codex",
      "claude",
      "grok",
    ]);
    expect(moveProvider(["codex", "claude", "grok"], "codex", 2)).toEqual([
      "claude",
      "grok",
      "codex",
    ]);
  });
});

describe("sortByProviderOrder", () => {
  it("sorts limit pools by their driver's place and keeps unknown drivers last", () => {
    const pools = [
      { driver: ProviderDriverKind.make("codex") },
      { driver: ProviderDriverKind.make("someNewDriver") },
      { driver: ProviderDriverKind.make("claudeAgent") },
    ];
    const sorted = sortByProviderOrder(pools, ["claude", "codex"], (pool) =>
      usageProviderForDriver(pool.driver),
    );
    expect(sorted.map((pool) => String(pool.driver))).toEqual([
      "claudeAgent",
      "codex",
      "someNewDriver",
    ]);
  });
});
