// oxlint-disable effecttsgo/node-builtin-import -- The login needs random bytes and a base64url SHA-256, nothing the Effect service adds to.
import * as NodeCrypto from "node:crypto";

import type { DesktopNotionLoginResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const { logWarning } = makeComponentLogger("desktop-notion-login");

const SCHEME = "notion";
const LOGIN_TIMEOUT = "10 minutes";
const HANDOFF_URL = "https://app.notion.com/desktopwithbrowserlogin";
const WINDOWS_COMMAND_KEY = `HKCU\\Software\\Classes\\${SCHEME}\\shell\\open\\command`;

/** The one-time code Notion's page sends to `notion://`, if the link answers this login. */
export function readNotionLoginCode(link: string, state: string): string | null {
  const url = URL.parse(link);
  if (url?.protocol !== `${SCHEME}:` || url.searchParams.get("state") !== state) return null;
  return url.searchParams.get("code") || null;
}

/** The program `reg query <command key> /ve` names. Its "(Default)" label is translated. */
export const readRegistryCommand = (output: string): string | null =>
  /\sREG_(?:EXPAND_)?SZ\s+(\S.*?)\s*$/mu.exec(output)?.[1] ?? null;

export class NotionLinkOwnerError extends Schema.TaggedError<NotionLinkOwnerError>()(
  "NotionLinkOwnerError",
  {
    step: Schema.Literals(["read-owner", "claim", "restore"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not change which app opens notion:// links (${this.step}).`;
  }
}

/** Who opens `notion://` links. `null` is nobody. */
export interface NotionLinkOwner {
  readonly current: Effect.Effect<string | null, NotionLinkOwnerError>;
  readonly claim: Effect.Effect<void, NotionLinkOwnerError>;
  readonly restore: (previous: string | null) => Effect.Effect<void, NotionLinkOwnerError>;
}

export class DesktopNotionLogin extends Context.Service<
  DesktopNotionLogin,
  {
    /** Asks the browser's signed-in Notion for a login. A second call replaces the first. */
    readonly login: Effect.Effect<DesktopNotionLoginResult>;
    readonly cancel: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopNotionLogin") {}

const Borrowed = Schema.fromJsonString(Schema.Struct({ previous: Schema.NullOr(Schema.String) }));
const decodeBorrowed = Schema.decodeUnknownEffect(Borrowed);
const encodeBorrowed = Schema.encodeEffect(Borrowed);

/** @public */
export const makeWith = Effect.fn("DesktopNotionLogin.make")(function* (
  owner: NotionLinkOwner | null,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shell = yield* ElectronShell.ElectronShell;
  const fileSystem = yield* FileSystem.FileSystem;
  // Names the app to give notion:// back to, for a login that a crash or quit cut off.
  const borrowedPath = environment.path.join(environment.stateDir, "notion-link-owner.json");

  let pending: { readonly state: string; readonly code: Deferred.Deferred<string | null> } | null =
    null;
  const receive = (link: string): void => {
    if (!pending) return;
    const code = readNotionLoginCode(link, pending.state);
    if (code !== null) Deferred.doneUnsafe(pending.code, Effect.succeed(code));
  };
  yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) =>
    argv.forEach(receive),
  );

  const giveBack = Effect.gen(function* () {
    if (!owner || !(yield* fileSystem.exists(borrowedPath))) return;
    const { previous } = yield* decodeBorrowed(yield* fileSystem.readFileString(borrowedPath));
    yield* owner.restore(previous);
    yield* fileSystem.remove(borrowedPath);
  }).pipe(
    Effect.catchCause((cause) => logWarning("could not give notion:// links back", { cause })),
  );
  const borrow = Effect.gen(function* () {
    if (!owner) return false;
    // A login cut off earlier may still hold the scheme, and its owner must not be forgotten.
    yield* giveBack;
    if (yield* fileSystem.exists(borrowedPath)) return false;
    const previous = yield* owner.current;
    yield* fileSystem.writeFileString(borrowedPath, yield* encodeBorrowed({ previous }));
    yield* owner.claim;
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("could not receive notion:// links", { cause }).pipe(Effect.as(false)),
    ),
  );
  yield* Effect.addFinalizer(() => giveBack);
  yield* Effect.forkScoped(giveBack);

  const cancel = Effect.suspend(() =>
    pending ? Deferred.succeed(pending.code, null).pipe(Effect.asVoid) : Effect.void,
  );

  const login = Effect.gen(function* (): Effect.fn.Return<DesktopNotionLoginResult> {
    yield* cancel;
    const state = NodeCrypto.randomBytes(32).toString("base64url");
    const codeVerifier = NodeCrypto.randomBytes(32).toString("base64url");
    const codeChallenge = NodeCrypto.createHash("sha256").update(codeVerifier).digest("base64url");
    const attempt = { state, code: yield* Deferred.make<string | null>() };
    pending = attempt;
    return yield* Effect.gen(function* (): Effect.fn.Return<DesktopNotionLoginResult> {
      if (!(yield* borrow)) return { status: "unavailable" };
      const query = new URLSearchParams({
        handoffCodeChallenge: codeChallenge,
        handoffState: state,
      });
      if (!(yield* shell.openExternal(`${HANDOFF_URL}?${query}`))) return { status: "unavailable" };
      const code = yield* Deferred.await(attempt.code).pipe(
        Effect.timeoutOrElse({ duration: LOGIN_TIMEOUT, orElse: () => Effect.succeed(null) }),
      );
      return code === null
        ? { status: "cancelled" }
        : { status: "received", code, state, codeVerifier, codeChallenge };
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          // A newer login already holds the scheme.
          if (pending !== attempt) return Effect.void;
          pending = null;
          return giveBack;
        }),
      ),
    );
  }).pipe(Effect.withSpan("desktop.notionLogin.login"));

  return DesktopNotionLogin.of({ login, cancel });
});

