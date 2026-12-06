import { useGT } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { VideoAnalyzer } from "./VideoAnalyzer";

/** A plain controls video that opens in the video analyzer from a hover button or a double-click. */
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
  const gt = useGT();
  const video = useRef<HTMLVideoElement | null>(null);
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
        ref={video}
        controls
        // Native fullscreen covers the whole monitor; the analyzer fills the window instead.
        controlsList="nofullscreen"
        playsInline
        src={src}
        aria-label={label}
        className={cn("max-h-full max-w-full", className)}
        onError={onError}
        onDoubleClick={(event) => {
          event.preventDefault();
          open();
        }}
      />
      <span className="absolute top-2 right-2 opacity-0 transition-opacity group-hover/video:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
        <Button
          size="icon-xs"
          variant="media-close"
          aria-label={gt`Open in video analyzer`}
          title={gt`Open in video analyzer (frame by frame, fills the window)`}
          onClick={open}
        >
          <Maximize2Icon />
        </Button>
      </span>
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
