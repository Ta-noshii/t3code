import { act } from "../../../test/render";
import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

function antigravityRow(label: string): UpdateEverythingRow {
  return { environmentId: null, label, app: null, skipped: null, providers: ["Antigravity"] };
}

describe("SidebarUpdatePill update everything", () => {
  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("holds Update until this app's own check settles", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    let finishCheck = () => {};
    const checkForUpdate = vi.fn(
      () =>
        new Promise<{ checked: boolean; state: DesktopUpdateState }>((resolve) => {
          finishCheck = () => resolve({ checked: true, state: upToDate });
        }),
    );
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true, rows: [antigravityRow("misc-01-prod")] });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const update = page.getByRole("button", { name: "Update", exact: true });
    await expect.element(page.getByText("Checking this app for updates…")).toBeVisible();
    await expect.element(update).toBeDisabled();

    await act(async () => finishCheck());
    await expect.element(update).toBeEnabled();
    await expect.element(page.getByText("Checking this app for updates…")).not.toBeInTheDocument();
  });

  it("says when this app could not check for its own update", async () => {
    const failed: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "error",
      availableVersion: null,
      errorContext: "check",
      message: "net::ERR_INTERNET_DISCONNECTED",
      canRetry: true,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: failed }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(failed, { hasUpdates: true, rows: [antigravityRow("graduation")] });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect
      .element(
        page.getByText("Could not check this app for updates: net::ERR_INTERNET_DISCONNECTED"),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeEnabled();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("says why this app is missing when the desktop rejects its check", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    let rejectCheck = (_error: Error) => {};
    const checkForUpdate = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectCheck = reject;
        }),
    );
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true, rows: [antigravityRow("misc-01-prod")] });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));
    await expect.element(page.getByText("Checking this app for updates…")).toBeVisible();

    await act(async () => rejectCheck(new Error("IPC handler crashed")));
    await expect
      .element(page.getByText("Could not check this app for updates: IPC handler crashed"))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeEnabled();
  });

  it("keeps an earlier dialog's rejected check out of a reopened one", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checks: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const checkForUpdate = vi.fn(
      () =>
        new Promise<{ checked: boolean; state: DesktopUpdateState }>((resolve, reject) => {
          checks.push({ resolve: () => resolve({ checked: true, state: upToDate }), reject });
        }),
    );
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true, rows: [antigravityRow("misc-01-prod")] });
    await using screen = await render(<SidebarUpdatePill />);
    const open = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(open);
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    await userEvent.click(open);
    expect(checkForUpdate).toHaveBeenCalledTimes(2);

    await act(async () => checks[0]!.reject(new Error("first check failed")));
    await expect.element(page.getByText("Checking this app for updates…")).toBeVisible();
    await act(async () => checks[1]!.resolve());
    const update = page.getByRole("button", { name: "Update", exact: true });
    await expect.element(update).toBeEnabled();
    await expect.element(page.getByText(/first check failed/)).not.toBeInTheDocument();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});
