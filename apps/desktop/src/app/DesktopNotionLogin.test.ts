// oxlint-disable effecttsgo/node-builtin-import -- Checks the challenge the way Notion does, from the verifier.
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopNotionLogin from "./DesktopNotionLogin.ts";

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fileSystem.makeTempDirectoryScoped();
  const opened: Array<URL> = [];
  const listeners: Array<(event: unknown, argv: readonly string[]) => void> = [];
  const owner = { name: "Notion.exe" as string | null };
  const make = DesktopNotionLogin.makeWith({
    current: Effect.sync(() => owner.name),
    claim: Effect.sync(() => void (owner.name = "T3 Code")),
    restore: (previous) => Effect.sync(() => void (owner.name = previous)),
  }).pipe(
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
      stateDir,
      path,
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    Effect.provideService(ElectronApp.ElectronApp, {
      on: (_name: string, listener: (typeof listeners)[number]) =>
        Effect.sync(() => void listeners.push(listener)),
    } as unknown as ElectronApp.ElectronApp["Service"]),
    Effect.provideService(ElectronShell.ElectronShell, {
      openExternal: (url: string) => Effect.sync(() => opened.push(new URL(url)) > 0),
    } as unknown as ElectronShell.ElectronShell["Service"]),
  );
  const answer = (code: string, state: string | null) =>
    listeners.forEach((listener) =>
      listener({}, ["t3code", `notion://www.notion.so/callback?code=${code}&state=${state}`]),
    );
  const browserOpened = (count: number) =>
    Effect.promise(() => vi.waitFor(() => assert.lengthOf(opened, count)));
  return { stateDir, path, fileSystem, opened, owner, make, answer, browserOpened };
});

describe("DesktopNotionLogin", () => {
  it.effect("takes the code that answers this login and gives notion:// back", () =>
    Effect.gen(function* () {
      const { opened, owner, make, answer, browserOpened } = yield* setup;
      const { login } = yield* make;
      const fiber = yield* Effect.forkChild(login);
      yield* browserOpened(1);
      assert.strictEqual(owner.name, "T3 Code");
      const query = opened[0]!.searchParams;
      answer("someone-elses", "other-state");
      answer("mine", query.get("handoffState"));
      const result = yield* Fiber.join(fiber);
      assert.strictEqual(result.status, "received");
      if (result.status !== "received") return;
      assert.strictEqual(result.code, "mine");
      assert.strictEqual(
        NodeCrypto.createHash("sha256").update(result.codeVerifier).digest("base64url"),
        query.get("handoffCodeChallenge"),
      );
      assert.strictEqual(owner.name, "Notion.exe");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a cancelled login gives notion:// back", () =>
    Effect.gen(function* () {
      const { owner, make, browserOpened } = yield* setup;
      const { login, cancel } = yield* make;
      const fiber = yield* Effect.forkChild(login);
      yield* browserOpened(1);
      yield* cancel;
      assert.deepStrictEqual(yield* Fiber.join(fiber), { status: "cancelled" });
      assert.strictEqual(owner.name, "Notion.exe");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a second login replaces the first and still knows the real owner", () =>
    Effect.gen(function* () {
      const { opened, owner, make, answer, browserOpened } = yield* setup;
      const { login } = yield* make;
      const first = yield* Effect.forkChild(login);
      yield* browserOpened(1);
      const second = yield* Effect.forkChild(login);
      yield* browserOpened(2);
      assert.deepStrictEqual(yield* Fiber.join(first), { status: "cancelled" });
      assert.strictEqual(owner.name, "T3 Code");
      answer("mine", opened[1]!.searchParams.get("handoffState"));
      assert.strictEqual((yield* Fiber.join(second)).status, "received");
      assert.strictEqual(owner.name, "Notion.exe");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives notion:// back after a crash during a login", () =>
    Effect.gen(function* () {
      const { stateDir, path, fileSystem, owner, make } = yield* setup;
      owner.name = "T3 Code";
      yield* fileSystem.writeFileString(
        path.join(stateDir, "notion-link-owner.json"),
        JSON.stringify({ previous: "Notion.exe" }),
      );
      yield* make;
      yield* Effect.promise(() => vi.waitFor(() => assert.strictEqual(owner.name, "Notion.exe")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("reads the command from reg.exe, whatever Windows calls the default value", () => {
    const line = (label: string) =>
      `\r\nHKEY_CURRENT_USER\\Software\\Classes\\notion\\shell\\open\\command\r\n    ${label}    REG_SZ    "C:\\Users\\a\\Notion.exe" "%1"\r\n\r\n`;
    for (const label of ["(Default)", "(Standard)"]) {
      assert.strictEqual(
        DesktopNotionLogin.readRegistryCommand(line(label)),
        '"C:\\Users\\a\\Notion.exe" "%1"',
      );
    }
    assert.isNull(DesktopNotionLogin.readRegistryCommand(""));
  });
});
