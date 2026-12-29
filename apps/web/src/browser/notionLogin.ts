import type { DesktopNotionLoginResult } from "@t3tools/contracts";

export const NOTION_URL = "https://app.notion.com/";

/** Notion makes a private page here and moves on to it. */
export const NOTION_NEW_PAGE_URL = `${NOTION_URL}new`;

/** The page to open from the first server that names one. Other sites are ignored. */
export function notionStartPage(pages: Iterable<string | undefined>): string | null {
  for (const page of pages) {
    const url = page ? notionAppUrl(page) : null;
    if (url !== null) return url;
  }
  return null;
}

/** The page in Notion's web app, where the person is signed in. Null for other sites. */
export function notionAppUrl(page: string): string | null {
  const url = URL.parse(page);
  if (url === null || !/^(?:app\.notion\.com|(?:www\.)?notion\.so)$/u.test(url.host)) return null;
  return `${NOTION_URL}${url.pathname.slice(1)}${url.search}${url.hash}`;
}

/** The address of the page Notion shows, a card opened over a board first. Null between pages. */
export function notionShownPage(pageUrl: string): { id: string; url: string } | null {
  const url = URL.parse(pageUrl);
  if (url?.origin !== new URL(NOTION_URL).origin) return null;
  const card = url.searchParams.get("p");
  if (card !== null && /^[0-9a-f]{32}$/u.test(card)) {
    return { id: card, url: `${NOTION_URL}p/${card}` };
  }
  const id = /(?:^|[/-])([0-9a-f]{32})$/u.exec(url.pathname)?.[1];
  if (id === undefined) return null;
  const view = url.searchParams.get("v");
  return { id, url: `${url.origin}${url.pathname}${view === null ? "" : `?v=${view}`}` };
}

/**
 * Whether Notion let the person in and shows a page of theirs. Only then is it time for the start
 * page: signed-out visitors get an inline form there that never moves to `/login`.
 */
export function isNotionSignedInPage(pageUrl: string): boolean {
  const url = URL.parse(pageUrl);
  return (
    url?.origin === new URL(NOTION_URL).origin &&
    !/^\/(?:$|login|signup|browser-session)/u.test(url.pathname)
  );
}

/** Whether the page asks to log in. Notion shows `/login` and `/signup` to signed-out visitors. */
export function isNotionLoginPage(pageUrl: string): boolean {
  const url = URL.parse(pageUrl);
  return (
    url?.origin === new URL(NOTION_URL).origin && /^\/(?:login|signup)(?:\/|$)/u.test(url.pathname)
  );
}

/**
 * How Notion's page takes over a browser login: its own callback route redeems the code with the
 * verifier it finds in this localStorage entry, where its desktop app would have put it.
 */
export function notionLoginHandoff(
  login: Extract<DesktopNotionLoginResult, { status: "received" }>,
  now: number,
) {
  const id = `browserSessionHandoffPkceAttempt:${login.state}`;
  const entry = {
    id,
    value: {
      codeVerifier: login.codeVerifier,
      codeChallenge: login.codeChallenge,
      expiresAt: now + 5 * 60_000,
    },
    important: true,
  };
  return {
    script: `localStorage.setItem(${JSON.stringify(`LRU:${id}`)}, ${JSON.stringify(JSON.stringify(entry))})`,
    url: `${NOTION_URL}browser-session-handoff-to-desktop/callback?${new URLSearchParams({
      code: login.code,
      state: login.state,
    })}`,
  };
}
