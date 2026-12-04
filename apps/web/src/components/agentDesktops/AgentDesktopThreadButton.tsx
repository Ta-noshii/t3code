import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react";
import { use, useSyncExternalStore } from "react";

import { HiddenThreadContext } from "~/components/chat/backgroundThread";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { openAgentDesktopViewer, useThreadAgentDesktopNames } from "~/state/agentDesktops";
import { AgentDesktopThumbnail } from "./AgentDesktopThumbnail";

const readDocumentVisible = () => getDocumentActivity().visible;

const TRIGGER_CLASS =
  "relative inline-flex shrink-0 cursor-pointer items-center rounded-md ring-1 ring-border transition-shadow hover:ring-ring/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]";

/** A live thumbnail of the first desktop the thread's agents have open; nothing when none is. */
export function AgentDesktopThreadButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const hidden = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentActivity,
    readDocumentVisible,
    readDocumentVisible,
  );
  const names = useThreadAgentDesktopNames(
    props.environmentId,
    props.threadId,
    documentVisible && !hidden,
  );
  const first = names[0];
  if (first === undefined) return null;
  const count = names.length;
  const label = gt`${plural(
    { count },
    {
      "=1": "Watch agent desktop",
      other: part`Watch ${{ count }} agent desktops`,
    },
  )}`;
  const content = (
    <>
      <AgentDesktopThumbnail
        environmentId={props.environmentId}
        name={first}
        className="h-6 w-10 rounded-md"
      />
      {count > 1 ? (
        <span className="-top-1.5 -right-1.5 absolute min-w-4 rounded-full bg-primary px-1 text-center text-3xs font-semibold leading-4 text-primary-foreground">
          {count}
        </span>
      ) : null}
    </>
  );
  const open = (name: string) =>
    openAgentDesktopViewer({ environmentId: props.environmentId, name });
  if (count === 1) {
    return (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            className={TRIGGER_CLASS}
            onClick={() => open(first)}
          />
        }
        label={label}
      >
        {content}
      </SharedTooltipTrigger>
    );
  }
  return (
    <Menu>
      <MenuTrigger render={<button type="button" aria-label={label} className={TRIGGER_CLASS} />}>
        {content}
      </MenuTrigger>
      <MenuPopup align="end">
        {names.map((name) => (
          <MenuItem key={name} onClick={() => open(name)}>
            {name}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