const makeLinkOwner = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = (step: NotionLinkOwnerError["step"], command: string, args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, args, {
            stdin: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        );
        const output = yield* Stream.mkString(Stream.decodeText(handle.stdout));
        return { output, exitCode: yield* handle.exitCode };
      }),
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError((cause) => new NotionLinkOwnerError({ step, cause })),
    );
  const expect = (
    step: NotionLinkOwnerError["step"],
    command: string,
    args: ReadonlyArray<string>,
  ) =>
    run(step, command, args).pipe(
      Effect.flatMap(({ exitCode }) =>
        exitCode === 0 ? Effect.void : Effect.fail(new NotionLinkOwnerError({ step })),
      ),
    );

  if (!environment.isPackaged) return null;
  if (environment.platform === "win32") {
    return {
      current: Effect.gen(function* () {
        const { output, exitCode } = yield* run("read-owner", "reg.exe", [
          "query",
          WINDOWS_COMMAND_KEY,
          "/ve",
        ]);
        const command = exitCode === 0 ? readRegistryCommand(output) : null;
        // reg.exe prints other letters in the console's code page, so they could not be put back.
        if (command !== null && !/^[\x20-\x7e]*$/u.test(command)) {
          return yield* new NotionLinkOwnerError({ step: "read-owner" });
        }
        return command;
      }),
      claim: Effect.suspend(() =>
        Electron.app.setAsDefaultProtocolClient(SCHEME)
          ? Effect.void
          : Effect.fail(new NotionLinkOwnerError({ step: "claim" })),
      ),
      restore: (previous) =>
        previous === null
          ? Effect.sync(() => void Electron.app.removeAsDefaultProtocolClient(SCHEME))
          : expect("restore", "reg.exe", ["add", WINDOWS_COMMAND_KEY, "/ve", "/d", previous, "/f"]),
    } satisfies NotionLinkOwner;
  }
  if (environment.platform === "linux") {
    const mimeType = `x-scheme-handler/${SCHEME}`;
    const entry = environment.linuxDesktopEntryName;
    return {
      current: run("read-owner", "xdg-mime", ["query", "default", mimeType]).pipe(
        Effect.map(({ output }) => output.trim() || null),
      ),
      claim: expect("claim", "xdg-mime", ["default", entry, mimeType]),
      // xdg-mime cannot remove an association. Without a pending login the app ignores the links.
      restore: (previous) =>
        previous === null || previous === entry
          ? Effect.void
          : expect("restore", "xdg-mime", ["default", previous, mimeType]),
    } satisfies NotionLinkOwner;
  }
  return null;
});

export const layer = Layer.effect(
  DesktopNotionLogin,
  Effect.flatMap(makeLinkOwner, (owner) => makeWith(owner)),
);
