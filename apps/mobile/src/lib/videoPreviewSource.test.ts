import { EnvironmentId, SOURCE_CONTROL_MEDIA_ASSET, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mediaVideoPlayerSource } from "./mediaVideoPlayback";
import {
  mediaVideoCacheKey,
  mediaVideoPlayback,
  type MediaVideoPreviewSource,
} from "./videoPreviewSource";

const environmentId = EnvironmentId.make("environment-1");

function hostFile(path: string, srcFragment?: string): MediaVideoPreviewSource {
  return {
    type: "media",
    name: "clip.mp4",
    mimeType: "video/mp4",
    environmentId,
    resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path },
    ...(srcFragment ? { srcFragment } : {}),
  };
}

describe("mediaVideoPlayback", () => {
  it("keeps an attachment's key across re-signed URLs and apart across environments", () => {
    const source: MediaVideoPreviewSource = {
      type: "media",
      name: "clip.mp4",
      mimeType: "video/mp4",
      environmentId,
      resource: { _tag: "attachment", attachmentId: "thread-1-clip.mp4" },
    };
    const first = mediaVideoPlayback(source, { url: "https://host/api/assets/a/clip.mp4" });
    const second = mediaVideoPlayback(source, { url: "https://host/api/assets/b/clip.mp4" });

    expect(first?.cacheKey).toEqual(expect.any(String));
    expect(second).toStrictEqual({
      uri: "https://host/api/assets/b/clip.mp4",
      cacheKey: first?.cacheKey,
    });
    expect(
      mediaVideoCacheKey(
        { ...source, environmentId: EnvironmentId.make("environment-2") },
        undefined,
      ),
    ).not.toBe(first?.cacheKey);
  });

  it("keys a host file by the revision it was signed for", () => {
    const source = hostFile("/project/clip.mp4");
    const first = mediaVideoPlayback(source, {
      url: "https://host/api/assets/a/clip.mp4",
      fileRevision: "1:2:100:5:5",
    });
    const renewed = mediaVideoPlayback(source, {
      url: "https://host/api/assets/b/clip.mp4",
      fileRevision: "1:2:100:5:5",
    });
    const edited = mediaVideoPlayback(source, {
      url: "https://host/api/assets/c/clip.mp4",
      fileRevision: "1:2:140:9:9",
    });

    expect(first?.cacheKey).toEqual(expect.any(String));
    expect(renewed?.cacheKey).toBe(first?.cacheKey);
    expect(edited?.cacheKey).not.toBe(first?.cacheKey);
    expect(mediaVideoCacheKey(hostFile("/project/other.mp4"), "1:2:100:5:5")).not.toBe(
      first?.cacheKey,
    );
  });

  it("leaves a host file without a revision keyed by its URL", () => {
    expect(
      mediaVideoPlayback(hostFile("/project/clip.mp4"), {
        url: "https://host/api/assets/a/clip.mp4",
      }),
    ).toStrictEqual({ uri: "https://host/api/assets/a/clip.mp4" });
  });

  it("shares one key between time fragments of the same file", () => {
    const asset = { url: "https://host/api/assets/a/clip.mp4", fileRevision: "1:2:100:5:5" };
    const clipped = mediaVideoPlayback(hostFile("/project/clip.mp4", "#t=3"), asset);

    expect(clipped?.uri).toBe("https://host/api/assets/a/clip.mp4#t=3");
    expect(clipped?.cacheKey).toBe(
      mediaVideoPlayback(hostFile("/project/clip.mp4"), asset)?.cacheKey,
    );
  });

  it("keys only immutable change request media", () => {
    const media = (url: string): MediaVideoPreviewSource => ({
      type: "media",
      name: "clip.mp4",
      mimeType: "video/mp4",
      environmentId,
      resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/project", url },
    });

    expect(
      mediaVideoCacheKey(media("https://github.com/user-attachments/assets/1234"), undefined),
    ).toEqual(expect.any(String));
    expect(mediaVideoCacheKey(media("https://example.com/clip.mp4"), undefined)).toBeUndefined();
  });

  it("has no key for a plain URL source", () => {
    expect(
      mediaVideoPlayback(
        { type: "media", name: "clip.mp4", mimeType: "video/mp4", uri: "file:///clip.mp4" },
        null,
      ),
    ).toStrictEqual({ uri: "file:///clip.mp4" });
  });
});

describe("mediaVideoPlayerSource", () => {
  it("caches remote media under its key and leaves local files uncached", () => {
    expect(mediaVideoPlayerSource({ uri: "https://host/a.mp4", cacheKey: "k" })).toStrictEqual({
      uri: "https://host/a.mp4",
      contentType: "progressive",
      useCaching: true,
      cacheKey: "k",
    });
    expect(mediaVideoPlayerSource({ uri: "https://host/a.mp4" })).toStrictEqual({
      uri: "https://host/a.mp4",
      contentType: "progressive",
      useCaching: true,
    });
    expect(mediaVideoPlayerSource({ uri: "file:///a.mp4", cacheKey: "k" })).toStrictEqual({
      uri: "file:///a.mp4",
      contentType: "progressive",
    });
  });
});
