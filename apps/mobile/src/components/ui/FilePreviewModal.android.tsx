import { T, useGT } from "gt-react-native";

import { Button } from "./Button";
import * as Dialog from "./Dialog";
import { createContext, useContext, useEffect, useEffectEvent } from "react";
import { Modal, View } from "react-native";
import ImageViewing from "react-native-image-viewing";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { openAttachmentInViewer } from "../../lib/attachmentDownload";
import { waitForImageLoad } from "../../lib/imageLoads";
import { nativeSvgPreviewUri } from "../../lib/svgDataUrl";
import { useRefreshAssetUrl } from "../../state/assets";
import { useMediaActions } from "../../state/mediaActions";
import type {
  FilePreviewImages,
  FilePreviewModalProps,
  FilePreviewViewerProps,
  ResolvedFilePreviewDocument,
} from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";
import { MediaPreviewHeader } from "../MediaPreviewHeader";

export type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";
import { PdfPreview } from "../PdfPreview";
import { SheetHeader } from "./SheetHeader";
import { AppText as Text } from "./AppText";

function PdfDocumentPreview(props: {
  readonly source: ResolvedFilePreviewDocument;
  readonly onRequestClose: () => void;
  readonly onAttachFile?: FilePreviewViewerProps["onAttachFile"];
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const media = useMediaActions(props.source.actionsSource, props.onRequestClose, {
    onAttachFile: props.onAttachFile,
  });
  const remote =
    props.source.actionsSource && "resource" in props.source.actionsSource
      ? props.source.actionsSource
      : null;
  const refreshAssetUrl = useRefreshAssetUrl(
    remote?.environmentId ?? null,
    remote?.resource ?? null,
  );
  const save = media.actions.find((action) => action.id === "save");
  const addToChat = media.actions.find((action) => action.id === "add-to-chat");
  return (
    <Modal
      animationType="slide"
      onRequestClose={props.onRequestClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <View
        className="flex-1 bg-card"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <SheetHeader
          presentation="inline"
          title={props.source.name ?? gt`PDF`}
          onClose={props.onRequestClose}
          actions={[
            ...(addToChat
              ? [
                  {
                    accessibilityLabel: addToChat.title,
                    icon: "plus.bubble" as const,
                    disabled: addToChat.disabled,
                    onPress: addToChat.run,
                  },
                ]
              : []),
            ...(save
              ? [
                  {
                    accessibilityLabel: gt`Save or share`,
                    icon: "square.and.arrow.up" as const,
                    disabled: save.disabled,
                    loading: media.sharing,
                    onPress: () => void save.run(),
                  },
                ]
              : []),
          ]}
        />
        <PdfPreview
          uri={props.source.uri}
          {...(remote
            ? {
                refreshUri: async () => {
                  const url = await refreshAssetUrl();
                  return url ? url + (props.source.srcFragment ?? "") : null;
                },
              }
            : {})}
        />
      </View>
    </Modal>
  );
}

function DocumentPreview(props: {
  readonly source: ResolvedFilePreviewDocument;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
}) {
  const gt = useGT();
  const { uri, name } = props.source;
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const onOpenError = useEffectEvent((error: unknown) => {
    if (props.onOpenError) props.onOpenError(error);
    else
      Dialog.alert(
        gt`Could not open document`,
        gt`A compatible viewer must be installed. Check your connection and try again.`,
      );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the attachment in an external viewer and aborts the open on cleanup
  useEffect(() => {
    const controller = new AbortController();
    const input = {
      uri,
      attachment: {
        name: name ?? "Document",
        mimeType:
          props.source.mimeType ??
          (props.source.kind === "pdf" ? "application/pdf" : "application/octet-stream"),
      },
      signal: controller.signal,
    };
    const opened = openAttachmentInViewer(input);
    void opened
      .catch((error: unknown) => {
        if (!controller.signal.aborted) onOpenError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) onRequestClose();
      });
    return () => controller.abort();
  }, [uri, name, props.source.mimeType, props.source.kind]);
  return (
    <Modal transparent animationType="fade" onRequestClose={props.onRequestClose}>
      <View className="flex-1 items-center justify-center bg-backdrop p-6">
        <View className="w-full max-w-sm gap-4 rounded-2xl bg-sheet-solid p-6">
          <Text className="font-t3-semibold text-foreground">
            <T>Opening document…</T>
          </Text>
          <Text className="text-foreground-muted" numberOfLines={2}>
            {name ?? gt`Document`}
          </Text>
          <View className="items-end">
            <Button label={gt`Cancel`} tone="text" onPress={props.onRequestClose} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

type ImagePreviewProps = Pick<FilePreviewViewerProps, "onAttachFile"> & {
  readonly source: FilePreviewImages;
  readonly onRequestClose: () => void;
};

const ImagePreviewContext = createContext<ImagePreviewProps | null>(null);

// Keyed by page so swiping away clears the busy state and aborts pending share preparation.
function ImagePreviewHeader(header: { readonly imageIndex: number }) {
  return <ImagePreviewPageHeader key={header.imageIndex} imageIndex={header.imageIndex} />;
}

function ImagePreviewPageHeader(header: { readonly imageIndex: number }) {
  const props = useContext(ImagePreviewContext)!;
  const source = props.source.images[header.imageIndex];
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const mediaActions = useMediaActions(source?.actionsSource, props.onRequestClose, {
    keepSavingAfterClose: true,
    onAttachFile: props.onAttachFile,
  });
  return (
    <View className="bg-black/70" style={{ paddingTop: insets.top }}>
      <MediaPreviewHeader
        title={source?.name ?? gt`Image`}
        media={mediaActions}
        closeAccessibilityLabel={gt`Close image`}
        onClose={props.onRequestClose}
      />
    </View>
  );
}

// Our patch takes `cacheKey`, `waitForLoad` and `unavailable`, shown once no other URL will come, and keeps a page's zoom while its URL is replaced.
function imageViewingProps(source: FilePreviewImages, unavailable: string) {
  return {
    images: source.images.map(({ uri: resolvedUri, known, failed }) => {
      const uri = resolvedUri ?? known?.uri;
      return {
        ...(uri === undefined ? {} : { uri: nativeSvgPreviewUri(uri) }),
        ...(known?.cacheKey === undefined ? {} : { cacheKey: known.cacheKey }),
        ...(resolvedUri || failed ? { unavailable } : {}),
        waitForLoad: waitForImageLoad,
      };
    }),
    keyExtractor: (_: unknown, index: number) => String(index),
    // Stays fixed: react-native-image-viewing remounts the Modal and replays its fade when it changes.
    imageIndex: source.selectedIndex,
  };
}

function ImagePreview(props: ImagePreviewProps) {
  const gt = useGT();
  return (
    <ImagePreviewContext value={props}>
      <ImageViewing
        {...imageViewingProps(props.source, gt`Image unavailable`)}
        visible
        presentationStyle="fullScreen"
        onRequestClose={props.onRequestClose}
        swipeToCloseEnabled={false}
        doubleTapToZoomEnabled
        HeaderComponent={ImagePreviewHeader}
      />
    </ImagePreviewContext>
  );
}

function AndroidFilePreview(props: FilePreviewViewerProps) {
  const { source } = props;
  const gt = useGT();
  if (source.kind === "pdf") return <PdfDocumentPreview {...props} source={source} />;
  if (source.kind !== "image") return <DocumentPreview {...props} source={source} />;
  const selected = source.images[source.selectedIndex]!;
  if (selected.actionsSource)
    return (
      <ImagePreview
        source={source}
        onRequestClose={props.onRequestClose}
        onAttachFile={props.onAttachFile}
      />
    );
  return (
    <ImageViewing
      {...imageViewingProps(source, gt`Image unavailable`)}
      visible
      onRequestClose={props.onRequestClose}
      swipeToCloseEnabled={false}
      doubleTapToZoomEnabled
    />
  );
}

/** Shows images, PDFs and documents full screen. */
export function FilePreviewModal(props: FilePreviewModalProps) {
  return <FilePreviewSession {...props} showsKnownImages Viewer={AndroidFilePreview} />;
}
