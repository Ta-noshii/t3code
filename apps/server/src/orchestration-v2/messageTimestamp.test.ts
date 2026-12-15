import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import { stripMessageTimestamp } from "@t3tools/provider-core/server/promptSuggestion";

import { formatMessageTimestamp, withMessageTimestamp } from "./messageTimestamp.ts";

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
