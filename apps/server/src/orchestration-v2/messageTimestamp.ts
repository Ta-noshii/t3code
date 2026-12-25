import {
  type OrchestrationV2ConversationMessage,
  startsWithProviderCommand,
} from "@t3tools/contracts";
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

function attachmentNote(numbers: ReadonlyArray<number>, total: number): string | undefined {
  if (numbers.length === 0) return undefined;
  return numbers.length === 1
    ? `[attachment ${numbers[0]} of ${total}]`
    : `[attachments ${numbers.join(", ")} of ${total}]`;
}

/**
 * A merged message's text with each part's sent time and attachments before it. The message's own
 * stamp already covers a first part sent at `createdAt`. Text that no longer matches is unchanged.
 */
export function withMergedPartNotes(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "mergedParts"> & {
    readonly createdAt?: DateTime.Utc;
  },
  options: { readonly timestamps: boolean; readonly timeZone?: string },
): string {
  const { text, attachments, mergedParts } = message;
  if (mergedParts === undefined || startsWithProviderCommand(text)) return text;
  const separator = "\n\n";
  let offset = 0;
  const parts = mergedParts.map((part) => {
    const partText = text.slice(offset, offset + part.textLength);
    if (part.textLength > 0) offset += part.textLength + separator.length;
    return { ...part, text: partText };
  });
  const rejoined = parts.flatMap((part) => (part.text === "" ? [] : [part.text])).join(separator);
  if (rejoined !== text || parts.some((part) => part.text.length !== part.textLength)) return text;
  return parts
    .map((part, index) => {
      const sentAt = DateTime.makeUnsafe(part.sentAt);
      const covered =
        index === 0 &&
        message.createdAt !== undefined &&
        DateTime.toEpochMillis(sentAt) === DateTime.toEpochMillis(message.createdAt);
      const numbers = part.attachmentIds.flatMap((id) => {
        const position = attachments.findIndex((attachment) => attachment.id === id);
        return position === -1 ? [] : [position + 1];
      });
      return [
        options.timestamps && !covered
          ? `[sent ${formatMessageTimestamp(sentAt, options.timeZone)}]`
          : undefined,
        attachmentNote(numbers, attachments.length),
        part.text === "" ? undefined : part.text,
      ]
        .filter((piece) => piece !== undefined)
        .join(" ");
    })
    .filter((part) => part !== "")
    .join(separator);
}

const timestampsEnabled = (settings: ServerSettings.ServerSettingsService["Service"]) =>
  settings.getSettings.pipe(
    Effect.map((value) => value.messageTimestampsForAgents),
    Effect.orElseSucceed(() => true),
  );

/** `withMergedPartNotes` with the server's timestamp setting. */
export const mergedMessageText = (
  settings: ServerSettings.ServerSettingsService["Service"],
  message: Parameters<typeof withMergedPartNotes>[0],
) =>
  message.mergedParts === undefined
    ? Effect.succeed(message.text)
    : Effect.map(timestampsEnabled(settings), (timestamps) =>
        withMergedPartNotes(message, { timestamps }),
      );

/** Stamps `text` for a provider unless the server setting is off; a settings read error stamps. */
export const stampProviderMessage = Effect.fn("messageTimestamp.stampProviderMessage")(function* (
  settings: ServerSettings.ServerSettingsService["Service"],
  text: string,
  sentAt: DateTime.Utc,
) {
  if (!(yield* timestampsEnabled(settings))) return text;
  return withMessageTimestamp(text, { sentAt, deliveredAt: yield* DateTime.now });
});
