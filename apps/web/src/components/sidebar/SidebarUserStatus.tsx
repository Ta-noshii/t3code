import { useAtomValue } from "@effect/atom-react";
import { USER_STATUS_MAX_LENGTH } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { MoonIcon } from "lucide-react";
import { useState } from "react";

import { userStatus } from "../../state/userStatus";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

export function SidebarUserStatus() {
  const gt = useGT();
  const status = useAtomValue(userStatus.status);
  const canSave = useAtomValue(userStatus.canSave);
  const save = useAtomCommand(userStatus.save);
  const [open, setOpen] = useState(false);
  const [available, setAvailable] = useState(true);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  if (!canSave) return null;

  const away = status !== undefined && !status.available;
  const label = away
    ? gt("Status: unavailable")
    : status?.message
      ? gt("Status: available")
      : gt("Set your status");

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setAvailable(status?.available ?? true);
      setMessage(status?.message ?? "");
    }
    setOpen(next);
  };

  const handleSave = async () => {
    setSaving(true);
    const result = await save({ available, message });
    setSaving(false);
    if (!AsyncResult.isSuccess(result)) return;
    const { saved, total } = result.value;
    if (saved < total) {
      toastManager.add({
        type: "warning",
        title: gt("Status saved on {saved} of {total} servers", { saved, total }),
        description: gt("The others get it when they reconnect."),
      });
    }
    setOpen(false);
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger render={<SidebarMenuButton aria-label={label} title={label} size="icon" />}>
          {away ? (
            // The menu button recolors its direct svg children.
            <span className="text-warning">
              <MoonIcon className="size-4" />
            </span>
          ) : (
            <span aria-hidden className="m-[3px] size-2.5 rounded-full bg-success" />
          )}
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="lg">
          <div className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3 text-sm font-medium">
              <T>Available for replies</T>
              <Switch checked={available} onCheckedChange={setAvailable} />
            </label>
            <Textarea
              aria-label={gt("Status note for agents")}
              placeholder={gt("I'm asleep. Keep working as far as you can.")}
              value={message}
              maxLength={USER_STATUS_MAX_LENGTH}
              onChange={(event) => setMessage(event.target.value)}
              rows={3}
            />
            <p className="text-xs text-muted-foreground">
              <T>
                Agents see this note on every turn and when they ask you something. It syncs to all
                your connected servers.
              </T>
            </p>
            <div className="flex justify-end">
              <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
                <T>Save</T>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
