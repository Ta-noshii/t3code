import { act, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  AssetWorkspaceAssetNotFoundError,
  AuthFilesystemReadScope,
  EnvironmentId,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { downloadAttachmentForPreview } from "../../lib/attachmentDownload";
import type { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import type { useMediaActions } from "../../state/mediaActions";

const harness = vi.hoisted(() => ({
  refreshAssetUrl:
    vi.fn<(environmentId: string, resource: { url: string }) => Promise<string | null>>(),
  knownAssetImage: vi.fn<
    (
      environmentId: string,
      resource: { url: string },
    ) => { uri?: string; cacheKey?: string; isCurrent?: boolean }
  >(() => ({})),
  alert: vi.fn(),
  share: vi.fn<typeof downloadAndShareAttachment>(),
  download: vi.fn<typeof downloadAttachmentForPreview>(),
  previews: [] as unknown[],
  background: false,
  nativeTransfer: vi.fn(),
  mounts: 0,
  presentationFinished: false,
}));

vi.mock("../../state/assets", () => ({
  refreshAssetUrl: harness.refreshAssetUrl,
  knownAssetImage: harness.knownAssetImage,
  useRefreshAssetUrl: (environmentId: string, resource: { url: string }) => () =>
    harness.refreshAssetUrl(environmentId, resource),
}));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAndShareAttachment: harness.share,
  downloadAttachmentForPreview: harness.download,
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
}));
vi.mock("../../lib/mediaTransferNative", () => ({
  backgroundTransfersAvailable: () => harness.background,
  runNativeMediaTransfer: harness.nativeTransfer,
  dismissMediaTransferNotification: vi.fn(),
  requestTransferNotificationPermission: async () => {},
}));
vi.mock("../../lib/previewPresentation", () => ({ usePreviewPresentation: () => {} }));
vi.mock("./Dialog", () => ({ alert: harness.alert }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("./SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("./AppText", () => ({ AppText: () => null }));
vi.mock("../PdfPreview", () => import("../PdfPreview.android"));
vi.mock("../../features/files/FilePasswordPrompt", () => ({ FilePasswordPrompt: () => null }));
vi.mock("../../features/files/FilePreviewFeedback", () => ({
  FilePreviewLoading: ({ message }: { message: string }) => <p>{message}</p>,
  FilePreviewNotice: ({ title }: { title: string }) => <p>{title}</p>,
}));
vi.mock("./ControlPill", () => ({
  ControlPill: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("react-native-pdf-jsi", () => ({
  default: () => <p>Project manual</p>,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    open() {
      return { readBytes: () => new TextEncoder().encode("%PDF-"), close: () => {} };
    }
  },
  FileMode: { ReadOnly: "r" },
}));
vi.mock("../MediaPreviewHeader", () => ({
  MediaPreviewHeader: ({ media }: { media: ReturnType<typeof useMediaActions> }) =>
    media.actions
      .filter(({ id }) => id === "save" || id === "save-to-library")
      .map(({ id, disabled, run, title }) => (
        <button
          key={id}
          data-action={id === "save" ? "share" : id}
          disabled={disabled}
          onClick={run}
        >
          {title}
        </button>
      )),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
const grant = { authenticated: true, scopes: [AuthFilesystemReadScope] };
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: grant, error: null }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => AsyncResult.success(grant) },
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(async () => {}),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("react-native", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Platform: { OS: "android", Version: 35 },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native-image-viewing", () => ({
  default: function ImageViewing(props: {
    images: readonly { uri?: string }[];
    imageIndex: number;
    HeaderComponent?: ComponentType<{ imageIndex: number }>;
  }) {
    useState(() => harness.mounts++);
    harness.previews.push({
      kind: "image",
      images: props.images,
      selectedIndex: props.imageIndex,
    });
    const [index, setIndex] = useState(props.imageIndex);
    const Header = props.HeaderComponent;
    if (!Header) return null;
    return (
      <>
        <Header imageIndex={index} />
        {props.images.map(({ uri }, imageIndex) => (
          <button key={uri} data-page={imageIndex} onClick={() => setIndex(imageIndex)} />
        ))}
      </>
    );
  },
}));

import { FilePreviewModal as AndroidFilePreviewModal } from "./FilePreviewModal.android";
import type { FilePreviewItem, FilePreviewViewerProps } from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";
import { closeMediaTransfer, getMediaTransfer } from "../../lib/mediaTransfer";

function Viewer(props: FilePreviewViewerProps) {
  useState(() => harness.mounts++);
  harness.previews.push(props.source);
  const { onPresent } = props;
  // Stands in for the native presentation starting.
  useEffect(() => onPresent?.(() => harness.presentationFinished), [onPresent]);
  return null;
}

const environmentId = EnvironmentId.make("environment");
const image = (url: string): FilePreviewItem => ({
  kind: "image",
  environmentId,
  resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url },
});

async function openGallery(
  selected: FilePreviewItem,
  gallery: readonly FilePreviewItem[],
  native: boolean,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.previews.length = 0;
  harness.mounts = 0;
  harness.alert.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRequestClose = vi.fn();
  const source = { ...selected, gallery };
  await act(async () =>
    root.render(
      native ? (
        <FilePreviewSession
          source={source}
          onRequestClose={onRequestClose}
          showsKnownImages={false}
          Viewer={Viewer}
        />
      ) : (
        <AndroidFilePreviewModal source={source} onRequestClose={onRequestClose} />
      ),
    ),
  );
  return {
    container,
    onRequestClose,
    [Symbol.asyncDispose]: () => act(async () => root.unmount()),
  };
}

it("keeps saving the previous Android gallery image after a swipe", async () => {
  const remoteImage = (name: string): FilePreviewItem => {
    const uri = `https://assets.test/${name}`;
    return { ...image(uri), name, actionsSource: { uri, name, mimeType: "image/png" } };
  };
  const first = remoteImage("first.png");
  const second = remoteImage("second.png");
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => resource.url);
  harness.background = true;
  const started = Promise.withResolvers<AbortSignal>();
  const saved = Promise.withResolvers<string | null>();
  harness.nativeTransfer.mockReset().mockImplementation((input: { signal: AbortSignal }) => {
    started.resolve(input.signal);
    return saved.promise;
  });
  try {
    await using preview = await openGallery(first, [first, second], false);

    await act(async () =>
      preview.container.querySelector<HTMLButtonElement>("[data-action=save-to-library]")!.click(),
    );
    const signal = await started.promise;
    expect(harness.nativeTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "https://assets.test/first.png",
        destination: "gallery-image",
      }),
    );
    await act(async () =>
      preview.container.querySelector<HTMLButtonElement>("[data-page='1']")!.click(),
    );
    expect(signal.aborted).toBe(false);
    await act(async () => saved.resolve("content://media/external/images/media/3"));
    expect(getMediaTransfer()?.view).toEqual({ phase: "done", location: "Pictures/T3 Code" });
    closeMediaTransfer(getMediaTransfer()!.id);
  } finally {
    harness.background = false;
  }
});

