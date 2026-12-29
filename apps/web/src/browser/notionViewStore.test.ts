import { beforeEach, expect, it } from "vite-plus/test";

import { NOTION_NEW_PAGE_URL } from "./notionLogin";
import { useNotionViewStore } from "./notionViewStore";

const board = "https://app.notion.com/p/4438b94b10a88172be31e29c13406253";
const made = "https://app.notion.com/p/4438b94b10a881af86aa000cbd6a7533";
const store = () => useNotionViewStore.getState();

beforeEach(() => useNotionViewStore.setState(useNotionViewStore.getInitialState()));

it("reports the page Notion makes, not the one it was on before", () => {
  const created: Array<string> = [];
  store().navigated(board);
  store().createPage((page) => created.push(page));
  expect(store().page).toBe(NOTION_NEW_PAGE_URL);
  store().navigated(`${board}?pvs=4`);
  expect(created).toEqual([]);
  store().navigated(NOTION_NEW_PAGE_URL);
  store().navigated(made);
  store().navigated(board);
  expect(created).toEqual([made]);
  expect(store().page).toBe(made);
});

it("forgets a page being made once another one is shown", () => {
  const created: Array<string> = [];
  store().createPage((page) => created.push(page));
  store().navigated(NOTION_NEW_PAGE_URL);
  store().show(board);
  store().navigated(made);
  expect(created).toEqual([]);
});
