import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import { T } from "gt-react";
import { ClipboardListIcon } from "lucide-react";

import { pinboard } from "../../state/pinboard";
import { countOutstanding } from "../board/board.logic";
import { SidebarMenuButton, useSidebarMobile } from "../ui/sidebar";

export function SidebarBoardLink() {
  const canSave = useAtomValue(pinboard.canSave);
  const cards = useAtomValue(pinboard.cards);
  const active = useLocation({ select: (location) => location.pathname === "/board" });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (!canSave) return null;
  const outstanding = countOutstanding(cards);

  return (
    <SidebarMenuButton
      isActive={active}
      className="mb-1 px-2"
      render={<Link to="/board" onClick={() => isMobile && setOpenMobile(false)} />}
    >
      <ClipboardListIcon />
      <span className="min-w-0 flex-1 truncate">
        <T context="sidebar link to the user's pinboard">Board</T>
      </span>
      {outstanding > 0 ? (
        <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground">
          {outstanding}
        </span>
      ) : null}
    </SidebarMenuButton>
  );
}