it.each([true, false])(
  "keeps the gallery stable while a sibling is still resolving (native: %s)",
  async (native) => {
    const slow = Promise.withResolvers<string>();
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) =>
      resource.url.endsWith("slow.png") ? slow.promise : "https://signed.test/a.png",
    );
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(
      selected,
      [image("https://github.com/slow.png"), selected],
      native,
    );

    expect(harness.previews.at(-1)).toMatchObject({
      kind: "image",
      selectedIndex: 1,
      images: [
        expect.not.objectContaining({ uri: expect.anything() }),
        { uri: "https://signed.test/a.png" },
      ],
    });
    await act(async () => slow.resolve("https://signed.test/slow.png"));
    expect(harness.previews.at(-1)).toMatchObject({
      selectedIndex: 1,
      images: [{ uri: "https://signed.test/slow.png" }, { uri: "https://signed.test/a.png" }],
    });
    expect(harness.mounts).toBe(1);
  },
);

it.each([
  [true, { failed: true }],
  [false, { unavailable: "Image unavailable" }],
])("opens the gallery when a sibling cannot be resolved (native: %s)", async (native, missing) => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url.split("/").pop()}`;
  });
  const selected = image("https://github.com/a.png");
  await using preview = await openGallery(
    selected,
    [image("https://github.com/missing.png"), selected, image("https://github.com/c.png")],
    native,
  );

  expect(preview.onRequestClose).not.toHaveBeenCalled();
  expect(harness.alert).not.toHaveBeenCalled();
  expect(harness.previews.at(-1)).toEqual({
    kind: "image",
    selectedIndex: 1,
    images: [
      expect.objectContaining(missing),
      expect.objectContaining({ uri: "https://signed.test/a.png" }),
      expect.objectContaining({ uri: "https://signed.test/c.png" }),
    ],
  });
});

it("closes the preview when the selected image cannot be resolved", async () => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url.split("/").pop()}`;
  });
  const selected = image("https://github.com/missing.png");
  await using preview = await openGallery(
    selected,
    [image("https://github.com/a.png"), selected],
    true,
  );

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledOnce();
});

