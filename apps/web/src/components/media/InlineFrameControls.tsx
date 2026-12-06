import { useGT } from "gt-react";
import { Maximize2Icon, StepBackIcon, StepForwardIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { Button } from "../ui/button";
import {
  analyzerFrameIndex,
  analyzerFrameTime,
  frameIntervalFromGaps,
  frameRateFromInterval,
} from "./videoAnalyzerMath";

const DEFAULT_FPS = 30;

/** Tracks the source frame rate of a playing video; returns the cleanup. */
export function watchFrameRate(
  video: HTMLVideoElement,
  rate: { current: number },
): (() => void) | undefined {
  if (typeof video.requestVideoFrameCallback !== "function") return;
  const gaps: number[] = [];
  let last: { mediaTime: number; presented: number } | null = null;
  let handle = 0;
  const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
    if (
      last &&
      metadata.presentedFrames === last.presented + 1 &&
      !video.paused &&
      !video.seeking &&
      video.playbackRate <= 1
    ) {
      const delta = metadata.mediaTime - last.mediaTime;
      if (delta > 0) {
        gaps.push(delta);
        if (gaps.length > 600) gaps.shift();
        if (gaps.length >= 4) rate.current = frameRateFromInterval(frameIntervalFromGaps(gaps));
      }
    }
    last = { mediaTime: metadata.mediaTime, presented: metadata.presentedFrames };
    handle = video.requestVideoFrameCallback(onFrame);
  };
  const forget = () => {
    last = null;
  };
  video.addEventListener("seeking", forget);
  handle = video.requestVideoFrameCallback(onFrame);
  return () => {
    video.removeEventListener("seeking", forget);
    video.cancelVideoFrameCallback(handle);
  };
}

export function newFrameRate() {
  return { current: DEFAULT_FPS };
}

function stepVideoFrames(video: HTMLVideoElement, count: number, fps: number) {
  video.pause();
  const target = analyzerFrameTime(analyzerFrameIndex(video.currentTime, fps) + count, fps);
  video.currentTime = Math.min(Math.max(target, 0), video.duration || target);
}

/** `,` and `.` step a frame (Shift for 10) on a focused inline video. */
export function handleInlineFrameKey(event: KeyboardEvent<HTMLVideoElement>, fps: number) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const step = event.shiftKey ? 10 : 1;
  if (event.key === "," || event.key === "<") stepVideoFrames(event.currentTarget, -step, fps);
  else if (event.key === "." || event.key === ">") stepVideoFrames(event.currentTarget, step, fps);
  else return;
  event.preventDefault();
}

/** Frame step and analyzer buttons over the top-right of an inline video. */
export function InlineFrameControls({
  video,
  fps,
  onAnalyze,
}: {
  readonly video: () => HTMLVideoElement | null;
  readonly fps: () => number;
  readonly onAnalyze: () => void;
}) {
  const gt = useGT();
  const step = (count: number) => {
    const element = video();
    if (element) stepVideoFrames(element, count, fps());
  };
  return (
    <span className="absolute top-2 right-2 flex gap-1 opacity-80 transition-opacity group-hover/video:opacity-100 focus-within:opacity-100">
      <Button
        size="icon-xs"
        variant="media-close"
        aria-label={gt`Previous frame`}
        title={gt`Previous frame`}
        onClick={() => step(-1)}
      >
        <StepBackIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="media-close"
        aria-label={gt`Next frame`}
        title={gt`Next frame`}
        onClick={() => step(1)}
      >
        <StepForwardIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="media-close"
        aria-label={gt`Open in video analyzer`}
        title={gt`Open in video analyzer (frame by frame, fills the window)`}
        onClick={onAnalyze}
      >
        <Maximize2Icon />
      </Button>
    </span>
  );
}
