import { startsWithProviderCommand } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as ServerSettings from "../serverSettings.ts";

const ABBREVIATION = /^[A-Z]{2,5}$/;
const DELIVERY_GAP_MS = 60_000;

// en-US names American zones (EST) and en-GB European ones (CET, BST); others only have GMT+n.
function zoneAbbreviation(date: Date, timeZone: string): string {
  for (const locale of ["en-US", "en-GB"]) {
    const name = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" })
      .formatToParts(date)
      .find((part) => part.type === "timeZoneName")?.value;
    if (name !== undefined && ABBREVIATION.test(name)) return name;
  }
  return timeZone;
}

/** `Thursday 2026-12-03 13:42:07 CET (UTC+01:00)` in `timeZone`, the host's zone by default. */
export function formatMessageTimestamp(at: DateTime.Utc, timeZone?: string): string {
  const date = DateTime.toDate(at);
  const zone = timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  const gmtOffset = parts.timeZoneName ?? "GMT";
  const offset = gmtOffset === "GMT" ? "+00:00" : gmtOffset.slice(3);
  return `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${zoneAbbreviation(date, zone)} (UTC${offset})`;
}

const LEADING_STAMP =
  /^\[(?:sent )?[A-Z][a-z]+day \d{4}-\d{2}-\d{2} [^\]\n]*\(UTC[+-]\d{2}:\d{2}\)\] /;

/** The provider input without the stamp `withMessageTimestamp` put in front of it. */
export function stripMessageTimestamp(text: string): string {
  return text.replace(LEADING_STAMP, "");
}

/**
 * Prefixes provider input with when its message was sent, and when it reached the provider if
 * that was more than a minute later (a queued message). Stored messages never carry this.
 */
export function withMessageTimestamp(
  text: string,
  input: {
    readonly sentAt: DateTime.Utc;
    readonly deliveredAt: DateTime.Utc;
    readonly timeZone?: string;
  },
): string {
  if (text === "" || startsWithProviderCommand(text)) return text;
  const sent = formatMessageTimestamp(input.sentAt, input.timeZone);
  const gap = DateTime.toEpochMillis(input.deliveredAt) - DateTime.toEpochMillis(input.sentAt);
  const stamp =
    gap > DELIVERY_GAP_MS
      ? `[sent ${sent}, delivered ${formatMessageTimestamp(input.deliveredAt, input.timeZone)}]`
      : `[${sent}]`;
  return `${stamp} ${text}`;
}

/** Stamps `text` for a provider unless the server setting is off; a settings read error stamps. */
export const stampProviderMessage = Effect.fn("messageTimestamp.stampProviderMessage")(function* (
  settings: ServerSettings.ServerSettingsService["Service"],
  text: string,
  sentAt: DateTime.Utc,
) {
  const enabled = yield* settings.getSettings.pipe(
    Effect.map((value) => value.messageTimestampsForAgents),
    Effect.orElseSucceed(() => true),
  );
  if (!enabled) return text;
  return withMessageTimestamp(text, { sentAt, deliveredAt: yield* DateTime.now });
});
