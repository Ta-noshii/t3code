import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { stripMessageTimestamp } from "../messageTimestamp.ts";

// Accepting a suggestion inserts only text, so repeating this prompt drops its attachments.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterV2TurnInput, "message" | "inlineContextLength">,
  suggestion: string,
): boolean {
  return (
    turn.message.attachments.length > 0 &&
    stripMessageTimestamp(turn.message.text.slice(turn.inlineContextLength).trimStart())
      .trim()
      .toLowerCase() === suggestion.toLowerCase()
  );
}
