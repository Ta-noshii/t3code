import { mSource, msg } from "gt-react";
import { PencilIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export const SENT_MESSAGE_EDIT_BANNER_ID = "sent-message-edit";

/** Shown while the composer holds a sent message that sending will replace. */
export function sentMessageEditBannerItem(
  input: {
    readonly submitting: boolean;
    /** Null when the turn has no finished file snapshot to restore. */
    readonly restoreFiles: boolean | null;
    readonly onRestoreFilesChange: (restoreFiles: boolean) => void;
    readonly onCancel: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: SENT_MESSAGE_EDIT_BANNER_ID,
    variant: "info",
    icon: <PencilIcon aria-hidden="true" />,
    title: resolve(msg("Editing a sent message")),
    description:
      input.restoreFiles === null
        ? resolve(
            msg(
              "Sending replaces it and everything after it. Files stay as they are: there is no snapshot to restore them from.",
            ),
          )
        : resolve(msg("Sending replaces it and everything after it.")),
    ...(input.restoreFiles === null
      ? {}
      : {
          children: (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch
                size="sm"
                checked={input.restoreFiles}
                disabled={input.submitting}
                onCheckedChange={input.onRestoreFilesChange}
              />
              {resolve(msg("Also undo file changes"))}
            </label>
          ),
        }),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        disabled={input.submitting}
        onPointerDown={(event) => event.preventDefault()}
        onClick={input.onCancel}
      >
        {resolve(msg("Cancel"))}
      </Button>
    ),
  };
}
