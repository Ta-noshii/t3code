import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
  type EnvironmentId,
  type Pinboard,
  type PinboardCard,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  livePinboardCards,
  mergePinboard,
  nextPinboardUpdatedAt,
  pinboardCardsNewerThan,
} from "@t3tools/shared/pinboard";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { AtomCommand } from "./runtime.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

export type PinboardCardDraft = Omit<PinboardCard, "createdAt" | "updatedAt">;
type PinboardWrite = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly patch: { readonly pinboard: Pinboard } };
};

export function createPinboardAtoms<R, E, UpdateError>(input: {
  readonly runtime: Atom.AtomRuntime<R, E>;
  readonly environments: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly session: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly updateSettings: AtomCommand<PinboardWrite, ServerSettings, UpdateError>;
}) {
  const snapshot = Atom.make((get) => {
    const targets: Array<{ environmentId: EnvironmentId; board: Pinboard | undefined }> = [];
    let board: Pinboard = [];
    for (const [environmentId, environment] of get(input.environments)) {
      if (!environment.entry.enabled || environment.connection.phase !== "connected") continue;
      const config = environment.serverConfig;
      if (config?.environment.capabilities.pinboard !== true) continue;

      const session = get(input.session(environmentId));
      if (
        session._tag !== "Success" ||
        !sessionGrantsScope(session.value, AuthSettingsWriteScope)
      ) {
        continue;
      }
      const saved = config.settings.pinboard;
      targets.push({ environmentId, board: saved });
      if (saved !== undefined) board = mergePinboard(board, saved);
    }
    const next = { targets, board };
    return reuseUnchanged(Option.getOrUndefined(get.self<typeof next>()), next);
  });

  // Each server gets only the cards it lacks or holds older copies of.
  const sync = input.runtime.atom((get) => {
    const { targets, board } = get(snapshot);
    return Effect.forEach(
      targets,
      ({ environmentId, board: saved }) => {
        const missing = pinboardCardsNewerThan(board, saved);
        if (missing.length === 0) return Effect.void;
        return input.updateSettings
          .run(get.registry, { environmentId, input: { patch: { pinboard: missing } } })
          .pipe(Effect.ignore);
      },
      { concurrency: "unbounded", discard: true },
    );
  });

  const save: AtomCommand<PinboardCardDraft, { saved: number; total: number }, never> = {
    label: "pinboard:save",
    run: Effect.fn("Pinboard.save")(function* (registry, draft: PinboardCardDraft) {
      const { targets, board } = registry.get(snapshot);
      const previous = board.find((card) => card.id === draft.id);
      const now = yield* Clock.currentTimeMillis;
      const card: PinboardCard = {
        ...draft,
        createdAt: previous?.createdAt ?? now,
        updatedAt: nextPinboardUpdatedAt(now, previous),
      };
      const results = yield* Effect.forEach(
        targets,
        ({ environmentId }) =>
          Effect.exit(
            input.updateSettings.run(registry, {
              environmentId,
              input: { patch: { pinboard: [card] } },
            }),
          ),
        { concurrency: "unbounded" },
      );
      const saved = results.filter(
        (result) =>
          Exit.isSuccess(result) &&
          pinboardCardsNewerThan([card], result.value.pinboard).length === 0,
      ).length;
      return { saved, total: targets.length };
    }),
  };

  return {
    sync,
    save,
    cards: Atom.map(snapshot, (state) => livePinboardCards(state.board)),
    canSave: Atom.map(snapshot, (state) => state.targets.length > 0),
  };
}
