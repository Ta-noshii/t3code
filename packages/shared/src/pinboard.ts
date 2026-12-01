import {
  PINBOARD_MAX_CARDS,
  PINBOARD_TOMBSTONE_TTL_MS,
  type Pinboard,
  type PinboardCard,
} from "@t3tools/contracts";

// Key order differs between sources, so equal cards must compare by content, not JSON text.
function contentKey(card: PinboardCard): string {
  return JSON.stringify([
    card.kind,
    card.title,
    card.status ?? null,
    card.note ?? null,
    card.branch ?? null,
    card.repository ?? null,
    card.commits ?? null,
    card.thread ? [card.thread.environmentId, card.thread.threadId] : null,
    card.items.map((item) => [item.id, item.text, item.done]),
    card.createdAt,
  ]);
}

/** A total order, so every server settles on the same copy of a card. */
export function isNewerPinboardCard(
  candidate: PinboardCard,
  current: PinboardCard | undefined,
): boolean {
  if (current === undefined) return true;
  if (candidate.updatedAt !== current.updatedAt) return candidate.updatedAt > current.updatedAt;
  const candidateDeleted = candidate.deleted === true;
  if (candidateDeleted !== (current.deleted === true)) return candidateDeleted;
  return contentKey(candidate) > contentKey(current);
}

function keepRank(card: PinboardCard): number {
  if (card.deleted === true) return 2;
  return card.status === "released" ? 1 : 0;
}

function prune(cards: ReadonlyArray<PinboardCard>): Pinboard {
  const newest = cards.reduce((max, card) => Math.max(max, card.updatedAt), 0);
  // Measured from the newest card, not the clock, so servers prune alike.
  let kept = cards.filter(
    (card) => card.deleted !== true || newest - card.updatedAt <= PINBOARD_TOMBSTONE_TTL_MS,
  );
  if (kept.length > PINBOARD_MAX_CARDS) {
    kept = [...kept]
      .sort(
        (a, b) =>
          keepRank(a) - keepRank(b) ||
          b.updatedAt - a.updatedAt ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .slice(0, PINBOARD_MAX_CARDS);
  }
  return [...kept].sort(
    (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Applies the incoming cards that are newer than the saved copies; returns `current` when none are. */
export function mergePinboard(
  current: Pinboard | undefined,
  incoming: ReadonlyArray<PinboardCard>,
): Pinboard {
  const byId = new Map((current ?? []).map((card) => [card.id, card]));
  let changed = false;
  for (const card of incoming) {
    if (!isNewerPinboardCard(card, byId.get(card.id))) continue;
    byId.set(card.id, card);
    changed = true;
  }
  if (!changed) return current ?? [];
  return prune([...byId.values()]);
}

/** The cards of `source` that `target` lacks or holds an older copy of. */
export function pinboardCardsNewerThan(
  source: ReadonlyArray<PinboardCard>,
  target: Pinboard | undefined,
): Array<PinboardCard> {
  const byId = new Map((target ?? []).map((card) => [card.id, card]));
  return source.filter((card) => isNewerPinboardCard(card, byId.get(card.id)));
}

/** Stamps an edit so it beats the copy it was made from even if the clock went backwards. */
export function nextPinboardUpdatedAt(now: number, previous: PinboardCard | undefined): number {
  return Math.max(now, (previous?.updatedAt ?? -1) + 1);
}

export function livePinboardCards(board: Pinboard | undefined): Array<PinboardCard> {
  return (board ?? []).filter((card) => card.deleted !== true);
}
