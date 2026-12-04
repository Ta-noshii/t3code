import {
  createAgentDesktopEnvironmentAtoms,
  threadAgentDesktops,
} from "@t3tools/client-runtime/state/agentDesktops";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { AGENT_DESKTOP_ROUTE_PREFIX, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";

import { connectionAtomRuntime } from "../connection/runtime";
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

/** Whether the environment serves agent desktops; servers without them reject the subscription. */
export function useSupportsAgentDesktops(environmentId: EnvironmentId) {
  return useAtomValue(supportsAgentDesktopsAtom(environmentId));
}

const agentDesktopStateAtom = (environmentId: EnvironmentId) =>
  agentDesktopEnvironment.state({ environmentId, input: {} });

export function useAgentDesktopState(environmentId: EnvironmentId) {
  const supported = useSupportsAgentDesktops(environmentId);
  return useEnvironmentQuery(supported ? agentDesktopStateAtom(environmentId) : null);
}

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

/** The desktops the thread's agents and subagents have open, by name. */
export function useThreadAgentDesktopNames(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<string> {
  const names = useAtomValue(
    threadAgentDesktopNamesAtom(JSON.stringify([environmentId, threadId])),
  );
  return names === "" ? [] : names.split("\n");
}

// Media tickets stay valid for a few minutes and can be reused, so one serves every thumbnail and
// stream of an environment until a request fails and the viewer refreshes it.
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
    .pipe(Atom.withLabel(`mobile-agent-desktop-access:${environmentId}`)),
);

export function useAgentDesktopAccess(environmentId: EnvironmentId) {
  const query = useEnvironmentQuery(agentDesktopAccessAtom(environmentId));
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

export function useAgentDesktopConnectionTarget(environmentId: EnvironmentId) {
  return useAtomValue(connectionTargetAtom(environmentId));
}
