import { useAtomValue } from "@effect/atom-react";
import {
  createAgentDesktopEnvironmentAtoms,
  defaultAgentDesktopVideoQuality,
  threadAgentDesktops,
} from "@t3tools/client-runtime/state/agentDesktops";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  AGENT_DESKTOP_ROUTE_PREFIX,
  AgentDesktopVideoQuality,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import type { MessageResolver } from "../i18n/messages";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentAtomList } from "./environmentAtomList";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const agentDesktopEnvironment = createAgentDesktopEnvironmentAtoms(connectionAtomRuntime);

const supportsAgentDesktopsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .agentDesktops === true,
  ),
);

/** Servers without agent desktops reject the subscription, so it waits for the capability. */
export function useSupportsAgentDesktops(environmentId: EnvironmentId) {
  return useAtomValue(supportsAgentDesktopsAtom(environmentId));
}

const agentDesktopStateAtom = (environmentId: EnvironmentId) =>
  agentDesktopEnvironment.state({ environmentId, input: {} });

export function useAgentDesktopState(environmentId: EnvironmentId) {
  const supported = useSupportsAgentDesktops(environmentId);
  return useEnvironmentQuery(supported ? agentDesktopStateAtom(environmentId) : null);
}

/** Each environment's desktops, or null while it has none to report or has not answered. */
export const agentDesktopStatesAtom = environmentAtomList(
  "web-agent-desktop-states",
  (environmentId) =>
    Atom.make((get) =>
      get(supportsAgentDesktopsAtom(environmentId))
        ? AsyncResult.getOrElse(get(agentDesktopStateAtom(environmentId)), () => null)
        : null,
    ),
);

// The names joined, so a list update that leaves the thread's desktops as they were re-renders nothing.
const threadAgentDesktopNamesAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  return Atom.make((get) => {
    if (!get(supportsAgentDesktopsAtom(environmentId))) return "";
    const state = AsyncResult.getOrElse(get(agentDesktopStateAtom(environmentId)), () => null);
    return threadAgentDesktops(state, threadId)
      .map((desktop) => desktop.name)
      .join("\n");
  });
});

const NO_NAMES_ATOM = Atom.make("").pipe(Atom.withLabel("web-agent-desktop-names:none"));

/**
 * The desktops the thread's agents and subagents have open, by name. Disabled, it lets go of the
 * list subscription, which keeps the server listing desktops every few seconds.
 */
export function useThreadAgentDesktopNames(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  enabled = true,
): ReadonlyArray<string> {
  const names = useAtomValue(
    enabled
      ? threadAgentDesktopNamesAtom(JSON.stringify([environmentId, threadId]))
      : NO_NAMES_ATOM,
  );
  return names === "" ? [] : names.split("\n");
}

// Media tickets stay valid for a few minutes and can be reused, so one serves every thumbnail and
// stream of an environment until a request fails and the view refreshes it.
const agentDesktopAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      return prepared === null
        ? Effect.never
        : resolveDeviceHubAccess({ prepared, hubBasePath: AGENT_DESKTOP_ROUTE_PREFIX });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`web-agent-desktop-access:${environmentId}`)),
);

export function useAgentDesktopAccess(
  environmentId: EnvironmentId,
  resolve?: MessageResolver,
): {
  readonly access: DeviceHubAccess | null;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const query = useEnvironmentQuery(agentDesktopAccessAtom(environmentId), resolve);
  return {
    access: query.error === null ? query.data : null,
    error: query.error,
    refresh: query.refresh,
  };
}

const connectionTargetAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId)))?.target
        ._tag ?? null,
  ),
);

const QUALITY_STORAGE_KEY = "t3code:agent-desktop-video-quality";
const StoredQuality = Schema.NullOr(AgentDesktopVideoQuality);

/** The last quality picked in the viewer; until one is picked, one that suits the connection. */
export function useAgentDesktopVideoQuality(environmentId: EnvironmentId) {
  const target = useAtomValue(connectionTargetAtom(environmentId));
  const [stored, setStored] = useLocalStorage(QUALITY_STORAGE_KEY, null, StoredQuality);
  return [stored ?? defaultAgentDesktopVideoQuality(target), setStored] as const;
}

export interface AgentDesktopViewerRequest {
  readonly environmentId: EnvironmentId;
  readonly name: string;
}

export const agentDesktopViewerAtom = Atom.make<AgentDesktopViewerRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-agent-desktop-viewer"),
);

export function openAgentDesktopViewer(request: AgentDesktopViewerRequest) {
  appAtomRegistry.set(agentDesktopViewerAtom, request);
}

export function closeAgentDesktopViewer() {
  appAtomRegistry.set(agentDesktopViewerAtom, null);
}
