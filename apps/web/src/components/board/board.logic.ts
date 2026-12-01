import type { PinboardCard, PinboardWorkStatus } from "@t3tools/contracts";

const OUTSTANDING_ORDER: Record<PinboardWorkStatus, number> = {
  blocked: 0,
  in_progress: 1,
  done: 2,
  released: 3,
};

export interface BoardSections {
  readonly outstanding: ReadonlyArray<PinboardCard>;
  readonly pinned: ReadonlyArray<PinboardCard>;
  readonly released: ReadonlyArray<PinboardCard>;
}

const newestFirst = (a: PinboardCard, b: PinboardCard) => b.updatedAt - a.updatedAt;

/** Blocked work first, then in progress, then finished but unreleased; newest first within each. */
export function groupBoardCards(cards: ReadonlyArray<PinboardCard>): BoardSections {
  const outstanding: Array<PinboardCard> = [];
  const pinned: Array<PinboardCard> = [];
  const released: Array<PinboardCard> = [];
  for (const card of cards) {
    if (card.kind === "checklist") pinned.push(card);
    else if (card.status === "released") released.push(card);
    else outstanding.push(card);
  }
  outstanding.sort(
    (a, b) =>
      OUTSTANDING_ORDER[a.status ?? "in_progress"] - OUTSTANDING_ORDER[b.status ?? "in_progress"] ||
      newestFirst(a, b),
  );
  pinned.sort(newestFirst);
  released.sort(newestFirst);
  return { outstanding, pinned, released };
}

export function countOutstanding(cards: ReadonlyArray<PinboardCard>): number {
  return cards.filter((card) => card.kind === "work" && card.status !== "released").length;
}

/** The last path segment, so a repository shows as its folder or repo name. */
export function repositoryLabel(repository: string): string {
  const trimmed = repository.replace(/\.git$/, "").replace(/[/\\]+$/, "");
  return trimmed.split(/[/\\:]/).at(-1) || repository;
}
