import { useEffect } from "react";

interface ImageLoad {
  readonly settled: Promise<void>;
  readonly settle: () => void;
  readers: number;
}

const loads = new Map<string, ImageLoad>();

/** Announces an image an inline view is loading; call the result once it loaded or gave up. */
export function trackImageLoad(key: string): () => void {
  let load = loads.get(key);
  if (load === undefined) {
    const { promise, resolve } = Promise.withResolvers<void>();
    load = { settled: promise, settle: resolve, readers: 0 };
    loads.set(key, load);
  }
  const tracked = load;
  tracked.readers += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    tracked.readers -= 1;
    if (tracked.readers > 0) return;
    if (loads.get(key) === tracked) loads.delete(key);
    tracked.settle();
  };
}

/**
 * Resolves once no inline view is loading the image. expo-image does not share a download between
 * views of different sizes, and two at once can leave neither in its cache.
 */
export function waitForImageLoad(key: string): Promise<void> {
  return loads.get(key)?.settled ?? Promise.resolve();
}

export function useTrackedImageLoad(key: string | undefined, isLoading: boolean): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this view's download with the module-level list the viewer waits on, and releases it on unmount
  useEffect(
    () => (key !== undefined && isLoading ? trackImageLoad(key) : undefined),
    [key, isLoading],
  );
}
