import "~/index.css";
import { type AgentDesktop, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";

const mock = vi.hoisted(() => ({
  names: [] as string[],
  accessError: null as string | null,
  refreshes: 0,
}));

// On screen at once, so the thumbnail's timers start without waiting for the browser's observer.
vi.mock(import("~/lib/observeIntersection"), () => ({
  observeIntersection: (_element, callback) => {
    callback({ isIntersecting: true } as IntersectionObserverEntry);
    return () => {};
  },
}));
vi.mock(import("~/state/agentDesktops"), async (original) => ({
  ...(await original()),
  useThreadAgentDesktopNames: (_environmentId, _threadId, enabled) => (enabled ? mock.names : []),
  useAgentDesktopAccess: () => ({
    access:
      mock.accessError === null
        ? {
            httpBase: "http://host/api/agent-desktops",
            wsBase: "",
            query: { wsTicket: "ticket" },
            credentials: false,
          }
        : null,
    error: mock.accessError,
    refresh: () => {
      mock.refreshes += 1;
    },
  }),
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { HiddenThreadContext } from "~/components/chat/backgroundThread";
import { agentDesktopViewerAtom, closeAgentDesktopViewer } from "~/state/agentDesktops";
import { AgentDesktopList, AgentDesktopsSettings } from "./AgentDesktopsSettings";
import { AgentDesktopThreadButton } from "./AgentDesktopThreadButton";
import { AgentDesktopThumbnail } from "./AgentDesktopThumbnail";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const desktop = (name: string): AgentDesktop => ({
  name,
  threadId,
  threadIds: [threadId],
  threadTitle: "Fix the login form",
  projectTitle: "website",
  apps: [{ className: "chromium", title: "Login - Chromium" }],
  createdAt: 0,
});

function setup(names: string[] = []) {
  mock.names = names;
  mock.accessError = null;
  mock.refreshes = 0;
  closeAgentDesktopViewer();
  return { [Symbol.dispose]: closeAgentDesktopViewer };
}

describe("Agent desktops settings", () => {
  it("explains the host requirements at the settings search target", async () => {
    using _state = setup();
    await using screen = await render(<AgentDesktopsSettings />);
    const section = screen.container.querySelector("#agent-desktops");
    expect(section?.textContent).toContain("on a Linux machine that has the agent-desktop tool");
  });

  it("shows each desktop's live still and opens the viewer for the one clicked", async () => {
    using _state = setup();
    await using screen = await render(
      <AgentDesktopList
        groups={[
          { environmentId, label: "Workstation", desktops: [desktop("task-7"), desktop("task-8")] },
          { environmentId: EnvironmentId.make("env-2"), label: "Laptop", desktops: [] },
        ]}
      />,
    );
    await expect.element(screen.getByText("No agent desktops are open.")).toBeVisible();
    const card = screen.getByRole("button", { name: "Watch task-8" });
    await expect.element(card).toBeVisible();
    await vi.waitFor(() =>
      expect(card.element().querySelector("img")?.getAttribute("src")).toBe(
        "http://host/api/agent-desktops/task-8/still.jpg?wsTicket=ticket&frame=0",
      ),
    );
    await card.click();
    expect(appAtomRegistry.get(agentDesktopViewerAtom)).toEqual({ environmentId, name: "task-8" });
  });
});

describe("AgentDesktopThumbnail", () => {
  it("keeps asking for a media ticket while the lookup keeps failing", async () => {
    using _state = setup();
    mock.accessError = "The server could not be reached.";
    using _timers = fakeTimers();
    await using _screen = await render(
      <AgentDesktopThumbnail environmentId={environmentId} name="task-7" className="size-20" />,
    );
    // The lookup fails the same way each time, which must not stop the next attempt.
    await act(() => vi.advanceTimersByTime(30_000));
    expect(mock.refreshes).toBe(3);
  });
});

describe("AgentDesktopThreadButton", () => {
  it("releases the desktop list and thumbnail when the thread is hidden", async () => {
    using _state = setup(["task-7"]);
    await using screen = await render(
      <AgentDesktopThreadButton environmentId={environmentId} threadId={threadId} />,
    );
    await expect.element(screen.getByRole("button", { name: "Watch agent desktop" })).toBeVisible();
    await screen.rerender(
      <HiddenThreadContext value={true}>
        <AgentDesktopThreadButton environmentId={environmentId} threadId={threadId} />
      </HiddenThreadContext>,
    );
    expect(screen.container.childElementCount).toBe(0);
  });

  it("renders nothing while the thread has no desktop open", async () => {
    using _state = setup();
    await using screen = await render(
      <AgentDesktopThreadButton environmentId={environmentId} threadId={threadId} />,
    );
    expect(screen.container.childElementCount).toBe(0);
  });

  it("opens the only desktop directly", async () => {
    using _state = setup(["task-7"]);
    await using screen = await render(
      <AgentDesktopThreadButton environmentId={environmentId} threadId={threadId} />,
    );
    await screen.getByRole("button", { name: "Watch agent desktop" }).click();
    expect(appAtomRegistry.get(agentDesktopViewerAtom)).toEqual({ environmentId, name: "task-7" });
  });

  it("lets the user pick when several are open", async () => {
    using _state = setup(["task-7", "task-8"]);
    await using screen = await render(
      <AgentDesktopThreadButton environmentId={environmentId} threadId={threadId} />,
    );
    await screen.getByRole("button", { name: "Watch 2 agent desktops" }).click();
    await page.getByRole("menuitem", { name: "task-8" }).click();
    expect(appAtomRegistry.get(agentDesktopViewerAtom)).toEqual({ environmentId, name: "task-8" });
  });
});
