import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type ChatFileAttachment,
  type EnvironmentId,
} from "@t3tools/contracts";
import { videoMimeType } from "@t3tools/shared/video";

import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { DraftComposerFileAttachment } from "./composerImages";
import type { MediaVideoPlayback } from "./mediaVideoPlayback";
import type { MediaActionsSource } from "./mediaActionsSource";

export type MediaVideoPreviewSource = {
  readonly type: "media";
  readonly name: string;
  readonly mimeType: string;
  readonly sourceIdentifier?: string;
  readonly srcFragment?: string;
  readonly actionsSource?: MediaActionsSource;
} & (
  | { readonly uri: string }
  | {
      readonly environmentId: EnvironmentId;
      readonly resource: Extract<
        AssetResource,
        {
          readonly _tag:
            | "attachment"
            | "media-file"
            | "draft-workspace-file"
            | typeof SOURCE_CONTROL_MEDIA_ASSET;
        }
      >;
    }
);

export function mediaVideoPreviewUri(
  source: MediaVideoPreviewSource,
  assetUrl: string | null,
): string | null {
  if ("uri" in source) return source.uri;
  return assetUrl === null ? null : assetUrl + (source.srcFragment ?? "");
}

/**
 * Attachments and immutable host media cache by identity, host files by the revision the server
 * signed the URL for. Without a key the player caches by URL, which only lives one mint.
 */
export function mediaVideoCacheKey(
  source: MediaVideoPreviewSource,
  fileRevision: string | undefined,
): string | undefined {
  return "uri" in source
    ? undefined
    : assetImageCacheKey(source.environmentId, source.resource, fileRevision);
}

export function mediaVideoPlayback(
  source: MediaVideoPreviewSource,
  asset: { readonly url: string; readonly fileRevision?: string } | null,
): MediaVideoPlayback | null {
  const uri = mediaVideoPreviewUri(source, asset?.url ?? null);
  if (uri === null) return null;
  const cacheKey = mediaVideoCacheKey(source, asset?.fileRevision);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}

export function mediaVideoThumbnailKey(source: MediaVideoPreviewSource): string {
  return JSON.stringify(
    "uri" in source
      ? ["media-video", source.uri]
      : source.resource._tag === "attachment"
        ? ["media-video", source.environmentId, "attachment", source.resource.attachmentId]
        : source.resource._tag === "media-file"
          ? [
              "media-video",
              "media-file",
              source.environmentId,
              source.resource.threadId,
              source.resource.path,
              source.srcFragment ?? "",
            ]
          : source.resource._tag === SOURCE_CONTROL_MEDIA_ASSET
            ? [
                "media-video",
                SOURCE_CONTROL_MEDIA_ASSET,
                source.environmentId,
                source.resource.cwd,
                source.resource.url,
                source.resource.repository ?? "",
              ]
            : [
                "media-video",
                "draft-workspace-file",
                source.environmentId,
                source.resource.cwd,
                source.resource.path,
                source.srcFragment ?? "",
              ],
  );
}

export interface LocalVideoPreviewSource {
  readonly type: "local";
  readonly attachment: DraftComposerFileAttachment;
  readonly sourceIdentifier?: string;
}

export type VideoPreviewSource = LocalVideoPreviewSource | MediaVideoPreviewSource;

export function attachmentVideoPreviewSource(
  environmentId: EnvironmentId,
  attachment: ChatFileAttachment,
  sourceIdentifier?: string,
): MediaVideoPreviewSource {
  const mimeType = videoMimeType(attachment) ?? attachment.mimeType;
  const resource = {
    _tag: "attachment" as const,
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType,
  };
  return {
    type: "media",
    name: attachment.name,
    mimeType,
    ...(sourceIdentifier ? { sourceIdentifier } : {}),
    environmentId,
    resource,
    actionsSource: {
      name: attachment.name,
      mimeType,
      ...(sourceIdentifier ? { sourceIdentifier } : {}),
      environmentId,
      resource,
    },
  };
}
