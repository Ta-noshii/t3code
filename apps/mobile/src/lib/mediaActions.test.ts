import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  sessions: new Map<string, Pick<AuthSessionState, "authenticated" | "scopes">>(),
  refresh: vi.fn(),
  download: vi.fn(),
  downloadPreview: vi.fn(),
  saveImage: vi.fn(),
  shareLocal: vi.fn(),
  shareDraft: vi.fn(),
  navigate: vi.fn(),
  copy: vi.fn(),
  background: false,
  nativeTransfer: vi.fn(),
  dismissTransfer: vi.fn(),
  downloadTarget: vi.fn(),
  haptic: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("react", () => ({
  useEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useState: <A>(initial: A) => [initial, () => {}],
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: "android" },
  ToastAndroid: { show: state.toast, SHORT: 0 },
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate }),
}));
vi.mock("./markdownLinks", () => ({
  normalizeNativeMarkdownUrl: (uri: string) => uri,
}));
vi.mock("../state/assets", () => ({
  useRefreshAssetUrl: (environmentId: string, resource: unknown) => () =>
    state.refresh(environmentId, resource),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (environmentId: string) => ({
    data: state.sessions.get(environmentId) ?? null,
    error: null,
  }),
}));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (environmentId: string) => {
      const session = state.sessions.get(environmentId);
      return session === undefined ? AsyncResult.initial() : AsyncResult.success(session);
    },
  },
}));
vi.mock("./attachmentDownload", () => ({
  createAttachmentDownloadTarget: state.downloadTarget,
  downloadAndShareAttachment: state.download,
  downloadAttachmentForPreview: state.downloadPreview,
  shareLocalAttachment: state.shareLocal,
}));
vi.mock("./saveToMediaLibrary", () => ({
  mediaLibraryKind: (mimeType: string) =>
    mimeType === "image/png" ? "image" : mimeType === "video/mp4" ? "video" : null,
  saveToMediaLibrary: state.saveImage,
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: async () => state.haptic(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("./mediaTransferNative", () => ({
  backgroundTransfersAvailable: () => state.background,
  runNativeMediaTransfer: state.nativeTransfer,
  dismissMediaTransferNotification: state.dismissTransfer,
  requestTransferNotificationPermission: async () => {},
}));
vi.mock("./appState", () => ({ isAppActive: () => true, subscribeAppActive: () => () => {} }));
vi.mock("./copyTextWithHaptic", () => ({ copyTextWithHaptic: state.copy }));
vi.mock("./localAttachmentPreview", () => ({
  loadLocalAttachmentPreview: async () => ({ share: state.shareDraft, dispose: vi.fn() }),
}));

import { useMediaActions } from "../state/mediaActions";
import { cancelMediaTransfer, closeMediaTransfer, getMediaTransfer } from "./mediaTransfer";
import type { MediaActionsSource } from "./mediaActionsSource";

const environmentId = EnvironmentId.make("media-environment");
const otherEnvironmentId = EnvironmentId.make("other-environment");
const threadId = ThreadId.make("media-thread");
const granted: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [AuthFilesystemReadScope],
};
const denied: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [],
};

function hostSource(_tag: "workspace-file" | "media-file" = "media-file"): MediaActionsSource {
  return {
    environmentId,
    threadId,
    resource: { _tag, threadId, path: "/repo/image.png" },
    reference: { kind: "file", path: "/repo/image.png", relativePath: "image.png" },
    name: "image.png",
    mimeType: "image/png",
  };
}

beforeEach(() => {
  state.sessions.clear();
  state.sessions.set(environmentId, denied);
  state.refresh.mockReset().mockResolvedValue("https://host.test/image.png");
  state.download.mockReset().mockResolvedValue(undefined);
  state.downloadPreview.mockReset();
  state.saveImage.mockReset().mockResolvedValue(undefined);
  state.shareLocal.mockReset().mockResolvedValue(undefined);
  state.shareDraft.mockReset().mockResolvedValue(undefined);
  state.navigate.mockReset();
  state.copy.mockReset();
  state.background = false;
  state.nativeTransfer.mockReset();
  state.dismissTransfer.mockReset();
  state.downloadTarget.mockReset();
  state.haptic.mockReset();
  const transfer = getMediaTransfer();
  if (transfer) cancelMediaTransfer(transfer.id);
});

it.each(["workspace-file", "media-file"] as const)(
  "blocks denied %s sharing and file opening while preserving path copying",
  async (_tag) => {
    const media = useMediaActions(hostSource(_tag));
    await media.share();
    media.actions.find(({ id }) => id === "open-file")!.run();
    media.actions.find(({ id }) => id === "copy-full-path")!.run();

    expect(state.refresh).not.toHaveBeenCalled();
    expect(state.download).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.copy).toHaveBeenCalledWith("/repo/image.png");
    expect(media.actions.find(({ id }) => id === "save")?.disabled).toBe(true);
    expect(media.actions.find(({ id }) => id === "save-to-library")?.disabled).toBe(true);
    expect(media.actions.find(({ id }) => id === "open-file")?.disabled).toBe(true);
  },
);

it("rechecks a retained menu action after revocation", async () => {
  state.sessions.set(environmentId, granted);
  const media = useMediaActions(hostSource());
  state.sessions.set(environmentId, denied);

  await media.share();
  media.actions.find(({ id }) => id === "open-file")!.run();

  expect(state.refresh).not.toHaveBeenCalled();
  expect(state.navigate).not.toHaveBeenCalled();
});

it("reenables sharing after gaining access while preserving a retained callback", async () => {
  const media = useMediaActions(hostSource());
  state.sessions.set(environmentId, granted);

  await media.share();

  expect(state.download).toHaveBeenCalledOnce();
  expect(useMediaActions(hostSource()).actions.find(({ id }) => id === "save")?.disabled).toBe(
    false,
  );
});

it.each([false, true])("uses the media environment's grant (allowed: %s)", async (allowed) => {
  state.sessions.set(environmentId, allowed ? granted : denied);
  state.sessions.set(otherEnvironmentId, allowed ? denied : granted);

  await useMediaActions(hostSource()).share();

  expect(state.refresh).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(state.download).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("stops before downloading if access is revoked while the URL is refreshed", async () => {
  state.sessions.set(environmentId, granted);
  state.refresh.mockImplementation(async () => {
    state.sessions.set(environmentId, denied);
    return "https://host.test/image.png";
  });

  await useMediaActions(hostSource()).share();

  expect(state.refresh).toHaveBeenCalledOnce();
  expect(state.download).not.toHaveBeenCalled();
});

it("lets an unresolved grant be authorized by an explicit server request", async () => {
  state.sessions.delete(environmentId);

  await useMediaActions(hostSource()).share();

  expect(state.refresh).toHaveBeenCalledOnce();
  expect(state.download).toHaveBeenCalledOnce();
});

it.each(["https://cdn.test/image.png", "file:///device/image.png"])(
  "shares direct media without a host grant: %s",
  async (uri) => {
    await useMediaActions({ uri, name: "image.png", mimeType: "image/png" }).share();

    expect(state.refresh).not.toHaveBeenCalled();
    expect(uri.startsWith("file:") ? state.shareLocal : state.download).toHaveBeenCalledOnce();
  },
);

it("saves a host image from its downloaded file, then removes the file", async () => {
  state.sessions.set(environmentId, granted);
  const disposed = Promise.withResolvers<void>();
  state.downloadPreview.mockResolvedValue({
    uri: "file:///cache/image.png",
    dispose: disposed.resolve,
  });

  useMediaActions(hostSource())
    .actions.find(({ id }) => id === "save-to-library")!
    .run();
  await disposed.promise;

  expect(state.downloadPreview).toHaveBeenCalledWith(
    expect.objectContaining({ url: "https://host.test/image.png" }),
  );
  expect(state.saveImage).toHaveBeenCalledWith("file:///cache/image.png", "image/png", "image.png");
});

function hostVideoSource(): MediaActionsSource {
  return {
    environmentId,
    threadId,
    resource: { _tag: "media-file", threadId, path: "/repo/clip.mp4" },
    reference: { kind: "file", path: "/repo/clip.mp4", relativePath: "clip.mp4" },
    name: "clip.mp4",
    mimeType: "video/mp4",
  };
}

it("offers saving videos with and without background transfers", () => {
  state.sessions.set(environmentId, granted);
  const ids = () => useMediaActions(hostVideoSource()).actions.map(({ id }) => id);

  expect(ids()).toContain("save-to-library");
  state.background = true;
  expect(ids()).toEqual(expect.arrayContaining(["save-to-library", "save"]));
});

it("saves a host video straight into the gallery and confirms it", async () => {
  state.sessions.set(environmentId, granted);
  state.background = true;
  state.refresh.mockResolvedValue("https://host.test/clip.mp4");
  const saved = Promise.withResolvers<void>();
  state.haptic.mockImplementation(saved.resolve);
  state.nativeTransfer.mockImplementation(async (input) => {
    input.onProgress(40, 80);
    expect(getMediaTransfer()?.view).toEqual({ phase: "running", received: 40, total: 80 });
    return "content://media/external/video/media/7";
  });

  useMediaActions(hostVideoSource())
    .actions.find(({ id }) => id === "save-to-library")!
    .run();
  await saved.promise;

  expect(state.nativeTransfer).toHaveBeenCalledWith(
    expect.objectContaining({
      source: "https://host.test/clip.mp4",
      destination: "gallery-video",
      name: "clip.mp4",
      mimeType: "video/mp4",
    }),
  );
  expect(getMediaTransfer()).toMatchObject({
    kind: "save-video",
    view: { phase: "done", location: "Movies/T3 Code" },
  });
  closeMediaTransfer(getMediaTransfer()!.id);
});

it("cancels a background share download and removes its partial file", async () => {
  state.sessions.set(environmentId, granted);
  state.background = true;
  const target = { uri: "file:///cache/clip.mp4", share: vi.fn(), dispose: vi.fn() };
  state.downloadTarget.mockResolvedValue(target);
  const started = Promise.withResolvers<AbortSignal>();
  state.nativeTransfer.mockImplementation(
    (input: { signal: AbortSignal; onStarted: (id: string) => void }) =>
      new Promise((resolve) => {
        input.onStarted("transfer-1");
        input.signal.addEventListener("abort", () => resolve(null));
        started.resolve(input.signal);
      }),
  );

  const sharing = useMediaActions(hostVideoSource()).share();
  const signal = await started.promise;
  expect(state.nativeTransfer).toHaveBeenCalledWith(
    expect.objectContaining({ destination: { fileUri: "file:///cache/clip.mp4" } }),
  );
  cancelMediaTransfer(getMediaTransfer()!.id);
  await sharing;

  expect(signal.aborted).toBe(true);
  expect(target.share).not.toHaveBeenCalled();
  expect(target.dispose).toHaveBeenCalledOnce();
  expect(state.dismissTransfer).toHaveBeenCalledWith("transfer-1");
  expect(getMediaTransfer()).toBeNull();
  expect(state.haptic).not.toHaveBeenCalled();
});

it("closes the dialog before opening the share sheet for a finished download", async () => {
  state.sessions.set(environmentId, granted);
  state.background = true;
  const target = {
    uri: "file:///cache/clip.mp4",
    share: vi.fn(async () => {
      expect(getMediaTransfer()).toBeNull();
    }),
    dispose: vi.fn(),
  };
  state.downloadTarget.mockResolvedValue(target);
  state.nativeTransfer.mockResolvedValue("file:///cache/clip.mp4");

  await useMediaActions(hostVideoSource()).share();

  expect(target.share).toHaveBeenCalledOnce();
  expect(target.dispose).toHaveBeenCalledOnce();
  expect(state.download).not.toHaveBeenCalled();
});

it("saves a video to the library instead of only offering the share sheet", async () => {
  const disposed = Promise.withResolvers<void>();
  state.downloadPreview.mockResolvedValue({
    uri: "file:///cache/clip.mp4",
    dispose: disposed.resolve,
  });
  const media = useMediaActions({
    uri: "https://cdn.test/clip.mp4",
    name: "clip.mp4",
    mimeType: "video/mp4",
  });

  expect(media.actions.map(({ id, title }) => [id, title])).toEqual([
    ["save-to-library", "Save video"],
    ["save", "Share"],
  ]);
  media.actions.find(({ id }) => id === "save-to-library")!.run();
  await disposed.promise;

  expect(state.saveImage).toHaveBeenCalledWith("file:///cache/clip.mp4", "video/mp4", "clip.mp4");
  expect(state.toast).toHaveBeenCalledWith("Saved to Movies/T3 Code", 0);
});
