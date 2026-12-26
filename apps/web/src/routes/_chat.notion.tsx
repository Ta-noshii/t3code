import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { BrowserSurfaceSlot } from "../browser/BrowserSurfaceSlot";
import { NOTION_TAB_ID, NOTION_URL } from "../browser/NotionWebview";
import { Button } from "../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { workspaceAreaProps } from "../lib/workspaceFocus";

export const Route = createFileRoute("/_chat/notion")({
  component: NotionPage,
});

/** Notion itself, signed in once. A browser tab cannot embed it, so there it is a link. */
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
        {isElectron ? (
          <BrowserSurfaceSlot tabId={NOTION_TAB_ID} visible className="min-h-0 flex-1" />
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <T>Notion opens in its own tab</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>The desktop app shows it here.</T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                size="sm"
                render={<a href={NOTION_URL} target="_blank" rel="noopener noreferrer" />}
              >
                <T>Open Notion</T>
              </Button>
            </EmptyContent>
          </Empty>
        )}
      </div>
    </SidebarInset>
  );
}
