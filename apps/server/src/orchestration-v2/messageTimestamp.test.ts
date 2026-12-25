import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import { stripMessageTimestamp } from "@t3tools/provider-core/server/promptSuggestion";

import {
  formatMessageTimestamp,
  withMergedPartNotes,
  withMessageTimestamp,
} from "./messageTimestamp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

describe("formatMessageTimestamp", () => {
  it.each([
    ["2026-12-03T12:42:07Z", "Europe/Berlin", "Thursday 2026-12-03 13:42:07 CET (UTC+01:00)"],
    ["2026-07-03T12:42:07Z", "Europe/Berlin", "Friday 2026-07-03 14:42:07 CEST (UTC+02:00)"],
    ["2026-12-03T05:02:07Z", "America/New_York", "Thursday 2026-12-03 00:02:07 EST (UTC-05:00)"],
    ["2026-12-03T12:42:07Z", "Asia/Tokyo", "Thursday 2026-12-03 21:42:07 Asia/Tokyo (UTC+09:00)"],
    [
      "2026-12-03T12:42:07Z",
      "Asia/Kolkata",
      "Thursday 2026-12-03 18:12:07 Asia/Kolkata (UTC+05:30)",
    ],
    ["2026-12-03T12:42:07Z", "UTC", "Thursday 2026-12-03 12:42:07 UTC (UTC+00:00)"],
  ])("formats %s in %s", (iso, timeZone, expected) => {
    expect(formatMessageTimestamp(at(iso), timeZone)).toBe(expected);
  });
});

describe("withMessageTimestamp", () => {
  const timeZone = "Europe/Berlin";

  it("prefixes the sent time, and the delivery time once it is more than a minute later", () => {
    const sentAt = at("2026-12-03T12:42:07Z");
    expect(
      withMessageTimestamp("hi", { sentAt, deliveredAt: at("2026-12-03T12:43:07Z"), timeZone }),
    ).toBe("[Thursday 2026-12-03 13:42:07 CET (UTC+01:00)] hi");
    expect(
      withMessageTimestamp("hi", { sentAt, deliveredAt: at("2026-12-03T13:05:31Z"), timeZone }),
    ).toBe(
      "[sent Thursday 2026-12-03 13:42:07 CET (UTC+01:00), delivered Thursday 2026-12-03 14:05:31 CET (UTC+01:00)] hi",
    );
  });

  it("strips back to the provider text", () => {
    const sentAt = at("2026-12-03T12:42:07Z");
    for (const deliveredAt of [sentAt, at("2026-12-03T13:05:31Z")]) {
      const stamped = withMessageTimestamp("[draft] hi", { sentAt, deliveredAt, timeZone });
      expect(stripMessageTimestamp(stamped)).toBe("[draft] hi");
    }
  });

  it("leaves empty resumes and provider commands as sent", () => {
    const sentAt = at("2026-12-03T12:42:07Z");
    for (const text of ["", "/compact", "  /goal ship it", "$deploy now"]) {
      expect(withMessageTimestamp(text, { sentAt, deliveredAt: sentAt, timeZone })).toBe(text);
    }
  });
});

describe("withMergedPartNotes", () => {
  const timeZone = "Europe/Berlin";
  const image = (id: string) =>
    ({ type: "image", id, name: `${id}.png`, mimeType: "image/png", sizeBytes: 1 }) as const;
  const message = {
    text: "One\n\nmore\n\nTwo",
    attachments: [image("a"), image("b")],
    createdAt: at("2026-12-03T12:42:07Z"),
    mergedParts: [
      { sentAt: "2026-12-03T12:42:07.000Z", textLength: 9, attachmentIds: ["a"] },
      { sentAt: "2026-12-03T12:43:00.000Z", textLength: 0, attachmentIds: ["b"] },
      { sentAt: "2026-12-03T12:44:00.000Z", textLength: 3, attachmentIds: [] },
    ],
  };

  it("dates every part the message's own stamp does not cover and names its attachments", () => {
    const rest = [
      "[sent Thursday 2026-12-03 13:43:00 CET (UTC+01:00)] [attachment 2 of 2]",
      "[sent Thursday 2026-12-03 13:44:00 CET (UTC+01:00)] Two",
    ];
    expect(withMergedPartNotes(message, { timestamps: true, timeZone })).toBe(
      ["[attachment 1 of 2] One\n\nmore", ...rest].join("\n\n"),
    );
    expect(
      withMergedPartNotes(
        { ...message, createdAt: at("2026-12-03T12:50:00Z") },
        { timestamps: true, timeZone },
      ),
    ).toBe(
      [
        "[sent Thursday 2026-12-03 13:42:07 CET (UTC+01:00)] [attachment 1 of 2] One\n\nmore",
        ...rest,
      ].join("\n\n"),
    );
  });

  it("keeps only the attachment notes with timestamps off", () => {
    expect(withMergedPartNotes(message, { timestamps: false })).toBe(
      "[attachment 1 of 2] One\n\nmore\n\n[attachment 2 of 2]\n\nTwo",
    );
  });

  it("leaves text that no longer matches its parts unchanged", () => {
    expect(withMergedPartNotes({ ...message, text: "edited" }, { timestamps: true })).toBe(
      "edited",
    );
  });
});
