import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as DetachedClaudeCli from "./Adapters/claudeDetachedCli.ts";
import * as DetachedCodex from "./Adapters/codexDetachedServer.ts";

/** A provider process that outlives the server and still holds a thread's work. */
export interface LiveProviderProcess {
  readonly threadId: string;
  /** No turn is running, so only background work could wake the thread. */
  readonly idle: boolean;
  readonly holds: (nativeThreadId: string | null | undefined) => boolean;
}

const stateDirectory = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return undefined;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  return Option.getOrUndefined(config)?.stateDir;
});

/** Read fresh from disk, both by the stopping server and by the next one. */
export const readLiveProviderProcesses: Effect.Effect<ReadonlyArray<LiveProviderProcess>> =
  Effect.gen(function* () {
    const stateDir = yield* stateDirectory;
    if (stateDir === undefined) return [];
    return [
      ...DetachedClaudeCli.liveDetachedClaudeClis(
        DetachedClaudeCli.detachedClaudeCliRoot(stateDir),
      ).map((entry) => ({
        threadId: entry.meta.threadId,
        idle: entry.idle,
        holds: (id: string | null | undefined) => DetachedClaudeCli.holdsSession(entry, id),
      })),
      ...DetachedCodex.liveDetachedCodexTurns(DetachedCodex.detachedCodexRoot(stateDir)).map(
        ({ threadId, nativeThreadId }) => ({
          threadId,
          idle: false,
          holds: (id: string | null | undefined) => id === nativeThreadId,
        }),
      ),
    ];
  });

/** Codex app-servers belong to no thread, so nothing else notices one that no session takes back. */
export const reapUnclaimedProviderProcesses = Effect.gen(function* () {
  const stateDir = yield* stateDirectory;
  if (stateDir !== undefined)
    DetachedCodex.reapUnclaimedDetachedCodex(DetachedCodex.detachedCodexRoot(stateDir));
});
