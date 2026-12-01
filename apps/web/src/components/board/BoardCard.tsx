import {
  PINBOARD_ITEM_MAX_LENGTH,
  PINBOARD_MAX_ITEMS,
  PINBOARD_NOTE_MAX_LENGTH,
  type PinboardCard,
  type PinboardWorkStatus,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  EllipsisIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  MessageSquareIcon,
  PlusIcon,
} from "lucide-react";
import { useState } from "react";

import { cn, randomUUID } from "~/lib/utils";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { repositoryLabel } from "./board.logic";

export type BoardCardSave = (card: PinboardCard) => void;

const STATUS_ORDER: ReadonlyArray<PinboardWorkStatus> = [
  "in_progress",
  "blocked",
  "done",
  "released",
];
const STATUS_VARIANT = {
  in_progress: "info",
  blocked: "error",
  done: "warning",
  released: "success",
} as const;

function useStatusLabel() {
  const gt = useGT();
  return (status: PinboardWorkStatus) => {
    switch (status) {
      case "in_progress":
        return gt("In progress", { $context: "status of a work card on the board" });
      case "blocked":
        return gt("Blocked", { $context: "status of a work card on the board" });
      case "done":
        return gt("Not released", {
          $context: "status of a work card: finished but not shipped yet",
        });
      case "released":
        return gt("Released", { $context: "status of a work card on the board" });
    }
  };
}

function withNote(card: PinboardCard, note: string): PinboardCard {
  const { note: _previous, ...rest } = card;
  const trimmed = note.trim();
  return trimmed ? { ...rest, note: trimmed } : rest;
}

