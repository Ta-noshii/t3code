import { useAtomValue } from "@effect/atom-react";
import type { AgentDesktop, AgentDesktopState, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { SettingsSection } from "~/components/settings/settingsLayout";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { agentDesktopStatesAtom, openAgentDesktopViewer } from "~/state/agentDesktops";
import { AgentDesktopThumbnail } from "./AgentDesktopThumbnail";

/** Every connected machine's agent desktops. */
export function AgentDesktopsSettings() {
  const gt = useGT();
  const ids = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const states = useAtomValue(agentDesktopStatesAtom(environmentIdsKey(ids)));
  const members = ids
    .map((environmentId, index) => ({ environmentId, state: states[index] ?? null }))
    .filter(
      (member): member is { environmentId: EnvironmentId; state: AgentDesktopState } =>
        member.state?.supported === true,
    );
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  return (
    <SettingsSection id="agent-desktops" title={gt`Agent desktops`} variant="plain">
      {members.length === 0 ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Agent desktops show up here when an agent opens one on a Linux machine that has the agent-desktop tool.`}
        </p>
      ) : (
        <AgentDesktopList
          groups={members.map(({ environmentId, state }) => ({
            environmentId,
            label: members.length > 1 ? labelOf(environmentId) : null,
            desktops: state.desktops,
          }))}
        />
      )}
    </SettingsSection>
  );
}

export function AgentDesktopList(props: {
  readonly groups: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string | null;
    readonly desktops: ReadonlyArray<AgentDesktop>;
  }>;
}) {
  const gt = useGT();
  return (
    <div className="space-y-4 px-3 sm:px-4">
      {props.groups.map((group) => (
        <div key={group.environmentId} className="space-y-2">
          {group.label === null ? null : (
            <h3 className="text-xs font-medium uppercase text-muted-foreground">{group.label}</h3>
          )}
          {group.desktops.length === 0 ? (
            <p className="text-sm text-muted-foreground">{gt`No agent desktops are open.`}</p>
          ) : (
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3">
              {group.desktops.map((desktop) => (
                <li key={desktop.name}>
                  <AgentDesktopCard environmentId={group.environmentId} desktop={desktop} />
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

function AgentDesktopCard(props: {
  readonly environmentId: EnvironmentId;
  readonly desktop: AgentDesktop;
}) {
  const gt = useGT();
  const { desktop } = props;
  const context = [desktop.threadTitle, desktop.projectTitle].filter(Boolean).join(" · ");
  const apps = desktop.apps.map((app) => app.title || app.className).join(", ");
  return (
    <button
      type="button"
      aria-label={gt`Watch ${{ desktop: desktop.name }}`}
      onClick={() =>
        openAgentDesktopViewer({ environmentId: props.environmentId, name: desktop.name })
      }
      className="group block w-full cursor-pointer overflow-hidden rounded-xl border bg-card text-left transition-colors hover:border-ring/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <AgentDesktopThumbnail
        environmentId={props.environmentId}
        name={desktop.name}
        className="aspect-video w-full"
      />
      <span className="block space-y-0.5 px-3 py-2">
        <span className="block truncate text-sm font-medium text-foreground">{desktop.name}</span>
        {context ? (
          <span className="block truncate text-xs text-muted-foreground">{context}</span>
        ) : null}
        {apps ? <span className="block truncate text-xs text-muted-foreground">{apps}</span> : null}
      </span>
    </button>
  );
}
