import type { UsageProviderKind } from "@t3tools/contracts";

import { PROVIDER_DISPLAY_NAMES, ProviderDriverKind } from "@t3tools/contracts";

import type { UsageMetric } from "./usageShortcuts";

type UsageProviderPresentation = {
  readonly label: string;
  readonly color: string;
  readonly driverKind: ProviderDriverKind;
};

export const PROVIDER_PRESENTATION = {
  codex: {
    label: "Codex",
    color: "var(--contrast-foreground)",
    driverKind: ProviderDriverKind.make("codex"),
  },
  claude: {
    label: "Claude Code",
    color: "#d97757",
    driverKind: ProviderDriverKind.make("claudeAgent"),
  },
  grok: {
    label: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")] ?? "Grok",
    color: "color-mix(in oklab, var(--contrast-foreground) 72%, var(--background))",
    driverKind: ProviderDriverKind.make("grok"),
  },
  cursor: {
    label: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("cursor")] ?? "Grok Build",
    color: "#8b8b8b",
    driverKind: ProviderDriverKind.make("cursor"),
  },
  opencode: {
    label: "OpenCode",
    color: "#5b9bbd",
    driverKind: ProviderDriverKind.make("opencode"),
  },
  antigravity: {
    label: "Antigravity",
    color: "#8c7bd1",
    driverKind: ProviderDriverKind.make("antigravity"),
  },
  pi: {
    label: "Pi",
    color: "#4d9f8a",
    driverKind: ProviderDriverKind.make("pi"),
  },
  muse: {
    label: "Muse Code",
    color: "#0866ff",
    driverKind: ProviderDriverKind.make("muse"),
  },
} satisfies Record<UsageProviderKind, UsageProviderPresentation>;

export const PROVIDER_ORDER = Object.keys(PROVIDER_PRESENTATION) as UsageProviderKind[];

export function providersWithUsage(
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageProviderKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  return PROVIDER_ORDER.filter((provider) => active.has(provider));
}

export function rankProvidersByMetric(
  providers: readonly UsageProviderKind[],
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
  metric: UsageMetric,
): readonly UsageProviderKind[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = (provider: UsageProviderKind) =>
    totals.find((entry) => entry.provider === provider)?.[field] ?? 0;
  return providers.toSorted((left, right) => value(right) - value(left));
}

/** Every provider, the saved ones first in their saved order, then any the save predates. */
export function orderedProviders(
  saved: readonly UsageProviderKind[] | undefined,
): readonly UsageProviderKind[] {
  if (saved === undefined) return PROVIDER_ORDER;
  const known = [...new Set(saved)].filter((provider) => PROVIDER_ORDER.includes(provider));
  return [...known, ...PROVIDER_ORDER.filter((provider) => !known.includes(provider))];
}

export function moveProvider(
  order: readonly UsageProviderKind[],
  provider: UsageProviderKind,
  steps: number,
): readonly UsageProviderKind[] {
  const from = order.indexOf(provider);
  if (from === -1) return order;
  const to = Math.max(0, Math.min(order.length - 1, from + steps));
  const next = order.filter((entry) => entry !== provider);
  next.splice(to, 0, provider);
  return next;
}

/** Sorts items by their provider's place in `order`; items with no usage provider keep their place after the rest. */
export function sortByProviderOrder<T>(
  items: readonly T[],
  order: readonly UsageProviderKind[],
  providerOf: (item: T) => UsageProviderKind | undefined,
): readonly T[] {
  const rank = (item: T) => {
    const provider = providerOf(item);
    const index = provider === undefined ? -1 : order.indexOf(provider);
    return index === -1 ? order.length : index;
  };
  return items.toSorted((left, right) => rank(left) - rank(right));
}

/** The usage provider a server driver reports as. */
export function usageProviderForDriver(driver: ProviderDriverKind): UsageProviderKind | undefined {
  return PROVIDER_ORDER.find((provider) => PROVIDER_PRESENTATION[provider].driverKind === driver);
}
