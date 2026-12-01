import type { PinboardCard } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { countOutstanding, groupBoardCards, repositoryLabel } from "./board.logic";

function card(id: string, fields: Partial<PinboardCard>): PinboardCard {
  return { id, kind: "work", title: id, items: [], createdAt: 1, updatedAt: 1, ...fields };
}

describe("groupBoardCards", () => {
  it("puts blocked work first, then in progress, then unreleased, newest first within each", () => {
    const cards = [
      card("done", { status: "done", updatedAt: 9 }),
      card("old-progress", { status: "in_progress", updatedAt: 2 }),
      card("new-progress", { status: "in_progress", updatedAt: 5 }),
      card("blocked", { status: "blocked", updatedAt: 1 }),
      card("shipped", { status: "released" }),
      card("list", { kind: "checklist" }),
    ];
    const sections = groupBoardCards(cards);
    expect(sections.outstanding.map((entry) => entry.id)).toEqual([
      "blocked",
      "new-progress",
      "old-progress",
      "done",
    ]);
    expect(sections.pinned.map((entry) => entry.id)).toEqual(["list"]);
    expect(sections.released.map((entry) => entry.id)).toEqual(["shipped"]);
    expect(countOutstanding(cards)).toBe(4);
  });

  it("labels a repository by its last path segment", () => {
    expect(repositoryLabel("/home/me/Work/t3code/")).toBe("t3code");
    expect(repositoryLabel("git@github.com:owner/repo.git")).toBe("repo");
  });
});
