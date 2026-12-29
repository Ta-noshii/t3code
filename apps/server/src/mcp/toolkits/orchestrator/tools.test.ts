import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  const notionPage = "https://app.notion.com/p/4438b94b10a88172be31e29c13406253";
  expect(Exit.isFailure(decode({ action: "set_notion_page" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "rename", title: "New", notionPage }))).toBe(true);
  expect(
    Exit.isFailure(decode({ action: "set_notion_page", notionPage: "https://example.com/a" })),
  ).toBe(true);
  expect(Exit.isSuccess(decode({ action: "set_notion_page", notionPage }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "set_notion_page", notionPage: null }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});
