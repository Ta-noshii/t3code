import type { UsageProviderKind } from "@t3tools/contracts";
import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { PROVIDER_PRESENTATION, moveProvider } from "./usageProviders";

/** Reorders the Usage page's providers. Each change saves at once; Reset returns to the built-in order. */
export function UsageProviderOrderDialog({
  order,
  custom,
  hiddenProviders,
  onChange,
  onReset,
  onOpenChange,
}: {
  readonly order: readonly UsageProviderKind[];
  /** Whether `order` is the user's own rather than the built-in one. */
  readonly custom: boolean;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (order: readonly UsageProviderKind[]) => void;
  readonly onReset: () => void;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const move = (provider: UsageProviderKind, steps: number) =>
    onChange(moveProvider(order, provider, steps));
  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const from = order.indexOf(event.active.id as UsageProviderKind);
    const to = order.indexOf(event.over.id as UsageProviderKind);
    if (from !== -1 && to !== -1) move(order[from]!, to - from);
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <T>Provider order</T>
          </DialogTitle>
          <DialogDescription>
            <T>Limits, cost and tokens list providers in this order on this device.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={[...order]} strategy={verticalListSortingStrategy}>
              <ol
                aria-label={gt`Providers, first shown first`}
                className="divide-y divide-border/60 rounded-lg border border-border/60"
              >
                {order.map((provider, index) => (
                  <ProviderOrderRow
                    key={provider}
                    provider={provider}
                    position={index + 1}
                    count={order.length}
                    hidden={hiddenProviders.has(provider)}
                    onMove={(steps) => move(provider, steps)}
                  />
                ))}
              </ol>
            </SortableContext>
          </DndContext>
        </DialogPanel>
        <DialogFooter variant="bare" className="items-center sm:justify-between">
          <Button variant="ghost" disabled={!custom} onClick={onReset}>
            <T>Reset order</T>
          </Button>
          <Button onClick={() => onOpenChange(false)}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ProviderOrderRow({
  provider,
  position,
  count,
  hidden,
  onMove,
}: {
  readonly provider: UsageProviderKind;
  readonly position: number;
  readonly count: number;
  readonly hidden: boolean;
  readonly onMove: (steps: number) => void;
}) {
  const gt = useGT();
  const name = PROVIDER_PRESENTATION[provider].label;
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: provider });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex items-center gap-2 py-1.5 ps-1.5 pe-1.5",
        isDragging && "relative z-10 rounded-lg bg-background shadow-md",
      )}
    >
      <span
        ref={setActivatorNodeRef}
        {...listeners}
        aria-hidden
        className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 hover:text-foreground active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" />
      </span>
      <ProviderInstanceIcon
        driverKind={PROVIDER_PRESENTATION[provider].driverKind}
        displayName={name}
        iconClassName="size-4"
      />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm",
          hidden ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {name}
      </span>
      {hidden ? (
        <span className="shrink-0 text-2xs text-muted-foreground">
          <T context="provider filtered out of the usage page">Hidden</T>
        </span>
      ) : null}
      <span className="flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={position === 1}
          aria-label={gt`Move ${{ name }} up`}
          onClick={() => onMove(-1)}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={position === count}
          aria-label={gt`Move ${{ name }} down`}
          onClick={() => onMove(1)}
        >
          <ArrowDownIcon />
        </Button>
      </span>
    </li>
  );
}
