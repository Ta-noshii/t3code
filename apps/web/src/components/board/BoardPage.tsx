import { useAtomValue } from "@effect/atom-react";
import {
  PINBOARD_TITLE_MAX_LENGTH,
  type PinboardCard,
  type PinboardCardKind,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { randomUUID } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { pinboard } from "~/state/pinboard";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BoardCard } from "./BoardCard";
import { groupBoardCards } from "./board.logic";

export function BoardPage() {
  const gt = useGT();
  const cards = useAtomValue(pinboard.cards);
  const canSave = useAtomValue(pinboard.canSave);
  const save = useAtomCommand(pinboard.save);
  const [showReleased, setShowReleased] = useState(false);
  const sections = groupBoardCards(cards);

  const persist = async (card: PinboardCard) => {
    const result = await save(card);
    if (!AsyncResult.isSuccess(result)) return;
    const { saved, total } = result.value;
    if (saved < total) {
      toastManager.add({
        type: "warning",
        title: gt("Board saved on {saved} of {total} servers", { saved, total }),
        description: gt("The others get it when they reconnect."),
      });
    }
  };
  const onSave = (card: PinboardCard) => void persist(card);

  return (
    <SidebarInset
      {...workspaceAreaProps("board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt("Board breadcrumb")}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="page title, the user's pinboard of work and checklists">Board</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>

        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="readable" className="min-h-full gap-5">
            {canSave ? (
              <AddCardForm onAdd={onSave} />
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>No server can hold the board</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>Connect a server that runs this version of T3 Code and can save settings.</T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}

            <BoardSection title={gt("Outstanding work")} count={sections.outstanding.length}>
              {sections.outstanding.length === 0 ? (
                <p className="px-2 text-sm text-muted-foreground">
                  <T>Nothing outstanding. Agents post unreleased work here as they go.</T>
                </p>
              ) : (
                sections.outstanding.map((card) => (
                  <BoardCard key={card.id} card={card} onSave={onSave} />
                ))
              )}
            </BoardSection>

            {sections.pinned.length > 0 ? (
              <BoardSection title={gt("Pinned")} count={sections.pinned.length}>
                {sections.pinned.map((card) => (
                  <BoardCard key={card.id} card={card} onSave={onSave} />
                ))}
              </BoardSection>
            ) : null}

            {sections.released.length > 0 ? (
              <section className="flex flex-col gap-2">
                <CollapsibleSectionHeader
                  expanded={showReleased}
                  onClick={() => setShowReleased((open) => !open)}
                  accessory={
                    <span className="text-xs text-muted-foreground">
                      {sections.released.length}
                    </span>
                  }
                >
                  <T>Released</T>
                </CollapsibleSectionHeader>
                {showReleased
                  ? sections.released.map((card) => (
                      <BoardCard key={card.id} card={card} onSave={onSave} />
                    ))
                  : null}
              </section>
            ) : null}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}

function BoardSection({
  title,
  count,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="flex items-baseline gap-2 px-2 text-xs font-medium text-muted-foreground">
        {title}
        {count > 0 ? <span className="tabular-nums">{count}</span> : null}
      </h2>
      {children}
    </section>
  );
}

function AddCardForm({ onAdd }: { readonly onAdd: (card: PinboardCard) => void }) {
  const gt = useGT();
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<PinboardCardKind>("checklist");

  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    // The save command stamps createdAt and updatedAt.
    onAdd({
      id: randomUUID(),
      kind,
      title: trimmed,
      ...(kind === "work" ? { status: "in_progress" as const } : {}),
      items: [],
      createdAt: 0,
      updatedAt: 0,
    });
    setTitle("");
  };

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Input
        className="min-w-48 flex-1"
        aria-label={gt("Card title")}
        placeholder={kind === "work" ? gt("Add a work card") : gt("Add a checklist")}
        value={title}
        maxLength={PINBOARD_TITLE_MAX_LENGTH}
        onChange={(event) => setTitle(event.target.value)}
      />
      <ToggleGroup
        aria-label={gt("Card kind")}
        value={[kind]}
        onValueChange={(next) => {
          const value = next[0];
          if (value === "work" || value === "checklist") setKind(value);
        }}
      >
        <Toggle value="checklist">
          <T>Checklist</T>
        </Toggle>
        <Toggle value="work">
          <T context="kind of board card that tracks a piece of work">Work</T>
        </Toggle>
      </ToggleGroup>
      <Button type="submit" disabled={!title.trim()}>
        <PlusIcon />
        <T>Add</T>
      </Button>
    </form>
  );
}
