import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

export const PINBOARD_MAX_CARDS = 300;
export const PINBOARD_MAX_ITEMS = 50;
export const PINBOARD_MAX_COMMITS = 20;
export const PINBOARD_TITLE_MAX_LENGTH = 200;
export const PINBOARD_NOTE_MAX_LENGTH = 2000;
export const PINBOARD_ITEM_MAX_LENGTH = 300;
export const PINBOARD_REF_MAX_LENGTH = 300;
/** Deleted cards are kept this long so the deletion reaches servers that were offline. */
export const PINBOARD_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const Millis = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }));
export const PinboardId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

export const PinboardCardKind = Schema.Literals(["work", "checklist"]);
export type PinboardCardKind = typeof PinboardCardKind.Type;

export const PinboardWorkStatus = Schema.Literals(["in_progress", "blocked", "done", "released"]);
export type PinboardWorkStatus = typeof PinboardWorkStatus.Type;

export const PinboardTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PINBOARD_TITLE_MAX_LENGTH),
);
export const PinboardNote = TrimmedString.check(Schema.isMaxLength(PINBOARD_NOTE_MAX_LENGTH));
export const PinboardItemText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PINBOARD_ITEM_MAX_LENGTH),
);
export const PinboardRef = TrimmedNonEmptyString.check(Schema.isMaxLength(PINBOARD_REF_MAX_LENGTH));
export const PinboardCommits = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
).check(Schema.isMaxLength(PINBOARD_MAX_COMMITS));

export const PinboardItem = Schema.Struct({
  id: PinboardId,
  text: PinboardItemText,
  done: Schema.Boolean,
});
export type PinboardItem = typeof PinboardItem.Type;

export const PinboardThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type PinboardThreadRef = typeof PinboardThreadRef.Type;

export const PinboardCard = Schema.Struct({
  id: PinboardId,
  kind: PinboardCardKind,
  title: PinboardTitle,
  status: Schema.optionalKey(PinboardWorkStatus),
  note: Schema.optionalKey(PinboardNote),
  branch: Schema.optionalKey(PinboardRef),
  repository: Schema.optionalKey(PinboardRef),
  commits: Schema.optionalKey(PinboardCommits),
  thread: Schema.optionalKey(PinboardThreadRef),
  items: Schema.Array(PinboardItem).check(Schema.isMaxLength(PINBOARD_MAX_ITEMS)),
  createdAt: Millis,
  updatedAt: Millis,
  deleted: Schema.optionalKey(Schema.Boolean),
});
export type PinboardCard = typeof PinboardCard.Type;

/** Cards merge one by one: a server keeps whichever copy of a card is newer. */
export const Pinboard = Schema.Array(PinboardCard).check(Schema.isMaxLength(PINBOARD_MAX_CARDS));
export type Pinboard = typeof Pinboard.Type;
