import {
  AuthSettingsWriteScope,
  isNewerUserStatus,
  sessionGrantsScope,
  type AuthSessionState,
  type EnvironmentId,
  type ServerSettings,
  type UserStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { AtomCommand } from "./runtime.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

type StatusDraft = Pick<UserStatus, "available" | "message">;
type StatusWrite = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly patch: { readonly userStatus: UserStatus } };
};

export function createUserStatusAtoms<R, E, UpdateError>(input: {
  readonly runtime: Atom.AtomRuntime<R, E>;
  readonly environments: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly session: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly updateSettings: AtomCommand<StatusWrite, ServerSettings, UpdateError>;
}) {
  const snapshot = Atom.make((get) => {
    const targets: Array<{ environmentId: EnvironmentId; status: UserStatus | undefined }> = [];
    let status: UserStatus | undefined;
    for (const [environmentId, environment] of get(input.environments)) {
      if (!environment.entry.enabled || environment.connection.phase !== "connected") continue;
      const config = environment.serverConfig;
      if (config?.environment.capabilities.userStatus !== true) continue;

      const session = get(input.session(environmentId));
      if (
        session._tag !== "Success" ||
        !sessionGrantsScope(session.value, AuthSettingsWriteScope)
      ) {
        continue;
      }
      const saved = config.settings.userStatus;
      targets.push({ environmentId, status: saved });
      if (saved !== undefined && isNewerUserStatus(saved, status)) status = saved;
    }
    const next = { targets, status };
    return reuseUnchanged(Option.getOrUndefined(get.self<typeof next>()), next);
  });

  // One of the servers that received the edit can bring a reconnected one up to date.
  const sync = input.runtime.atom((get) => {
    const { targets, status } = get(snapshot);
    if (status === undefined) return Effect.void;
    return Effect.forEach(
      targets.filter((target) => isNewerUserStatus(status, target.status)),
      ({ environmentId }) =>
        input.updateSettings
          .run(get.registry, { environmentId, input: { patch: { userStatus: status } } })
          .pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
  });

  const save: AtomCommand<StatusDraft, { saved: number; total: number }, never> = {
    label: "user-status:save",
    run: Effect.fn("UserStatus.save")(function* (registry, draft: StatusDraft) {
      const { targets, status } = registry.get(snapshot);
      const now = yield* Clock.currentTimeMillis;
      const userStatus = {
        ...draft,
        message: draft.message.trim(),
        updatedAt: Math.max(now, (status?.updatedAt ?? -1) + 1),
      };
      const results = yield* Effect.forEach(
        targets,
        ({ environmentId }) =>
          Effect.exit(
            input.updateSettings.run(registry, {
              environmentId,
              input: { patch: { userStatus } },
            }),
          ),
        { concurrency: "unbounded" },
      );
      const saved = results.filter((result) => {
        if (!Exit.isSuccess(result) || result.value.userStatus === undefined) return false;
        const returned = result.value.userStatus;
        return (
          returned.updatedAt === userStatus.updatedAt &&
          returned.available === userStatus.available &&
          returned.message === userStatus.message
        );
      }).length;
      return { saved, total: targets.length };
    }),
  };
  return {
    sync,
    save,
    status: Atom.map(snapshot, (state) => state.status),
    canSave: Atom.map(snapshot, (state) => state.targets.length > 0),
  };
}
