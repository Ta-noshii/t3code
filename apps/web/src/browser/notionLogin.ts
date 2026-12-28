import type { DesktopNotionLoginResult } from "@t3tools/contracts";

export const NOTION_URL = "https://app.notion.com/";

/** The page to open from the first server that names one. Other sites are ignored. */
export function notionStartPage(pages: Iterable<string | undefined>): string | null {
  for (const page of pages) {
    const url = page ? URL.parse(page) : null;
    if (url?.origin === new URL(NOTION_URL).origin) return url.href;
  }
  return null;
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
