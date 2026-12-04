import "~/index.css";
import type { AgentDesktopVideoStatus } from "@t3tools/client-runtime/agent-desktop/video-player";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { type AgentDesktop, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";

const mock = vi.hoisted(() => ({
  desktops: [] as AgentDesktop[],
  query: {} as Record<string, string>,
  httpBase: "http://host/api/agent-desktops",
  accessError: null as string | null,
  refreshes: 0,
  stops: 0,
  // The real hook hands back the same access object until a lookup replaces it.
  access: new WeakMap<object, DeviceHubAccess>(),
  players: [] as Array<{ url: string; onStatus: (status: AgentDesktopVideoStatus) => void }>,
}));

vi.mock(import("@t3tools/client-runtime/agent-desktop/video-player"), () => ({
  playAgentDesktopVideo: (input) => {
    mock.players.push({ url: input.url, onStatus: input.onStatus });
    input.onStatus({ type: "connecting" });
    return {
      stop: () => {
        mock.stops += 1;
      },
    };
  },
}));
vi.mock(import("~/state/agentDesktops"), async (original) => ({
  ...(await original()),
  useAgentDesktopState: () => ({
    data: { supported: true, desktops: mock.desktops },
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  }),
  useAgentDesktopAccess: () => {
    let access = mock.access.get(mock.query);
    if (access?.httpBase !== mock.httpBase) {
      access = {
        httpBase: mock.httpBase,
        wsBase: "",
        query: mock.query,
        credentials: Object.keys(mock.query).length === 0,
      };
      mock.access.set(mock.query, access);
    }
    return {
      access,
      error: mock.accessError,
      refresh: () => {
        mock.refreshes += 1;
      },
    };
  },
}));

import { AgentDesktopViewerDialog } from "./AgentDesktopViewerDialog";

const environmentId = EnvironmentId.make("env-1");
const desktop: AgentDesktop = {
  name: "task-7",
  threadId: ThreadId.make("thread-1"),
  threadIds: [ThreadId.make("thread-1")],
  threadTitle: "Fix the login form",
  projectTitle: "website",
  apps: [{ className: "chromium", title: "Login - Chromium" }],
  createdAt: 0,
};

function setup(desktops: AgentDesktop[] = [desktop]) {
  mock.desktops = desktops;
  mock.players = [];
  mock.query = {};
  mock.httpBase = "http://host/api/agent-desktops";
  mock.accessError = null;
  mock.refreshes = 0;
  mock.stops = 0;
  localStorage.removeItem("t3code:agent-desktop-video-quality");
}

const lastPlayer = () => mock.players.at(-1)!;
const report = (status: AgentDesktopVideoStatus) => act(() => lastPlayer().onStatus(status));

async function exhaustAutomaticRetries() {
  using _timers = fakeTimers();
  for (const delay of [1_000, 2_000, 4_000, 8_000, 8_000, 8_000]) {
    await report({ type: "failed", reason: "http", status: 502 });
    await act(() => vi.advanceTimersByTime(delay));
  }
  await report({ type: "failed", reason: "http", status: 502 });
}

describe("AgentDesktopViewerDialog", () => {
  it("plays the desktop and restarts the stream at the quality picked from the menu", async () => {
    setup();
    await using _screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await expect
      .element(page.getByRole("dialog", { name: "task-7 · Fix the login form" }))
      .toBeVisible();
    await expect.element(page.getByText("Connecting to desktop…")).toBeVisible();
    expect(lastPlayer().url).toBe("http://host/api/agent-desktops/task-7/video.avcc?quality=high");

    await report({ type: "streaming", width: 1280, height: 720 });
    await expect.element(page.getByText("Connecting to desktop…")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Video quality: High" }).click();
    await page.getByRole("menuitemradio", { name: /Data saver/ }).click();
    await vi.waitFor(() => expect(lastPlayer().url).toMatch(/quality=low$/));
    expect(localStorage.getItem("t3code:agent-desktop-video-quality")).toBe('"low"');
  });

  it("keeps a playing stream when a thumbnail renews the media ticket", async () => {
    setup();
    mock.query = { wsTicket: "first" };
    await using screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await report({ type: "streaming", width: 1280, height: 720 });
    mock.query = { wsTicket: "second" };
    await screen.rerender(<AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />);
    expect(mock.players.map((player) => player.url)).toEqual([
      "http://host/api/agent-desktops/task-7/video.avcc?quality=high&wsTicket=first",
    ]);
    using _timers = fakeTimers();
    await report({ type: "failed", reason: "network" });
    await act(() => vi.advanceTimersByTime(1_000));
    expect(lastPlayer().url).toMatch(/wsTicket=second$/);
  });

  it("waits for a renewed ticket after the server rejects the old one", async () => {
    setup();
    mock.query = { wsTicket: "expired" };
    await using screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    using _timers = fakeTimers();
    await report({ type: "failed", reason: "http", status: 401 });
    expect(mock.refreshes).toBe(1);
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mock.players).toHaveLength(1);
    await expect.element(page.getByText("Reconnecting…")).toBeVisible();

    mock.query = { wsTicket: "renewed" };
    await screen.rerender(<AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />);
    expect(mock.players.map((player) => player.url)).toEqual([
      "http://host/api/agent-desktops/task-7/video.avcc?quality=high&wsTicket=expired",
      "http://host/api/agent-desktops/task-7/video.avcc?quality=high&wsTicket=renewed",
    ]);
  });

  it("uses a ticket already renewed before the old request was rejected", async () => {
    setup();
    mock.query = { wsTicket: "expired" };
    await using screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    mock.query = { wsTicket: "renewed" };
    await screen.rerender(<AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />);
    using _timers = fakeTimers();
    await report({ type: "failed", reason: "http", status: 401 });
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mock.refreshes).toBe(0);
    expect(lastPlayer().url).toMatch(/wsTicket=renewed$/);
  });

  it("keeps a streaming player when ticket renewal fails", async () => {
    setup();
    mock.query = { wsTicket: "first" };
    await using screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await report({ type: "streaming", width: 1280, height: 720 });
    mock.accessError = "The server could not be reached.";
    await screen.rerender(<AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />);
    expect(mock.players).toHaveLength(1);
    expect(mock.stops).toBe(0);
    expect(document.querySelector("[data-agent-desktop-stage] canvas")).not.toBeNull();
    await expect.element(page.getByText(mock.accessError)).not.toBeInTheDocument();

    await report({ type: "failed", reason: "network" });
    await expect.element(page.getByText(mock.accessError)).toBeVisible();
    expect(mock.players).toHaveLength(1);
  });

  it("moves the stream when the connection switches to another route", async () => {
    setup();
    await using screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await report({ type: "streaming", width: 1280, height: 720 });
    mock.httpBase = "http://direct/api/agent-desktops";
    await screen.rerender(<AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />);
    expect(lastPlayer().url).toBe(
      "http://direct/api/agent-desktops/task-7/video.avcc?quality=high",
    );
  });

  it("asks before reconnecting once the automatic retries run out", async () => {
    setup();
    await using _screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await exhaustAutomaticRetries();
    await expect
      .element(page.getByText("The desktop's video could not load (HTTP 502)."))
      .toBeVisible();
    const players = mock.players.length;
    await page.getByRole("button", { name: "Reconnect" }).click();
    await vi.waitFor(() => expect(mock.players.length).toBe(players + 1));
  });

  it("tries a new route after the old route runs out of retries", async () => {
    setup();
    await using screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await exhaustAutomaticRetries();
    mock.httpBase = "http://direct/api/agent-desktops";
    await screen.rerender(<AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />);
    expect(lastPlayer().url).toMatch(/^http:\/\/direct\//);
    const players = mock.players.length;
    using _timers = fakeTimers();
    await report({ type: "failed", reason: "network" });
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mock.players).toHaveLength(players + 1);
  });

  it("keeps the retry limit when the tab is hidden and shown", async () => {
    setup();
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await using _screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await exhaustAutomaticRetries();
    const players = mock.players.length;

    await act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(() => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(mock.players).toHaveLength(players);
    await expect.element(page.getByRole("button", { name: "Reconnect" })).toBeVisible();
  });

  it("falls back to stills when the browser cannot decode the video", async () => {
    setup();
    await using _screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await report({ type: "failed", reason: "unsupported" });
    await expect.element(page.getByText(/cannot decode the desktop's H.264 video/)).toBeVisible();
    await vi.waitFor(() =>
      expect(document.querySelector("[data-agent-desktop-stage] img")?.getAttribute("src")).toMatch(
        /task-7\/still\.jpg\?frame=0$/,
      ),
    );
  });

  it("says so when the desktop closes", async () => {
    setup([]);
    await using _screen = await render(
      <AgentDesktopViewerDialog request={{ environmentId, name: "task-7" }} />,
    );
    await expect.element(page.getByText("This desktop was closed.")).toBeVisible();
    expect(mock.players).toHaveLength(0);
  });
});
