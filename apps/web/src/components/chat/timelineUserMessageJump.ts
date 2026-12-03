type UserMessageJump = (direction: "previous" | "next") => boolean;

// Keyed by the list ref a chat hands its timeline, so a side chat's timeline never answers
// the main chat's keys.
const jumps = new WeakMap<object, UserMessageJump>();

export function registerTimelineUserMessageJump(listRef: object, jump: UserMessageJump) {
  jumps.set(listRef, jump);
  return () => {
    if (jumps.get(listRef) === jump) jumps.delete(listRef);
  };
}

/** Scrolls the timeline to the previous or next user message; false when there is none. */
export function jumpToTimelineUserMessage(listRef: object, direction: "previous" | "next") {
  return jumps.get(listRef)?.(direction) ?? false;
}
