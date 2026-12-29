import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { notionAppUrl, notionShownPage } from "../browser/notionLogin";
import { useNotionViewStore } from "../browser/notionViewStore";
import { isElectron } from "../env";
import { useQuietThreadProjection, useServerConfigs } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { NotionView } from "./NotionView";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

/** A thread's own Notion page, with the rest of Notion one click away. */
export function ThreadNotionView(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const { threadRef, visible } = props;
  const gt = useGT();
  const supported =
    useServerConfigs().get(threadRef.environmentId)?.environment.capabilities.threadNotionPage ===
    true;
  const thread = useQuietThreadProjection(threadRef)?.projection.thread;
  const saved = thread?.notionPage;
  const page = saved ? notionAppUrl(saved) : null;
  const [showing, setShowing] = useState<"thread" | "all">("thread");
  const [creating, setCreating] = useState(false);
  const shown = useNotionViewStore((state) => notionShownPage(state.url)?.url ?? null);
  const updateThread = useAtomCommand(threadEnvironment.updateMetadata);
  const setPage = (notionPage: string | null) =>
    void updateThread({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, notionPage },
    });
  const createPage = () => {
    setCreating(true);
    useNotionViewStore.getState().createPage((created) => {
      setCreating(false);
      setPage(created);
    });
  };
  const canUseShown = showing === "all" && shown !== null && shown !== page;

  // A draft has nothing to keep the page on yet.
  if (!supported || thread === undefined) return <NotionView visible={visible} page={null} />;
  if (!isElectron) return <NotionView visible={visible} page={page} />;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-2 py-1.5">
        <ToggleGroup
          aria-label={gt`Notion page`}
          value={[showing]}
          onValueChange={(value) => {
            const next = value[0];
            if (next !== "thread" && next !== "all") return;
            setShowing(next);
            setCreating(false);
          }}
        >
          <Toggle value="thread">
            <T>This thread</T>
          </Toggle>
          <Toggle value="all">
            <T>All of Notion</T>
          </Toggle>
        </ToggleGroup>
        {canUseShown ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setPage(shown);
              setShowing("thread");
            }}
          >
            <T>Use this page for the thread</T>
          </Button>
        ) : showing === "thread" && page !== null ? (
          <Button size="xs" variant="ghost-muted" onClick={() => setPage(null)}>
            <T>Unlink page</T>
          </Button>
        ) : null}
      </div>
      {showing === "all" ? (
        <NotionView key="all" visible={visible} page={null} />
      ) : page !== null ? (
        <NotionView key="page" visible={visible} page={page} />
      ) : creating ? (
        <NotionView key="new" visible={visible} />
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>
              <T>No page for this thread yet</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                Create one, or open a page under All of Notion and use it here. Agents in this
                thread can find it too.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={createPage}>
              <T>Create page</T>
            </Button>
          </EmptyContent>
        </Empty>
      )}
    </div>
  );
}
