import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A page's address, as Notion's share menu and API give it. */
export const NotionPageUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^https:\/\/(app\.notion\.com|(www\.)?notion\.so)\/\S+$/u),
);
