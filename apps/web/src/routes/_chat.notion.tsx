import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { NotionView } from "../components/NotionView";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { workspaceAreaProps } from "../lib/workspaceFocus";

export const Route = createFileRoute("/_chat/notion")({
  component: NotionPage,
});

function NotionPage() {
  const gt = useGT();
  return (
    <SidebarInset
      {...workspaceAreaProps("notion", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Notion breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Notion</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <NotionView visible page={null} />
      </div>
    </SidebarInset>
  );
}
