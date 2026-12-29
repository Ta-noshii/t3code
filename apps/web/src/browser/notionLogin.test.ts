import { describe, expect, it } from "vite-plus/test";

import {
  isNotionLoginPage,
  isNotionSignedInPage,
  notionAppUrl,
  notionLoginHandoff,
  notionShownPage,
  notionStartPage,
} from "./notionLogin";

describe("isNotionLoginPage", () => {
  it.each([
    ["https://app.notion.com/login", true],
    ["https://app.notion.com/signup?from=marketing", true],
    ["https://app.notion.com/login/invite", true],
    ["https://app.notion.com/", false],
    ["https://app.notion.com/My-login-page-123", false],
    ["https://accounts.google.com/login", false],
    ["about:blank", false],
  ])("%s", (url, expected) => {
    expect(isNotionLoginPage(url)).toBe(expected);
  });
});

it("leaves the verifier where Notion's callback page looks for it", () => {
  const stored = new Map<string, string>();
  const handoff = notionLoginHandoff(
    {
      status: "received",
      code: "a+b/c&d",
      state: "state-1",
      codeVerifier: 'quote"backslash\\',
      codeChallenge: "challenge",
    },
    1_000,
  );
  new Function("localStorage", handoff.script)({
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  expect(
    JSON.parse(stored.get("LRU:browserSessionHandoffPkceAttempt:state-1") ?? "null"),
  ).toMatchObject({
    value: { codeVerifier: 'quote"backslash\\', codeChallenge: "challenge", expiresAt: 301_000 },
  });
  expect(new URL(handoff.url).searchParams.get("code")).toBe("a+b/c&d");
});

it("opens the first Notion page a server names", () => {
  const board = "https://app.notion.com/p/board?v=view";
  expect(notionStartPage([undefined, "https://example.com/p/board", "nonsense", board])).toBe(
    board,
  );
  expect(notionStartPage([undefined])).toBeNull();
});

it.each([
  ["https://app.notion.com/Scratchpad-1", true],
  ["https://app.notion.com/", false],
  ["https://app.notion.com/loginwithemail?code=1", false],
  ["https://app.notion.com/browser-session-handoff-to-desktop/callback?code=1", false],
  ["https://accounts.google.com/o/oauth2", false],
])("knows whether Notion let the person in at %s", (url, expected) => {
  expect(isNotionSignedInPage(url)).toBe(expected);
});

it("opens a page linked under Notion's older address in the app", () => {
  expect(notionAppUrl("https://www.notion.so/team/Plan-1?v=2")).toBe(
    "https://app.notion.com/team/Plan-1?v=2",
  );
  expect(notionAppUrl("https://notion.so.example.com/Plan-1")).toBeNull();
});

const PAGE = "4438b94b10a88172be31e29c13406253";
const CARD = "4438b94b10a881af86aa000cbd6a7533";

it.each([
  [
    `https://app.notion.com/team/Plan-${PAGE}?pvs=4#top`,
    `https://app.notion.com/team/Plan-${PAGE}`,
  ],
  [`https://app.notion.com/p/${PAGE}?v=${CARD}`, `https://app.notion.com/p/${PAGE}?v=${CARD}`],
  [`https://app.notion.com/p/${PAGE}?v=1&p=${CARD}&pm=s`, `https://app.notion.com/p/${CARD}`],
  ["https://app.notion.com/new", undefined],
  [`https://example.com/${PAGE}`, undefined],
])("reads the page shown at %s", (url, expected) => {
  expect(notionShownPage(url)?.url).toBe(expected);
});
