import type { ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";

/** A banked reset is spent this long before it would expire unused. */
export const USE_BEFORE_EXPIRY_MS = Duration.toMillis("10 minutes");
const CHECK_EVERY = Duration.seconds(30);
/** Limits are not refreshed while no client is open, so new resets are looked up here. */
const DISCOVER_EVERY_MS = Duration.toMillis("30 minutes");
/** A refusal can clear before the reset expires, such as a cooldown or limits with nothing used. */
const RETRY_AFTER_MS = Duration.toMillis("1 minute");

export interface ExpiringResetCredit {
  readonly instanceId: ServerProvider["instanceId"];
  /** Absent for providers that choose the credit themselves. */
  readonly creditId: string | undefined;
  readonly expiresAt: string;
}

/** Banked resets that expire within `USE_BEFORE_EXPIRY_MS`, soonest first. */
export function expiringResetCredits(
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "enabled" | "usageLimits">>,
  nowMs: number,
): ReadonlyArray<ExpiringResetCredit> {
  return providers
    .flatMap(({ instanceId, enabled, usageLimits }): Array<ExpiringResetCredit> => {
      const credits = usageLimits?.resetCredits;
      if (!enabled || credits === undefined || credits.availableCount === 0) return [];
      const found =
        credits.options !== undefined && credits.options.length > 0
          ? credits.options.map(({ creditId, expiresAt }) => ({ creditId, expiresAt }))
          : [{ creditId: credits.nextCreditId, expiresAt: credits.nextExpiresAt }];
      return found.flatMap(({ creditId, expiresAt }) => {
        // An unnamed credit from an old reading may be gone, and the next one could be spent early.
        if (creditId === undefined && usageLimits?.unavailable !== undefined) return [];
        if (expiresAt === undefined) return [];
        const leftMs = Date.parse(expiresAt) - nowMs;
        return leftMs > 0 && leftMs <= USE_BEFORE_EXPIRY_MS
          ? [{ instanceId, creditId, expiresAt }]
          : [];
      });
    })
    .sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt));
}

export const makeSweep = Effect.fn("ExpiringResetCredits.makeSweep")(function* (input: {
  readonly getProviders: Effect.Effect<
    ReadonlyArray<Pick<ServerProvider, "instanceId" | "enabled" | "usageLimits">>
  >;
  readonly refreshUsageLimits: Effect.Effect<void>;
  readonly getInstance: (
    instanceId: ServerProvider["instanceId"],
  ) => Effect.Effect<Pick<ProviderInstance, "consumeResetCredit"> | undefined>;
}) {
  const retryAt = new Map<string, number>();
  let discoveredAt = yield* Clock.currentTimeMillis;

  const keyOf = (credit: ExpiringResetCredit) =>
    [credit.instanceId, credit.creditId, credit.expiresAt].join("\n");
  const nextDue = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return expiringResetCredits(yield* input.getProviders, now).find(
      (credit) => (retryAt.get(keyOf(credit)) ?? 0) <= now,
    );
  });

  return Effect.fn("ExpiringResetCredits.sweep", { attributes: routineSpan })(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - discoveredAt >= DISCOVER_EVERY_MS) {
      discoveredAt = now;
      yield* input.refreshUsageLimits;
    }
    if ((yield* nextDue) === undefined) return;
    // Read again first: the user, another machine or an instance on the same account may have
    // spent it. One credit per sweep, so the next is also checked against fresh limits.
    yield* input.refreshUsageLimits;
    const credit = yield* nextDue;
    if (credit === undefined) return;
    for (const [key, at] of retryAt) if (at < now - USE_BEFORE_EXPIRY_MS) retryAt.delete(key);
    retryAt.set(keyOf(credit), now + RETRY_AFTER_MS);
    const instance = yield* input.getInstance(credit.instanceId);
    if (instance?.consumeResetCredit === undefined) return;
    yield* instance.consumeResetCredit(credit.creditId).pipe(
      Effect.matchEffect({
        onSuccess: (outcome) =>
          Effect.logInfo("Used a banked reset before it expired", { ...credit, outcome }),
        onFailure: (error) =>
          Effect.logWarning("Could not use a banked reset before it expires", {
            ...credit,
            detail: error.detail,
          }),
      }),
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const sweep = yield* makeSweep({
      getProviders: registry.getProviders,
      refreshUsageLimits: registry.refreshUsageLimits(),
      getInstance: instances.getInstance,
    });
    yield* forkParked(
      Effect.sleep(CHECK_EVERY).pipe(
        Effect.andThen(sweep()),
        Effect.ignoreCause({ log: true }),
        Effect.forever,
      ),
    );
  }),
);
