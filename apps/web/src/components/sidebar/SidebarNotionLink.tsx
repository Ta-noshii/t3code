import { Link, useLocation } from "@tanstack/react-router";
import { T } from "gt-react";
import { ClipboardListIcon } from "lucide-react";

import { SidebarMenuButton, useSidebarMobile } from "../ui/sidebar";

export function SidebarNotionLink() {
  const active = useLocation({ select: (location) => location.pathname === "/notion" });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <SidebarMenuButton
      isActive={active}
      className="mb-1 px-2"
      render={<Link to="/notion" onClick={() => isMobile && setOpenMobile(false)} />}
    >
      <ClipboardListIcon />
      <span className="min-w-0 flex-1 truncate">
        <T>Notion</T>
      </span>
    </SidebarMenuButton>
  );
}
