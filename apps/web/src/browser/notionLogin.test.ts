import { describe, expect, it } from "vite-plus/test";

import {
  isNotionLoginPage,
  isNotionSignedInPage,
  notionLoginHandoff,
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