const cachedCopy = { uri: "https://signed.test/old.png", cacheKey: "a" };

it("opens Android images on their cached copy without waiting for a URL", async () => {
  const signed = Promise.withResolvers<string>();
  harness.refreshAssetUrl.mockImplementation(() => signed.promise);
  harness.knownAssetImage.mockReturnValue(cachedCopy);
  try {
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(selected, [selected], false);

    expect(harness.previews.at(-1)).toMatchObject({ images: [cachedCopy] });
    await act(async () => signed.resolve("https://signed.test/new.png"));
    expect(harness.previews.at(-1)).toMatchObject({
      images: [{ uri: "https://signed.test/new.png", cacheKey: "a" }],
    });
    expect(harness.mounts).toBe(1);
  } finally {
    harness.knownAssetImage.mockReturnValue({});
  }
});

it("does not renew an Android image URL that is still valid", async () => {
  harness.refreshAssetUrl.mockClear();
  harness.knownAssetImage.mockReturnValue({ ...cachedCopy, isCurrent: true });
  try {
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(
      selected,
      [selected, image("https://github.com/b.png")],
      false,
    );

    expect(harness.previews.at(-1)).toMatchObject({ images: [cachedCopy, cachedCopy] });
    expect(harness.refreshAssetUrl).not.toHaveBeenCalled();
  } finally {
    harness.knownAssetImage.mockReturnValue({});
  }
});

it.each([
  ["stays open when the environment is unreachable", null, false],
  [
    "closes when the file is gone",
    new AssetWorkspaceAssetNotFoundError({
      resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/a.png" },
    }),
    true,
  ],
])("an Android image with a cached copy %s", async (_name, failure, closes) => {
  harness.refreshAssetUrl.mockImplementation(async () => {
    if (failure) throw failure;
    return null;
  });
  harness.knownAssetImage.mockReturnValue(cachedCopy);
  try {
    const selected = image("https://github.com/a.png");
    await using preview = await openGallery(selected, [selected], false);

    expect(preview.onRequestClose).toHaveBeenCalledTimes(closes ? 1 : 0);
    expect(harness.alert).toHaveBeenCalledTimes(closes ? 1 : 0);
  } finally {
    harness.knownAssetImage.mockReturnValue({});
  }
});

it("loads a workspace PDF when retried after reconnecting through a new address", async () => {
  const unavailableUrl = "https://previous.test/manual.pdf";
  const currentUrl = "https://reconnected.test/manual.pdf";
  const localPdf = "file:///cache/manual.pdf";
  const resource = {
    _tag: "workspace-file",
    threadId: ThreadId.make("thread"),
    path: "/repo/manual.pdf",
  } as const;
  const pdf = {
    kind: "pdf",
    name: "manual.pdf",
    uri: unavailableUrl,
    actionsSource: { name: "manual.pdf", mimeType: "application/pdf", environmentId, resource },
  } as const;
  let reachableUrl: string | null = null;
  harness.refreshAssetUrl.mockImplementation(async () => reachableUrl);
  harness.download.mockImplementation(async ({ url }) => {
    if (url !== reachableUrl) throw new Error("Address unreachable");
    return { uri: localPdf, share: async () => {}, dispose: () => {} };
  });
  await using preview = await openGallery(pdf, [], false);
  expect(preview.container.textContent).toContain("Could not load PDF");

  reachableUrl = currentUrl;
  const retry = [...preview.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  )!;
  await act(async () => retry.click());
  expect(preview.container.textContent).toBe("Project manual");
});
