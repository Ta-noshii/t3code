import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { captureHtmlScreenshot, crashReason } from "./headlessChrome.ts";

describe("crashReason", () => {
  it("names the check that aborted Chrome", () => {
    expect(
      crashReason(
        "[4242:4250:1216/042911.104:FATAL:components/dbus/thread_linux/dbus_thread_linux.cc:72] D-Bus connection was disconnected. Aborting.",
      ),
    ).toBe(
      "components/dbus/thread_linux/dbus_thread_linux.cc:72: D-Bus connection was disconnected. Aborting.",
    );
    expect(
      crashReason(
        'dbus[246759]: arguments to dbus_pending_call_set_notify() were incorrect, assertion "pending != NULL" failed in file ../dbus/dbus-pending-call.c line 658.',
      ),
    ).toBe(
      'dbus: arguments to dbus_pending_call_set_notify() were incorrect, assertion "pending != NULL" failed in file ../dbus/dbus-pending-call.c line 658.',
    );
  });

  it("ignores ordinary errors and stack frames", () => {
    expect(crashReason("[1:1:1216/04:ERROR:dbus/bus.cc:405] Failed to connect")).toBeUndefined();
    expect(crashReason("#5 0x7f407aa61064 (/usr/lib/libdbus-1.so.3+0xe063)")).toBeUndefined();
  });

  it("removes paths, URLs and control characters, and stays short", () => {
    const reason = crashReason(
      `[1:1:1216/04:FATAL:a/b.cc:1] \u001b[31mopen /home/me/.t3/x failed for http://host/?token=abc ${"z".repeat(400)}`,
    )!;
    expect(reason).toMatch(/^a\/b\.cc:1: /);
    expect(reason).not.toMatch(/home|token|\u001b/);
    expect(reason.length).toBe(240);
  });
});

describe("captureHtmlScreenshot", () => {
  it.live("reports the crash even when a long stack trace follows it", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fake-chrome-" });
      const executable = path.join(directory, "chrome");
      yield* fileSystem.writeFileString(
        executable,
        [
          "#!/bin/sh",
          'echo "[1:1:1216/04:FATAL:a/b.cc:72] bus=$DBUS_SYSTEM_BUS_ADDRESS path=${PATH:+kept}" >&2',
          "i=0; while [ $i -lt 100 ]; do echo '#1 0x7f407aa61064 (/usr/lib/libdbus-1.so.3)' >&2; i=$((i+1)); done",
          "kill -TRAP $$",
        ].join("\n"),
      );
      yield* fileSystem.chmod(executable, 0o755);
      const error = yield* captureHtmlScreenshot({
        executable,
        noSandbox: false,
        html: "<p>hi</p>",
        width: 400,
        urlFragment: "",
        appearance: "dark",
      }).pipe(Effect.flip);
      expect(error.message).toBe(
        "Headless Chrome could not render the page: the browser exited unexpectedly (signal SIGTRAP). Chrome reported: a/b.cc:72: bus=disabled: path=kept",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
