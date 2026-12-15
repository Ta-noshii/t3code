import { ComposerControl, ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon, FolderIcon, PlusIcon, ScaleIcon } from "lucide-react";
import { Fragment, memo, useState } from "react";
import { T, useGT } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import {
  ADD_TO_MACHINE_LABEL_CLASS,
  type CopyTargetOption,
  type EnvironmentOption,
} from "./BranchToolbar.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectPinButton } from "./ProjectPinButton";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "./ui/menu";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { textDirection } from "~/textDirection";

interface BranchToolbarEnvironmentSelectorProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  /** A started chat stays where it runs; picking a project elsewhere copies it there. */
  copyTargets?: readonly CopyTargetOption[] | undefined;
  onCopyToEnvironment?: ((target: CopyTargetOption) => void) | undefined;
  onAddToMachine?: (() => void) | undefined;
}

// Action values cannot collide with server-minted environment IDs.
const AUTO_VALUE = "action:auto";
const ADD_MACHINE_VALUE = "action:add-machine";
const environmentValue = (id: EnvironmentId) => `env:${id}`;

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
  copyTargets,
  onCopyToEnvironment,
  onAddToMachine,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const composerFloatingLayerProps = useComposerMenuProps();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.host");
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    availableEnvironments,
    (env) => env.environmentId,
    open,
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt`Auto balance` }]
      : []),
    ...orderedEnvironments.map((env) => ({
      value: environmentValue(env.environmentId),
      label: env.label,
    })),
    ...(onAddToMachine ? [{ value: ADD_MACHINE_VALUE, label: gt`Add to another machine` }] : []),
  ];

  // Match the xs control's height and padding: the composer strip has no min-height,
  // and its glass seam assumes that height even when this label is the only control.
  if (envLocked && copyTargets && copyTargets.length > 0 && onCopyToEnvironment) {
    return (
      <CopyEnvironmentSelector
        activeEnvironment={activeEnvironment}
        copyTargets={copyTargets}
        onCopyToEnvironment={onCopyToEnvironment}
      />
    );
  }

  if (envLocked || (onEnvironmentChange === undefined && onAddToMachine === undefined)) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          className="size-3 shrink-0"
        />
        <ComposerContextLabel>
          <span dir={activeEnvironment ? textDirection(activeEnvironment.label) : undefined}>
            {activeEnvironment?.label ?? gt`Run on`}
          </span>
        </ComposerContextLabel>
      </span>
    );
    return (
      <SharedTooltipTrigger render={lockedRow} label={activeEnvironment?.label ?? gt`Run on`} />
    );
  }

  const triggerLabel = autoEnvironmentLabel ?? activeEnvironment?.label;
  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={autoEnvironmentLabel ? AUTO_VALUE : environmentValue(environmentId)}
      onValueChange={(value) => {
        if (value === ADD_MACHINE_VALUE) {
          onAddToMachine?.();
        } else if (value === AUTO_VALUE) {
          onAutoEnvironment?.();
        } else if (value?.startsWith("env:")) {
          onEnvironmentChange?.(value.slice(4) as EnvironmentId);
        }
      }}
      items={environmentItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 max-w-full"
            aria-label={gt`Run on`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
        label={
          <>
            {autoEnvironmentLabel ?? activeEnvironment?.label ?? gt`Run on`}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {autoEnvironmentLabel ? (
          <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className="size-3 shrink-0"
          />
        )}
        <ComposerContextLabel>
          <span dir={triggerLabel ? textDirection(triggerLabel) : undefined}>
            <SelectValue />
          </span>
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (env) => env.environmentId,
            (env) => setEnvironmentPinned(env.environmentId, !env.pinned),
          )
        }
        {...composerFloatingLayerProps}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value={AUTO_VALUE}
              onClick={() => {
                if (autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? gt`Auto balance`}
              </span>
            </SelectItem>
          )}
          {orderedEnvironments.map((env, index) => {
            const showPinnedBreak = isPinnedSectionBoundary(
              orderedEnvironments,
              index,
              (candidate) => candidate.pinned === true,
            );
            return (
              <Fragment key={env.environmentId}>
                {showPinnedBreak ? <SelectSeparator /> : null}
                <SelectItem
                  value={environmentValue(env.environmentId)}
                  data-pin-item-id={env.environmentId}
                  disabled={
                    onEnvironmentChange === undefined && env.environmentId !== environmentId
                  }
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5">
                    <EnvironmentMachineIcon kind={env.machine} className="size-3 shrink-0" />
                    <span className="min-w-0 flex-1 truncate" dir={textDirection(env.label)}>
                      {env.label}
                    </span>
                    <ProjectPinButton
                      name={env.label}
                      pinned={env.pinned === true}
                      shortcutLabel={pinShortcutLabel}
                      onToggle={() => setEnvironmentPinned(env.environmentId, !env.pinned)}
                    />
                  </span>
                </SelectItem>
              </Fragment>
            );
          })}
          {onAddToMachine ? (
            <SelectItem value={ADD_MACHINE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <PlusIcon aria-hidden="true" className="size-3" />
                <T>Add to another machine</T>
              </span>
            </SelectItem>
          ) : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});

/**
 * Menu body for a started chat: the machine it runs on, then one submenu per
 * other environment listing the projects the chat can be copied into.
 */
export function CopyEnvironmentMenuContent({
  activeEnvironment,
  copyTargets,
  onCopyToEnvironment,
}: {
  activeEnvironment: EnvironmentOption | null;
  copyTargets: readonly CopyTargetOption[];
  onCopyToEnvironment: (target: CopyTargetOption) => void;
}) {
  const composerFloatingLayerProps = useComposerMenuProps();
  const groups = new Map<EnvironmentId, CopyTargetOption[]>();
  for (const target of copyTargets) {
    const group = groups.get(target.environmentId) ?? [];
    group.push(target);
    groups.set(target.environmentId, group);
  }

  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>This chat runs on</MenuGroupLabel>
        <MenuItem>
          <EnvironmentMachineIcon kind={activeEnvironment?.machine ?? "server"} />
          <span className="min-w-0 flex-1 truncate">{activeEnvironment?.label ?? "Unknown"}</span>
          <CheckIcon className="ms-3" />
        </MenuItem>
      </MenuGroup>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>Copy this chat to another machine</MenuGroupLabel>
        {Array.from(groups.values(), (targets) => {
          const first = targets[0]!;
          if (!first.connected) {
            return (
              <MenuItem key={first.environmentId} disabled>
                <EnvironmentMachineIcon kind={first.machine} />
                <span className="min-w-0 flex-1 truncate">{first.environmentLabel}</span>
                <span className="ms-3 text-muted-foreground text-xs">offline</span>
              </MenuItem>
            );
          }
          return (
            <MenuSub key={first.environmentId}>
              <MenuSubTrigger>
                <EnvironmentMachineIcon kind={first.machine} />
                <span className="min-w-0 flex-1 truncate">{first.environmentLabel}</span>
              </MenuSubTrigger>
              <MenuSubPopup {...composerFloatingLayerProps}>
                <MenuGroup>
                  <MenuGroupLabel>Into project</MenuGroupLabel>
                  {targets.map((target) => (
                    <MenuItem key={target.projectId} onClick={() => onCopyToEnvironment(target)}>
                      <FolderIcon />
                      <span className="min-w-0 flex-1 truncate">{target.projectLabel}</span>
                      {target.sameProject ? (
                        <span className="ms-3 text-muted-foreground text-xs">same project</span>
                      ) : null}
                    </MenuItem>
                  ))}
                </MenuGroup>
              </MenuSubPopup>
            </MenuSub>
          );
        })}
      </MenuGroup>
    </>
  );
}

