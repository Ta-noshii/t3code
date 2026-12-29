import { create } from "zustand";

import { NOTION_NEW_PAGE_URL, notionShownPage } from "./notionLogin";

interface NotionViewState {
  /** Where the one Notion view is. */
  readonly url: string;
  /** The page the place on screen asks for; null is the start page. */
  readonly page: string | null;
  /** Gets the address of the page being made. */
  readonly onCreated: ((page: string) => void) | null;
  readonly show: (page: string | null) => void;
  readonly createPage: (onCreated: (page: string) => void) => void;
  readonly navigated: (url: string) => void;
}

/** Which page the shared Notion view shows, for its own page and the threads' panels. */
export const useNotionViewStore = create<NotionViewState>((set, get) => ({
  url: "",
  page: null,
  onCreated: null,
  show: (page) => set({ page, onCreated: null }),
  createPage: (onCreated) => set({ page: NOTION_NEW_PAGE_URL, onCreated }),
  navigated: (url) => {
    const { url: previous, onCreated } = get();
    // Notion moves from /new to the page it made.
    const created =
      onCreated !== null && URL.parse(previous)?.pathname === "/new" ? notionShownPage(url) : null;
    if (created === null) return set({ url });
    set({ url, page: created.url, onCreated: null });
    onCreated?.(created.url);
  },
}));
