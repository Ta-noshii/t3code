export type MediaTransferKind = "save-image" | "save-video" | "share";

export type MediaTransferView =
  | { readonly phase: "running"; readonly received: number; readonly total: number | null }
  | { readonly phase: "done"; readonly location: string | null }
  | { readonly phase: "failed"; readonly message: string };

export interface MediaTransferSnapshot {
  readonly id: number;
  readonly kind: MediaTransferKind;
  readonly name: string;
  /** Hidden transfers keep running; only the dialog is gone. */
  readonly hidden: boolean;
  readonly view: MediaTransferView;
}

export interface MediaTransferContext {
  readonly signal: AbortSignal;
  readonly onProgress: (received: number, total: number | null) => void;
  /** Closes the dialog while the task carries on, e.g. before a share sheet opens. */
  readonly close: () => void;
}

export interface MediaTransferTask {
  readonly kind: MediaTransferKind;
  readonly name: string;
  /** Resolves with where the file went, or null when the transfer was cancelled. */
  readonly run: (
    context: MediaTransferContext,
  ) => Promise<{ readonly location: string | null } | null>;
  readonly describeError: (error: unknown) => string;
  readonly retry: () => void;
}

export const MEDIA_TRANSFER_DONE_MS = 2500;

interface ActiveTransfer {
  readonly snapshot: MediaTransferSnapshot;
  readonly controller: AbortController;
  readonly retry: () => void;
}

// One transfer at a time, app-wide, so the dialog outlives the screen that started it.
let active: ActiveTransfer | null = null;
let nextId = 0;
const listeners = new Set<() => void>();

function publish(next: ActiveTransfer | null) {
  active = next;
  for (const listener of listeners) listener();
}

function update(id: number, change: Partial<Pick<MediaTransferSnapshot, "hidden" | "view">>) {
  if (active?.snapshot.id !== id) return;
  publish({ ...active, snapshot: { ...active.snapshot, ...change } });
}

export function subscribeMediaTransfer(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMediaTransfer(): MediaTransferSnapshot | null {
  return active?.snapshot ?? null;
}

/** Closes a finished or failed dialog. A running transfer is hidden instead. */
export function closeMediaTransfer(id: number): void {
  if (active?.snapshot.id !== id) return;
  if (active.snapshot.view.phase === "running") update(id, { hidden: true });
  else publish(null);
}

export function cancelMediaTransfer(id: number): void {
  if (active?.snapshot.id !== id) return;
  active.controller.abort();
  publish(null);
}

export function retryMediaTransfer(id: number): void {
  if (active?.snapshot.id !== id || active.snapshot.view.phase !== "failed") return;
  const { retry } = active;
  publish(null);
  retry();
}

export async function runMediaTransfer(
  task: MediaTransferTask,
): Promise<"done" | "cancelled" | "failed" | "busy"> {
  if (active?.snapshot.view.phase === "running") {
    // A second tap brings back the running transfer instead of starting another.
    update(active.snapshot.id, { hidden: false });
    return "busy";
  }
  const id = ++nextId;
  const controller = new AbortController();
  publish({
    snapshot: {
      id,
      kind: task.kind,
      name: task.name,
      hidden: false,
      view: { phase: "running", received: 0, total: null },
    },
    controller,
    retry: task.retry,
  });
  const context: MediaTransferContext = {
    signal: controller.signal,
    onProgress: (received, total) => {
      if (active?.snapshot.id === id && active.snapshot.view.phase === "running") {
        update(id, { view: { phase: "running", received, total } });
      }
    },
    close: () => {
      if (active?.snapshot.id === id) publish(null);
    },
  };
  try {
    const result = await task.run(context);
    if (result === null || controller.signal.aborted) {
      if (active?.snapshot.id === id) publish(null);
      return "cancelled";
    }
    if (active?.snapshot.id === id) {
      if (active.snapshot.hidden) publish(null);
      else {
        update(id, { view: { phase: "done", location: result.location } });
        setTimeout(() => {
          if (active?.snapshot.id === id && active.snapshot.view.phase === "done") publish(null);
        }, MEDIA_TRANSFER_DONE_MS);
      }
    }
    return "done";
  } catch (error) {
    if (controller.signal.aborted) {
      if (active?.snapshot.id === id) publish(null);
      return "cancelled";
    }
    // Failures come back even after the user hid the dialog, so Retry stays one tap away.
    publish({
      snapshot: {
        id,
        kind: task.kind,
        name: task.name,
        hidden: false,
        view: { phase: "failed", message: task.describeError(error) },
      },
      controller,
      retry: task.retry,
    });
    return "failed";
  }
}

/** 12.4 MB style sizes, in the same decimal units Android's own file sizes use. */
export function formatTransferSize(bytes: number, locale?: string): string {
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toLocaleString(locale, { maximumFractionDigits: digits, minimumFractionDigits: digits })} ${units[unit]}`;
}
