import { expect, it, vi } from "vite-plus/test";

import type { RegionSnapShotChild } from "./RegionSnapShot.ts";

import { makeRegionSnapShotPool, startRegionSnapShotProcess } from "./RegionSnapShot.ts";

function fakeChild() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const exitListeners: Array<() => void> = [];
  const send = vi.fn();
  const kill = vi.fn();
  const child: RegionSnapShotChild = {
    send,
    onMessage: (listener) => messageListeners.push(listener),
    onExit: (listener) => exitListeners.push(listener),
    kill,
  };
  return {
    child,
    send,
    kill,
    emit: (message: unknown) => {
      for (const listener of messageListeners) listener(message);
    },
    exit: () => {
      for (const listener of exitListeners) listener();
    },
  };
}

const request = {
  region: { x: 0, y: 0, width: 2, height: 1 },
  maxSize: { width: 2, height: 1 },
};

it("rejects when the child exits before replying", async () => {
  const fake = fakeChild();
  const child = startRegionSnapShotProcess("worker.cjs", () => fake.child);
  const capture = child.capture(request);
  fake.emit("ready");
  fake.exit();

  await expect(capture).rejects.toThrow(/helper exited/);
});

it("does not rewarm a pool cooled while the capture was in flight", async () => {
  const fake = fakeChild();
  const start = vi.fn(() => startRegionSnapShotProcess("worker.cjs", () => fake.child));
  const pool = makeRegionSnapShotPool("worker.cjs", start);
  pool.warm();
  const capture = pool.capture(request);
  pool.cool();
  fake.emit("ready");
  await Promise.resolve();
  fake.emit({ type: "result", width: 2, height: 1, png: "AA==" });

  await expect(capture).resolves.toMatchObject({ width: 2, height: 1 });
  expect(start).toHaveBeenCalledTimes(1);
  pool.warm();
  expect(start).toHaveBeenCalledTimes(2);
  pool.close();
});
