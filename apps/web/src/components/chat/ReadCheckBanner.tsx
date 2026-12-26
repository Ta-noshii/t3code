import type { RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";
import type { ThreadPendingReadCheck } from "@t3tools/client-runtime/state/thread-requests";
import { mSource, msg } from "gt-react";
import { CheckIcon, MailIcon } from "lucide-react";

import type { MessageResolver } from "~/i18n/messages";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/**
 * A message the agent wants confirmed, in full, until the user says they read it. One at a time,
 * oldest first, so none is confirmed without its text on screen.
 */
export function readCheckBannerItem(
  input: {
    readonly readChecks: ReadonlyArray<ThreadPendingReadCheck>;
    readonly respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
    readonly disabled: boolean;
    readonly cwd: string | undefined;
    readonly threadRef: ScopedThreadRef;
    readonly onConfirm: (readCheck: ThreadPendingReadCheck) => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem | null {
  const readCheck = input.readChecks[0];
  if (readCheck === undefined) return null;
  const more = input.readChecks.length - 1;
  return {
    id: `read-check:${readCheck.requestId}`,
    variant: "info",
    icon: <MailIcon className="text-info-foreground" />,
    title: readCheck.title,
    children: (
      <>
        <ComposerBanner.Scroll key={readCheck.requestId}>
          <ChatMarkdown
            text={readCheck.text}
            cwd={input.cwd}
            threadRef={input.threadRef}
            lineBreaks
            className="px-2 pb-1 text-foreground/85 wrap-anywhere"
          />
        </ComposerBanner.Scroll>
        <div className="flex items-center justify-end gap-3 px-2 pt-1 pb-1.5">
          {more > 0 ? (
            <span className="text-muted-foreground text-xs">
              {resolve(msg`${{ count: more }} more to read`)}
            </span>
          ) : null}
          <Button
            size="xs"
            disabled={input.disabled || input.respondingRequestIds.includes(readCheck.requestId)}
            onClick={() => input.onConfirm(readCheck)}
          >
            <CheckIcon />
            {resolve(msg("I've read it"))}
          </Button>
        </div>
      </>
    ),
  };
}
