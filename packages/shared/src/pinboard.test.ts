import { PINBOARD_TOMBSTONE_TTL_MS, type PinboardCard } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergePinboard, pinboardCardsNewerThan } from "./pinboard.ts";

const DAY = 24 * 60 * 60 * 1000;

function card(id: string, updatedAt: number, fields: Partial<PinboardCard> = {}): PinboardCard {
  return {
    id,
    kind: "work",
    title: `Card ${id}`,
    status: "in_progress",
    items: [],
    createdAt: 1,
    updatedAt,
    ...fields,
  };
}

describe("mergePinboard", () => {
  it("keeps the newer copy of each card", () => {
    const current = [card("a", 10, { title: "old a" }), card("b", 20, { title: "new b" })];
    const incoming = [card("a", 11, { title: "new a" }), card("b", 19, { title: "old b" })];
    const merged = mergePinboard(current, incoming);
    expect(merged.map((entry) => entry.title)).toEqual(["new a", "new b"]);
  });

  it("returns the saved board unchanged when nothing incoming is newer", () => {
    const current = [card("a", 10)];
    expect(mergePinboard(current, [card("a", 10), card("a", 9)])).toBe(current);
  });

  it("settles on one copy when two edits share a timestamp", () => {
    const left = card("a", 10, { title: "left" });
    const right = card("a", 10, { title: "right" });
    expect(mergePinboard([left], [right])).toEqual(mergePinboard([right], [left]));
  });

  it("does not treat equal cards with different key order as newer", () => {
    const saved = card("a", 10, { note: "n", branch: "b" });
    const reordered: PinboardCard = {
      branch: "b",
      note: "n",
      updatedAt: 10,
      createdAt: 1,
      items: [],
      status: "in_progress",
      title: "Card a",
      kind: "work",
      id: "a",
    };
    expect(pinboardCardsNewerThan([reordered], [saved])).toEqual([]);
  });

  it("propagates a deletion as a tombstone that beats the older live card", () => {
    const merged = mergePinboard([card("a", 10)], [card("a", 11, { deleted: true })]);
    expect(merged).toEqual([card("a", 11, { deleted: true })]);
    expect(mergePinboard(merged, [card("a", 10)])).toBe(merged);
  });

  it("drops tombstones more than the TTL older than the newest card", () => {
    const now = 100 * DAY;
    const merged = mergePinboard(
      [card("old", now - PINBOARD_TOMBSTONE_TTL_MS - 1, { deleted: true })],
      [
        card("recent", now - DAY, { deleted: true }),
        card("live", now),
        card("stale-live", now - PINBOARD_TOMBSTONE_TTL_MS - 1),
      ],
    );
    expect(merged.map((entry) => entry.id).sort()).toEqual(["live", "recent", "stale-live"]);
  });

  it("lists only the cards a server lacks or holds an older copy of", () => {
    const source = [card("a", 10), card("b", 20), card("c", 5)];
    const target = [card("a", 10), card("b", 15), card("c", 6)];
    expect(pinboardCardsNewerThan(source, target).map((entry) => entry.id)).toEqual(["b"]);
    expect(pinboardCardsNewerThan(source, undefined)).toHaveLength(3);
  });
});
