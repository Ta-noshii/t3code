import type { TurnItemId } from "@t3tools/contracts";
import { messageRestartMode } from "@t3tools/client-runtime/state/thread-workflows";
import { T, useGT } from "gt-react";
import { PencilIcon } from "lucide-react";
import { use, useId, useState } from "react";
import { cn } from "~/lib/utils";
import type { ChatMessage } from "../../types";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { TimelineRowActivityCtx, TimelineRowCtx, type TimelineRow } from "./timelineRowContext";

/** Goes back to just after an agent message, with its words changed where the provider can. */
export function RestartFromMessageButton(props: {
  readonly message: ChatMessage;
  readonly projectedItem: NonNullable<Extract<TimelineRow, { kind: "message" }>["projectedItem"]>;
  /** Whether this message ends its turn. */
  readonly endsTurn: boolean;
  /** Floats over the row's corner on hover, for messages without a button row. */
  readonly floating?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { onRestartFromMessage } = ctx;
  if (onRestartFromMessage === undefined || props.message.text.trim() === "") return null;
  const { item } = props.projectedItem;
  const run = ctx.runs.find((candidate) => candidate.id === item.runId);
  const mode = messageRestartMode({
    projectedItem: props.projectedItem,
    runs: ctx.runs,
    endsTurn: props.endsTurn,
    serverRestartsFromMessages: ctx.restartsFromAnyMessage,
  });
  if (run === undefined || mode === null) return null;
  const label = mode === "message" ? gt`Edit and restart from here` : gt`Restart from here`;
  const button = (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          onClick={() => setOpen(true)}
          aria-label={label}
        />
      }
      label={label}
    >
      <PencilIcon className="size-3" />
    </SharedTooltipTrigger>
  );
  return (
    <>
      {props.floating ? (
        <div
          className={cn(
            "absolute top-0 right-0 rounded-md bg-background transition-opacity duration-200",
            "opacity-0 group-hover/assistant:opacity-100 focus-within:opacity-100",
            "pointer-coarse:static pointer-coarse:w-fit pointer-coarse:opacity-100",
          )}
        >
          {button}
        </div>
      ) : (
        button
      )}
      {open ? (
        <RestartFromMessageDialog
          editable={mode === "message"}
          text={props.message.text}
          onClose={() => setOpen(false)}
          onRestart={(text) => {
            setOpen(false);
            void onRestartFromMessage({
              message: props.message,
              turnCount: run.ordinal,
              ...(mode === "message"
                ? { afterMessage: { itemId: item.id, ...(text === undefined ? {} : { text }) } }
                : {}),
            });
          }}
        />
      ) : null}
    </>
  );
}

export interface RestartFromMessageRequest {
  readonly message: ChatMessage;
  readonly turnCount: number;
  /** Absent keeps the message's whole turn. */
  readonly afterMessage?: { readonly itemId: TurnItemId; readonly text?: string };
}

function RestartFromMessageDialog(props: {
  readonly editable: boolean;
  readonly text: string;
  readonly onClose: () => void;
  /** Gets the new words, or nothing when they are unchanged. */
  readonly onRestart: (text?: string) => void;
}) {
  const { isWorking } = use(TimelineRowActivityCtx);
  const gt = useGT();
  const formId = useId();
  const [text, setText] = useState(props.text);
  const canRestart = !isWorking && (!props.editable || text.trim() !== "");
  const submit = () => {
    if (!canRestart) return;
    props.onRestart(text.trim() === props.text.trim() ? undefined : text.trim());
  };
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {props.editable ? <T>Edit and restart from here</T> : <T>Restart from here</T>}
          </DialogTitle>
          <DialogDescription>
            {props.editable ? (
              <T>
                Everything after this message leaves the chat, and the agent remembers saying what
                you write here. Files stay as they are.
              </T>
            ) : (
              <T>
                Everything after this message leaves the chat. Files stay as they are. This agent's
                own words can't be edited.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            {props.editable ? (
              <Textarea
                autoFocus
                aria-label={gt`What the agent said`}
                rows={8}
                value={text}
                onChange={(event) => setText(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
                  event.preventDefault();
                  submit();
                }}
              />
            ) : null}
            {isWorking ? (
              <p role="status" className="mt-2 text-muted-foreground text-sm">
                <T>Stop the agent first, then restart from here.</T>
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canRestart}>
            <T>Restart</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
