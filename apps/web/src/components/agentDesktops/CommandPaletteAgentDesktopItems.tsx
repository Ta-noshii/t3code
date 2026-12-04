import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { MonitorIcon } from "lucide-react";

import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "~/components/CommandPalette.logic";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { agentDesktopStatesAtom, openAgentDesktopViewer } from "~/state/agentDesktops";

export const AGENT_DESKTOP_PALETTE_GROUP = "agent-desktops:list";

/** "Agent desktops": one entry per open desktop, which opens the viewer. */
export function useCommandPaletteAgentDesktopItem(): CommandPaletteSubmenuItem | null {
  const gt = useGT();
  const ids = useConnectedEnvironmentIds();
  const states = useAtomValue(agentDesktopStatesAtom(environmentIdsKey(ids)));
  const desktops = ids.flatMap((environmentId, index) =>
    (states[index]?.desktops ?? []).map((desktop) => ({ environmentId, desktop })),
  );
  if (desktops.length === 0) return null;
  const title = gt`Agent desktops`;
  return {
    kind: "submenu",
    value: "agent-desktops",
    title,
    searchTerms: ["agent desktop", "watch", "screen", "video", "hyprland"],
    icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <MonitorIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: AGENT_DESKTOP_PALETTE_GROUP,
        label: title,
        items: desktops.map(({ environmentId, desktop }) => ({
          kind: "action" as const,
          value: `agent-desktop:${environmentId}:${desktop.name}`,
          title: gt`Watch ${{ desktop: desktop.name }}`,
          description: [desktop.threadTitle, desktop.projectTitle].filter(Boolean).join(" · "),
          searchTerms: [desktop.name, desktop.threadTitle, desktop.projectTitle],
          icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            openAgentDesktopViewer({ environmentId, name: desktop.name });
          },
        })),
      },
    ],
  };
}
