import { useRef, useState } from "react";

import { cn } from "../../lib/utils";
import {
  InlineFrameControls,
  handleInlineFrameKey,
  newFrameRate,
  watchFrameRate,
} from "./InlineFrameControls";
import { VideoAnalyzer } from "./VideoAnalyzer";
import { useVideoAudio } from "./videoAudio";

// Removing a video leaves its download open. React can reattach the ref in the same commit.
function cancelDetachedVideo(video: HTMLVideoElement) {
  queueMicrotask(() => {
    if (video.isConnected) return;
    video.removeAttribute("src");
    video.load();
  });
}

/** A plain controls video with frame stepping that opens in the video analyzer. */
export function AnalyzableVideo({
  src,
  label,
  className,
  onError,
}: {
  readonly src: string;
  readonly label: string;
  readonly className?: string | undefined;
  readonly onError?: (() => void) | undefined;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const videoAudio = useVideoAudio();
  const frameRate = useRef(newFrameRate());
  const [analyzer, setAnalyzer] = useState<{ startTime: number; startPlaying: boolean } | null>(
    null,
  );

  const open = () => {
    const current = video.current;
    setAnalyzer({
      startTime: current?.currentTime ?? 0,
      startPlaying: current ? !current.paused : false,
    });
    current?.pause();
  };

  return (
    <span className="group/video relative inline-flex max-h-full max-w-full">
      <video
        ref={(element) => {
          if (!element) return;
          video.current = element;
          const stop = watchFrameRate(element, frameRate.current);
          return () => {
            stop?.();
            video.current = null;
            cancelDetachedVideo(element);
          };
        }}
        controls
        // Native fullscreen covers the whole monitor; the analyzer fills the window instead.
        controlsList="nofullscreen"
        playsInline
        src={src}
        aria-label={label}
        className={cn("max-h-full max-w-full", className)}
        onError={onError}
        onLoadedMetadata={(event) => videoAudio.apply(event.currentTarget)}
        onVolumeChange={(event) => videoAudio.remember(event.currentTarget)}
        onKeyDown={(event) => handleInlineFrameKey(event, frameRate.current.current)}
        onDoubleClick={(event) => {
          event.preventDefault();
          open();
        }}
      />
      <InlineFrameControls
        video={() => video.current}
        fps={() => frameRate.current.current}
        onAnalyze={open}
      />
      {analyzer !== null ? (
        <VideoAnalyzer
          src={src}
          label={label}
          startTime={analyzer.startTime}
          startPlaying={analyzer.startPlaying}
          onClose={(time) => {
            setAnalyzer(null);
            if (video.current) video.current.currentTime = time;
          }}
        />
      ) : null}
    </span>
  );
}
