import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

/** Translated copy for the Android notification that tracks a transfer. */
export interface MediaTransferLabels {
  readonly running: string;
  readonly done: string;
  readonly doneDetail: string;
  readonly failed: string;
  readonly cancel: string;
}

interface MediaTransferNativeModule {
  startMediaTransfer(
    id: string,
    source: string,
    destination: string,
    name: string,
    mimeType: string,
    labels: MediaTransferLabels,
  ): Promise<{ readonly status: "done" | "cancelled"; readonly uri: string | null }>;
  cancelMediaTransfer(id: string): void;
  dismissMediaTransfer(id: string): void;
  addListener(
    event: "onMediaTransferProgress",
    listener: (event: { id: string; received: number; total: number }) => void,
  ): { remove(): void };
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<MediaTransferNativeModule>("T3NativeControls")
    : null;

/** Android runs saves and downloads in a foreground service, so they outlive the app's UI. */
export function backgroundTransfersAvailable(): boolean {
  return native !== null;
}

let nextTransferId = 0;

export type MediaTransferDestination =
  | "gallery-image"
  | "gallery-video"
  | { readonly fileUri: string };

/**
 * Streams `source` (a URL or a local file/content URI) into the gallery or a local file.
 * Resolves with the saved URI, or null when the transfer was cancelled here or from
 * the notification. Aborting `signal` cancels it and the service deletes the partial file.
 */
export async function runNativeMediaTransfer(input: {
  readonly source: string;
  readonly destination: MediaTransferDestination;
  readonly name: string;
  readonly mimeType: string;
  readonly labels: MediaTransferLabels;
  readonly signal: AbortSignal;
  readonly onProgress: (received: number, total: number | null) => void;
  readonly onStarted?: (id: string) => void;
}): Promise<string | null> {
  if (native === null) throw new Error("Background transfers are unavailable.");
  if (input.signal.aborted) return null;
  // Ids only need to be unique while this JS runtime lives.
  const id = `${Date.now()}-${++nextTransferId}`;
  const subscription = native.addListener("onMediaTransferProgress", (event) => {
    if (event.id === id) input.onProgress(event.received, event.total > 0 ? event.total : null);
  });
  const cancel = () => native.cancelMediaTransfer(id);
  input.signal.addEventListener("abort", cancel, { once: true });
  try {
    input.onStarted?.(id);
    const result = await native.startMediaTransfer(
      id,
      input.source,
      typeof input.destination === "string" ? input.destination : input.destination.fileUri,
      input.name,
      input.mimeType.split(";", 1)[0]?.trim() || "application/octet-stream",
      input.labels,
    );
    return result.status === "done" && !input.signal.aborted ? (result.uri ?? "") : null;
  } finally {
    input.signal.removeEventListener("abort", cancel);
    subscription.remove();
  }
}

export function dismissMediaTransferNotification(id: string): void {
  native?.dismissMediaTransfer(id);
}

let askedForNotifications = false;

/** Android 13+ hides the progress notification without POST_NOTIFICATIONS; ask once, on first use. */
export async function requestTransferNotificationPermission(): Promise<void> {
  if (native === null || (Platform.Version as number) < 33 || askedForNotifications) return;
  askedForNotifications = true;
  try {
    const Notifications = await import("expo-notifications");
    const existing = await Notifications.getPermissionsAsync();
    if (!existing.granted && existing.canAskAgain) await Notifications.requestPermissionsAsync();
  } catch (error) {
    // The in-app dialog still shows progress without the notification.
    console.warn("[media-transfer] could not request notification permission", error);
  }
}
