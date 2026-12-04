export interface MediaVideoPlayback {
  readonly uri: string;
  /** Names the bytes behind `uri` for the player's disk cache, which a re-signed URL would miss. */
  readonly cacheKey?: string | undefined;
}

/** Keeps downloaded parts on disk so seeking back or reopening plays them without fetching again. */
export function mediaVideoPlayerSource(source: MediaVideoPlayback) {
  // Local files are already on disk.
  if (!/^https?:/i.test(source.uri))
    return { uri: source.uri, contentType: "progressive" as const };
  return {
    uri: source.uri,
    contentType: "progressive" as const,
    useCaching: true,
    ...(source.cacheKey === undefined ? {} : { cacheKey: source.cacheKey }),
  };
}