export function BoardCard({
  card,
  onSave,
}: {
  readonly card: PinboardCard;
  readonly onSave: BoardCardSave;
}) {
  const gt = useGT();
  const statusLabel = useStatusLabel();
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  const [itemDraft, setItemDraft] = useState<string | null>(null);
  const status = card.kind === "work" ? (card.status ?? "in_progress") : null;
  const commits = card.commits ?? [];

  const addItem = () => {
    const text = itemDraft?.trim();
    if (!text || card.items.length >= PINBOARD_MAX_ITEMS) {
      setItemDraft(null);
      return;
    }
    onSave({
      ...card,
      items: [...card.items, { id: randomUUID().slice(0, 8), text, done: false }],
    });
    setItemDraft("");
  };

  return (
    <article
      className={cn(
        "flex flex-col gap-2 rounded-lg border bg-card px-3 py-2.5 text-sm",
        status === "released" && "opacity-80",
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        {status ? (
          <Menu>
            <MenuTrigger
              render={
                <Badge
                  render={<button type="button" />}
                  variant={STATUS_VARIANT[status]}
                  className="mt-0.5 cursor-pointer"
                  aria-label={gt("Status: {status}", { status: statusLabel(status) })}
                />
              }
            >
              {statusLabel(status)}
              <ChevronDownIcon aria-hidden className="size-3" />
            </MenuTrigger>
            <MenuPopup align="start">
              {STATUS_ORDER.filter((next) => next !== status).map((next) => (
                <MenuItem key={next} onClick={() => onSave({ ...card, status: next })}>
                  {statusLabel(next)}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        <h3 className="min-w-0 flex-1 font-medium leading-6 break-words text-foreground">
          {card.title}
        </h3>
        <span className="mt-0.5 shrink-0 text-xs leading-5 text-muted-foreground">
          <RelativeTime timestamp={new Date(card.updatedAt).toISOString()} />
        </span>
        {card.thread ? (
          <SharedTooltipTrigger
            label={gt("Open the thread that posted this")}
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Open the thread that posted this")}
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    params={{
                      environmentId: card.thread.environmentId,
                      threadId: card.thread.threadId,
                    }}
                  />
                }
              />
            }
          >
            <MessageSquareIcon />
          </SharedTooltipTrigger>
        ) : null}
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Card actions for {title}", { title: card.title })}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {status && status !== "released" ? (
              <MenuItem onClick={() => onSave({ ...card, status: "released" })}>
                <T>Mark released</T>
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => setNoteDraft(card.note ?? "")}>
              {card.note ? <T>Edit note</T> : <T>Add note</T>}
            </MenuItem>
            <MenuItem onClick={() => setItemDraft("")}>
              <T>Add item</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem variant="destructive" onClick={() => onSave({ ...card, deleted: true })}>
              <T>Delete card</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {card.branch || card.repository || commits.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {card.repository ? (
            <SharedTooltipTrigger label={card.repository} render={<span className="truncate" />}>
              {repositoryLabel(card.repository)}
            </SharedTooltipTrigger>
          ) : null}
          {card.branch ? (
            <SharedTooltipTrigger
              label={card.branch}
              render={<span className="flex min-w-0 items-center gap-1" />}
            >
              <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate font-mono">{card.branch}</span>
            </SharedTooltipTrigger>
          ) : null}
          {commits.length > 0 ? (
            <SharedTooltipTrigger
              label={commits.join(" ")}
              render={<span className="flex min-w-0 items-center gap-1" />}
            >
              <GitCommitHorizontalIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate font-mono">
                {commits.slice(-4).join(" ")}
                {commits.length > 4 ? ` +${commits.length - 4}` : ""}
              </span>
            </SharedTooltipTrigger>
          ) : null}
        </div>
      ) : null}

      {noteDraft !== null ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            onSave(withNote(card, noteDraft));
            setNoteDraft(null);
          }}
        >
          <Textarea
            aria-label={gt("Note")}
            value={noteDraft}
            maxLength={PINBOARD_NOTE_MAX_LENGTH}
            rows={3}
            autoFocus
            onChange={(event) => setNoteDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setNoteDraft(null);
            }}
          />
          <div className="flex justify-end gap-2">
            <Button size="xs" variant="ghost" type="button" onClick={() => setNoteDraft(null)}>
              <T>Cancel</T>
            </Button>
            <Button size="xs" type="submit">
              <T>Save</T>
            </Button>
          </div>
        </form>
      ) : card.note ? (
        <button
          type="button"
          className="cursor-text text-left text-xs leading-5 whitespace-pre-wrap break-words text-muted-foreground"
          onClick={() => setNoteDraft(card.note ?? "")}
        >
          {card.note}
        </button>
      ) : null}

      {card.items.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {card.items.map((item) => (
            <li key={item.id}>
              <label className="flex cursor-pointer items-start gap-2 text-sm leading-5">
                <Checkbox
                  className="mt-0.5"
                  checked={item.done}
                  onCheckedChange={(done) =>
                    onSave({
                      ...card,
                      items: card.items.map((entry) =>
                        entry.id === item.id ? { ...entry, done } : entry,
                      ),
                    })
                  }
                />
                <span
                  className={cn(
                    "min-w-0 break-words",
                    item.done && "text-muted-foreground line-through",
                  )}
                >
                  {item.text}
                </span>
              </label>
            </li>
          ))}
        </ul>
      ) : null}

      {itemDraft !== null ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            addItem();
          }}
        >
          <Input
            size="sm"
            aria-label={gt("New item")}
            placeholder={gt("New item")}
            value={itemDraft}
            maxLength={PINBOARD_ITEM_MAX_LENGTH}
            autoFocus
            onChange={(event) => setItemDraft(event.target.value)}
            onBlur={() => {
              if (!itemDraft.trim()) setItemDraft(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") setItemDraft(null);
            }}
          />
        </form>
      ) : card.kind === "checklist" ? (
        <Button
          size="xs"
          variant="ghost-muted"
          className="self-start"
          onClick={() => setItemDraft("")}
        >
          <PlusIcon />
          <T>Add item</T>
        </Button>
      ) : null}
    </article>
  );
}
