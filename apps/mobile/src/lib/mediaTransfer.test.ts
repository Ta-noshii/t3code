import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  MEDIA_TRANSFER_DONE_MS,
  cancelMediaTransfer,
  closeMediaTransfer,
  formatTransferSize,
  getMediaTransfer,
  retryMediaTransfer,
  runMediaTransfer,
  type MediaTransferContext,
  type MediaTransferTask,
} from "./mediaTransfer";

function task(overrides: Partial<MediaTransferTask> = {}): MediaTransferTask {
  return {
    kind: "save-video",
    name: "clip.mp4",
    run: async () => ({ location: "Movies/T3 Code" }),
    describeError: (error) => (error instanceof Error ? error.message : "failed"),
    retry: vi.fn(),
    ...overrides,
  };
}

function controlledTask(overrides: Partial<MediaTransferTask> = {}) {
  const context = Promise.withResolvers<MediaTransferContext>();
  const result = Promise.withResolvers<{ location: string | null } | null>();
  const running = runMediaTransfer(
    task({
      run: (ctx) => {
        context.resolve(ctx);
        return result.promise;
      },
      ...overrides,
    }),
  );
  return { context: context.promise, result, running };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  const transfer = getMediaTransfer();
  if (transfer) cancelMediaTransfer(transfer.id);
  vi.useRealTimers();
});

it("shows progress, then the saved location, then closes by itself", async () => {
  const { context, result, running } = controlledTask();
  const ctx = await context;
  ctx.onProgress(12_400_000, 80_100_000);
  expect(getMediaTransfer()?.view).toEqual({
    phase: "running",
    received: 12_400_000,
    total: 80_100_000,
  });

  result.resolve({ location: "Movies/T3 Code" });
  await expect(running).resolves.toBe("done");
  expect(getMediaTransfer()?.view).toEqual({ phase: "done", location: "Movies/T3 Code" });

  vi.advanceTimersByTime(MEDIA_TRANSFER_DONE_MS);
  expect(getMediaTransfer()).toBeNull();
});

it("aborts the task when the user cancels", async () => {
  const { context, result, running } = controlledTask();
  const ctx = await context;
  cancelMediaTransfer(getMediaTransfer()!.id);
  expect(ctx.signal.aborted).toBe(true);
  expect(getMediaTransfer()).toBeNull();

  result.resolve(null);
  await expect(running).resolves.toBe("cancelled");
  expect(getMediaTransfer()).toBeNull();
});

it("keeps a hidden transfer running and finishes it quietly", async () => {
  const { context, result, running } = controlledTask();
  const ctx = await context;
  closeMediaTransfer(getMediaTransfer()!.id);
  expect(getMediaTransfer()).toMatchObject({ hidden: true, view: { phase: "running" } });
  expect(ctx.signal.aborted).toBe(false);

  result.resolve({ location: "Movies/T3 Code" });
  await expect(running).resolves.toBe("done");
  expect(getMediaTransfer()).toBeNull();
});

it("brings back a running transfer instead of starting a second one", async () => {
  const { context, result, running } = controlledTask();
  await context;
  closeMediaTransfer(getMediaTransfer()!.id);
  const second = vi.fn();

  await expect(runMediaTransfer(task({ run: second }))).resolves.toBe("busy");
  expect(second).not.toHaveBeenCalled();
  expect(getMediaTransfer()?.hidden).toBe(false);

  result.resolve(null);
  await running;
});

it("shows a failure with Retry, which starts the task again", async () => {
  const retry = vi.fn();
  await expect(
    runMediaTransfer(
      task({
        retry,
        run: async () => {
          throw new Error("The server answered 502.");
        },
      }),
    ),
  ).resolves.toBe("failed");
  expect(getMediaTransfer()?.view).toEqual({
    phase: "failed",
    message: "The server answered 502.",
  });

  retryMediaTransfer(getMediaTransfer()!.id);
  expect(retry).toHaveBeenCalledOnce();
  expect(getMediaTransfer()).toBeNull();
});

it("formats sizes in decimal units", () => {
  expect(formatTransferSize(512, "en-US")).toBe("512 B");
  expect(formatTransferSize(12_400_000, "en-US")).toBe("12.4 MB");
  expect(formatTransferSize(80_100_000, "en-US")).toBe("80.1 MB");
  expect(formatTransferSize(250_000_000, "en-US")).toBe("250 MB");
});
