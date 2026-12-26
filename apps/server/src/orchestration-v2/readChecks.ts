import type { OrchestrationV2RuntimeRequest, RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Read ones stay listed long enough for the agent to learn of them. */
const LISTED_READ_CHECKS = 5;
/** More cards than this would hide each other and the conversation. */
export const MAX_UNREAD_CHECKS = 5;

export interface ReadCheckState {
  readonly requestId: RuntimeRequestId;
  readonly title: string;
  readonly sentAt: string;
  readonly readAt: string | null;
}

/** Every message the user still has to confirm, then the latest they did, both oldest first. */
export function readCheckStates(
  requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
): ReadonlyArray<ReadCheckState> {
  const unread: ReadCheckState[] = [];
  const read: Array<ReadCheckState & { readonly readAt: string }> = [];
  for (const request of requests) {
    if (request.readCheck === undefined) continue;
    const state = {
      requestId: request.id,
      title: request.readCheck.title,
      sentAt: DateTime.formatIso(request.createdAt),
    };
    if (request.status === "pending") unread.push({ ...state, readAt: null });
    // A withdrawn or dismissed check was never confirmed, so it is not listed as read.
    else if (request.answers !== undefined && request.resolvedAt !== null)
      read.push({ ...state, readAt: DateTime.formatIso(request.resolvedAt) });
  }
  return [
    ...unread.toSorted((left, right) => left.sentAt.localeCompare(right.sentAt)),
    ...read
      .toSorted((left, right) => left.readAt.localeCompare(right.readAt))
      .slice(-LISTED_READ_CHECKS),
  ];
}

/** What the agent is told with its next turn, or undefined when it never asked for a confirmation. */
export function readCheckNote(requests: ReadonlyArray<OrchestrationV2RuntimeRequest>) {
  const states = readCheckStates(requests);
  if (states.length === 0) return undefined;
  const unread = states.filter((state) => state.readAt === null);
  const read = states.filter((state) => state.readAt !== null);
  return {
    key: "t3_read_checks",
    updatedAt: states.reduce((latest, { sentAt, readAt }) => {
      const at = readAt ?? sentAt;
      return at > latest ? at : latest;
    }, ""),
    text: [
      ...(unread.length === 0
        ? []
        : [
            "Not confirmed as read by the user. Assume they don't know it, whatever else they write:",
            ...unread.map((state) => `- ${state.title} (sent ${state.sentAt})`),
          ]),
      ...(read.length === 0
        ? []
        : [
            "Confirmed as read. That is not agreement:",
            ...read.map((state) => `- ${state.title} (read ${state.readAt})`),
          ]),
    ].join("\n"),
  };
}