/** Environment chip of a started chat. Opens the copy menu. */
function CopyEnvironmentSelector({
  activeEnvironment,
  copyTargets,
  onCopyToEnvironment,
}: {
  activeEnvironment: EnvironmentOption | null;
  copyTargets: readonly CopyTargetOption[];
  onCopyToEnvironment: (target: CopyTargetOption) => void;
}) {
  const composerFloatingLayerProps = useComposerMenuProps();
  const label = activeEnvironment?.label ?? "Run on";

  return (
    <Menu modal={false}>
      <SharedTooltipTrigger
        label={`Runs on ${label}. Click to copy this chat to another machine.`}
        render={
          <MenuTrigger
            render={<ComposerControl size="xs" />}
            className="min-w-0 max-w-full"
            aria-label={`Runs on ${label}. Copy this chat to another machine`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
      >
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          className="size-3 shrink-0"
        />
        <ComposerContextLabel>{label}</ComposerContextLabel>
        <ChevronDownIcon className="size-3 shrink-0 opacity-50" />
      </SharedTooltipTrigger>
      <MenuPopup align="start" side="top" {...composerFloatingLayerProps}>
        <CopyEnvironmentMenuContent
          activeEnvironment={activeEnvironment}
          copyTargets={copyTargets}
          onCopyToEnvironment={onCopyToEnvironment}
        />
      </MenuPopup>
    </Menu>
  );
}
