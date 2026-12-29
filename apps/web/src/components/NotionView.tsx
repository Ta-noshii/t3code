import { T } from "gt-react";
import { useEffect } from "react";

import { BrowserSurfaceSlot } from "../browser/BrowserSurfaceSlot";
import { NOTION_URL } from "../browser/notionLogin";
import { useNotionViewStore } from "../browser/notionViewStore";
import { NOTION_TAB_ID } from "../browser/NotionWebview";
import { isElectron } from "../env";

import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";

/**
 * Notion itself, signed in once and shared by its own page and the right panel. A browser tab
 * cannot embed it, so there it is a link.
 */
export function NotionView({
  visible,
  page,
}: {
  readonly visible: boolean;
  /** Null shows the start page; absent leaves the view where it is. */
  readonly page?: string | null;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one view serves every place, so the one on screen says what it shows
  useEffect(() => {
    if (visible && page !== undefined) useNotionViewStore.getState().show(page);
  }, [visible, page]);
  if (isElectron) {
    return (
      <BrowserSurfaceSlot tabId={NOTION_TAB_ID} visible={visible} className="min-h-0 flex-1" />
    );
  }
  return (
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
          render={<a href={page ?? NOTION_URL} target="_blank" rel="noopener noreferrer" />}
        >
          <T>Open Notion</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}
