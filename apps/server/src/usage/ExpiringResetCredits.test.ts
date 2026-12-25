import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { expiringResetCredits, makeSweep } from "./ExpiringResetCredits.ts";

type Limits = NonNullable<ServerProvider["usageLimits"]>;
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const EXPIRES = "1970-01-01T01:00:00.000Z";
const minutes = (count: number) => count * 60_000;

const provider = (
  instanceId: ProviderInstanceId,
  resetCredits: Limits["resetCredits"],
  over: Partial<Limits> = {},
) => ({
  instanceId,
  enabled: true,
  usageLimits: { checkedAt: "1970-01-01T00:00:00.000Z", windows: [], resetCredits, ...over },
});
const weekly = (creditId: string, expiresAt?: string) => ({
  creditId,
  label: "Weekly reset",
  description: "Refills your weekly limit.",
  availableCount: 1,
  ...(expiresAt === undefined ? {} : { expiresAt }),
});

describe("expiringResetCredits", () => {
  it("picks resets from ten minutes before they expire until they do", () => {
    const providers = [provider(codex, { availableCount: 1, nextExpiresAt: EXPIRES })];
    expect(expiringResetCredits(providers, minutes(49))).toEqual([]);
    expect(expiringResetCredits(providers, minutes(50))).toEqual([
      { instanceId: codex, creditId: undefined, expiresAt: EXPIRES },
    ]);
    expect(expiringResetCredits(providers, minutes(60))).toEqual([]);
  });

  it("names each expiring kind and leaves the others banked", () => {
    const providers = [
      provider(claude, {
        availableCount: 3,
        nextCreditId: "later",
        options: [
          weekly("later", "1970-01-02T00:00:00.000Z"),
          weekly("soon", EXPIRES),
          weekly("never"),
        ],
      }),
    ];
    expect(expiringResetCredits(providers, minutes(55)).map((credit) => credit.creditId)).toEqual([
      "soon",
    ]);
  });

  it("skips disabled providers, spent credits and unnamed credits from a failed reading", () => {
    const expiring = { availableCount: 1, nextExpiresAt: EXPIRES };
    const providers = [
      { ...provider(codex, expiring), enabled: false },
      provider(codex, { ...expiring, availableCount: 0 }),
      provider(codex, expiring, { unavailable: { reason: "probeFailed" } }),
    ];
    expect(expiringResetCredits(providers, minutes(55))).toEqual([]);
  });
});

describe("sweep", () => {
  const run = (options: {
    readonly refreshed?: ReadonlyArray<ReturnType<typeof provider>>;
    readonly outcomes: ReadonlyArray<"reset" | "nothingToReset" | "error">;
    readonly at: ReadonlyArray<number>;
  }) =>
    Effect.gen(function* () {
      const used: Array<string | undefined> = [];
      let providers: ReadonlyArray<ReturnType<typeof provider>> = [
        provider(claude, { availableCount: 1, options: [weekly("soon", EXPIRES)] }),
      ];
      const sweep = yield* makeSweep({
        getProviders: Effect.sync(() => providers),
        refreshUsageLimits: Effect.sync(() => {
          providers = options.refreshed ?? providers;
        }),
        getInstance: () =>
          Effect.succeed({
            consumeResetCredit: (creditId) =>
              Effect.suspend(() => {
                const outcome = options.outcomes[used.length]!;
                used.push(creditId);
                if (outcome === "reset") providers = [provider(claude, { availableCount: 0 })];
                return outcome === "error"
                  ? Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("claudeAgent"),
                        instanceId: claude,
                        detail: "Claude resets are cooling down.",
                      }),
                    )
                  : Effect.succeed(outcome);
              }),
          }),
      });
      for (const at of options.at) {
        yield* TestClock.setTime(at);
        yield* sweep();
      }
      return used;
    });

  it.effect("uses an expiring reset once", () =>
    Effect.gen(function* () {
      const used = yield* run({
        outcomes: ["reset"],
        at: [minutes(49), minutes(50), minutes(51), minutes(55)],
      });
      expect(used).toEqual(["soon"]);
    }),
  );

  it.effect("tries again a minute after a refusal, until the reset expires", () =>
    Effect.gen(function* () {
      const used = yield* run({
        outcomes: ["error", "nothingToReset", "nothingToReset"],
        at: [minutes(50), minutes(50.5), minutes(51), minutes(52), minutes(60), minutes(61)],
      });
      expect(used).toHaveLength(3);
    }),
  );

  it.effect("leaves a reset alone once a fresh reading says it was spent", () =>
    Effect.gen(function* () {
      const used = yield* run({
        refreshed: [provider(claude, { availableCount: 0 })],
        outcomes: [],
        at: [minutes(50)],
      });
      expect(used).toEqual([]);
    }),
  );
});
