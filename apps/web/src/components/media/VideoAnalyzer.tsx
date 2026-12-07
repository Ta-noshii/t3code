import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useGT } from "gt-react";
import {
  ChevronsLeftIcon,
  ChevronsRightIcon,
  Grid3x3Icon,
  ImageDownIcon,
  KeyboardIcon,
  MessageSquarePlusIcon,
  PauseIcon,
  PlayIcon,
  RepeatIcon,
  StepBackIcon,
  StepForwardIcon,
  Trash2Icon,
  Undo2Icon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useComposerHandleContext } from "../../composerHandleContext";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { cn, randomUUID } from "../../lib/utils";
import { readComposerImageBytes } from "../chat/composerAttachmentFiles";
import { Button } from "../ui/button";
import {
  analyzerFrameIndex,
  analyzerFrameTime,
  formatAnalyzerTime,
  frameIntervalFromGaps,
  frameRateFromInterval,
  zoomAround,
} from "./videoAnalyzerMath";
import {
  SKETCH_COLORS,
  SketchCanvas,
  paintStrokes,
  strokeBounds,
  type SketchStroke,
} from "./FrameSketch";
import { useVideoAudio } from "./videoAudio";

const LIST_SCROLL_KEYS = new Set([
  " ",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
]);
// Chromium rejects rates below 0.0625.
const SPEEDS = [0.1, 0.25, 0.5, 1, 1.5, 2, 4] as const;
const FRAME_RATES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120, 144, 240] as const;
const DEFAULT_FPS = 30;
const MAX_ZOOM = 32;

type LoopRange = { readonly a: number | null; readonly b: number | null };
const NO_LOOP: LoopRange = { a: null, b: null };

interface VideoAnalyzerProps {
  readonly src: string;
  readonly label: string;
  readonly startTime: number;
  readonly startPlaying: boolean;
  readonly onClose: (time: number) => void;
}

/**
 * Window-filling player for studying a clip frame by frame. It fills the T3 window rather
 * than the screen, which on an ultrawide monitor is the useful size.
 */
export function VideoAnalyzer({
  src,
  label,
  startTime,
  startPlaying,
  onClose,
}: VideoAnalyzerProps) {
  const gt = useGT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const frameCallback = useRef<number | null>(null);
  const frameGaps = useRef<number[]>([]);
  const lastFrame = useRef<{ mediaTime: number; presented: number } | null>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [time, setTime] = useState(startTime);
  const [duration, setDuration] = useState(0);
  const [paused, setPaused] = useState(!startPlaying);
  const [speed, setSpeed] = useState(1);
  const { audio, setAudio, apply: applyAudio } = useVideoAudio();
  const { volume, muted } = audio;
  const [detectedFps, setDetectedFps] = useState<number | null>(null);
  const [chosenFps, setChosenFps] = useState<number | null>(null);
  const [loop, setLoopState] = useState<LoopRange>(NO_LOOP);
  // The frame callback is registered once, so it reads the loop from a ref.
  const loopRef = useRef<LoopRange>(NO_LOOP);
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const [sharp, setSharp] = useState(false);
  const [captureFailed, setCaptureFailed] = useState(false);
  // The server's media URLs allow any origin, so a CORS load keeps the canvas readable for
  // frame capture. A source without CORS headers fails that load and retries plain.
  const [corsLoad, setCorsLoad] = useState(() => /^https?:/i.test(src));
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteStatus, setNoteStatus] = useState<"added" | "text-only" | "failed" | null>(null);
  const [strokes, setStrokes] = useState<readonly SketchStroke[]>([]);
  // Ctrl+Z in the note box undoes text once typing is the newer edit, and lines otherwise.
  const lastEdit = useRef<"text" | "stroke">("stroke");
  const [penColor, setPenColor] = useState<string>(SKETCH_COLORS[0]);
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const composer = useComposerHandleContext();
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  const threadRef = useThreadRouteRef();
  const fps = chosenFps ?? detectedFps ?? DEFAULT_FPS;
  const frame = analyzerFrameIndex(time, fps);
  const totalFrames = duration > 0 ? analyzerFrameIndex(duration, fps) : 0;

  const setLoop = (next: LoopRange) => {
    loopRef.current = next;
    setLoopState(next);
  };

  const applyLoop = (video: HTMLVideoElement, at: number) => {
    const { a, b } = loopRef.current;
    if (b !== null && at >= b) video.currentTime = a ?? 0;
  };

  // Frame timestamps come from the decoder, so the readout shows the frame on screen.
  const watchFrames = (video: HTMLVideoElement) => {
    if (typeof video.requestVideoFrameCallback !== "function") return;
    const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
      const previous = lastFrame.current;
      // Faster than 1x the display drops source frames too often to read the rate.
      if (
        previous &&
        metadata.presentedFrames === previous.presented + 1 &&
        !video.paused &&
        !video.seeking &&
        video.playbackRate <= 1
      ) {
        const delta = metadata.mediaTime - previous.mediaTime;
        if (delta > 0) {
          const gaps = frameGaps.current;
          gaps.push(delta);
          if (gaps.length > 600) gaps.shift();
          if (gaps.length >= 4) {
            setDetectedFps(frameRateFromInterval(frameIntervalFromGaps(gaps)));
          }
        }
      }
      lastFrame.current = { mediaTime: metadata.mediaTime, presented: metadata.presentedFrames };
      setTime(metadata.mediaTime);
      applyLoop(video, metadata.mediaTime);
      frameCallback.current = video.requestVideoFrameCallback(onFrame);
    };
    frameCallback.current = video.requestVideoFrameCallback(onFrame);
  };

  const attachVideo = (video: HTMLVideoElement) => {
    videoRef.current = video;
    watchFrames(video);
    const pauseWhenHidden = () => {
      if (document.hidden) video.pause();
    };
    // A seek's jump is not a frame interval, so the next gap starts fresh.
    const forgetLastFrame = () => {
      lastFrame.current = null;
    };
    document.addEventListener("visibilitychange", pauseWhenHidden);
    video.addEventListener("seeking", forgetLastFrame);
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = video.parentElement!.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * 0.0015);
      setView((current) =>
        zoomAround(current, factor, {
          x: event.clientX - box.left - box.width / 2,
          y: event.clientY - box.top - box.height / 2,
          maxZoom: MAX_ZOOM,
        }),
      );
    };
    video.parentElement!.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      video.removeEventListener("seeking", forgetLastFrame);
      video.parentElement?.removeEventListener("wheel", onWheel);
      if (frameCallback.current !== null && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(frameCallback.current);
      }
      videoRef.current = null;
    };
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };

  const stepFrames = (count: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.pause();
    const target = analyzerFrameTime(analyzerFrameIndex(video.currentTime, fps) + count, fps);
    video.currentTime = Math.min(Math.max(target, 0), video.duration || target);
  };

  const seekTo = (seconds: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = Math.min(Math.max(seconds, 0), video.duration || seconds);
  };

  const setVolume = (next: number) => {
    if (videoRef.current) {
      videoRef.current.volume = next;
      videoRef.current.muted = next === 0;
    }
    setAudio({ volume: next, muted: next === 0 });
  };

  const toggleMute = () => {
    const next = !muted;
    if (!next && volume === 0) {
      setVolume(1);
      return;
    }
    if (videoRef.current) videoRef.current.muted = next;
    setAudio({ volume, muted: next });
  };

  const changeSpeed = (direction: 1 | -1) => {
    const index = SPEEDS.findIndex((value) => value >= speed);
    const next = SPEEDS[Math.min(Math.max(index + direction, 0), SPEEDS.length - 1)]!;
    setRate(next);
  };

  const setRate = (rate: number) => {
    try {
      if (videoRef.current) videoRef.current.playbackRate = rate;
      setSpeed(rate);
    } catch {
      // The browser refused the rate; keep showing the one still in effect.
    }
  };

  const markLoop = (point: "a" | "b") => {
    const at = videoRef.current?.currentTime ?? time;
    const next = { ...loopRef.current, [point]: at };
    setLoop(
      next.a !== null && next.b !== null && next.a > next.b ? { a: next.b, b: next.a } : next,
    );
  };

  // Resolves null when the video can't be drawn, e.g. another origin taints the canvas.
  const captureFrame = (): Promise<Blob | null> => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return Promise.resolve(null);
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    context?.drawImage(video, 0, 0);
    // Drawings belong to the open note; a plain frame save leaves them out.
    if (context && noteOpen) paintStrokes(context, strokes);
    return new Promise((resolve) => {
      try {
        canvas.toBlob(resolve, "image/png");
      } catch {
        resolve(null);
      }
    });
  };

  const frameFileName = () => {
    const baseName = (label.split(/[\\/]/).pop() ?? "").replace(/\.[^.]+$/, "") || "video";
    return `${baseName}-frame${frame}.png`;
  };

  const saveFrame = () => {
    void captureFrame().then((blob) => {
      setCaptureFailed(blob === null);
      if (!blob) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = frameFileName();
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    });
  };

  const openNote = () => {
    videoRef.current?.pause();
    setNoteStatus(null);
    setStrokes([]);
    lastEdit.current = "stroke";
    setNoteOpen(true);
  };

  // A note joins the reply as the same inline chip a Browser panel annotation makes, with the
  // frame (and any drawing) as its screenshot.
  const addNote = async (note: string, attachFrame: boolean) => {
    if (!composer?.current || !threadRef) return setNoteStatus("failed");
    const noteFrame = frame;
    const noteTime = formatAnalyzerTime(videoRef.current?.currentTime ?? time);
    const drawn = strokes;
    setNoteOpen(false);
    popupRef.current?.focus();
    const id = randomUUID();
    const blob = attachFrame ? await captureFrame() : null;
    const size = videoSize ?? { width: 0, height: 0 };
    addPreviewAnnotation(threadRef, {
      id,
      pageUrl: label,
      pageTitle: gt`${{ label }}, frame ${{ frame: noteFrame }} at ${{ time: noteTime }}`,
      comment: note.trim(),
      elements: [],
      regions: [],
      strokes: drawn.map((stroke, index) => ({
        id: `${id}-stroke-${index}`,
        color: stroke.color,
        width: stroke.width,
        // Only the count reaches the prompt; the lines themselves are in the screenshot.
        points: [],
        bounds: strokeBounds(stroke),
      })),
      styleChanges: [],
      screenshot: blob
        ? { dataUrl: "", ...size, cropRect: { x: 0, y: 0, ...size } }
        : null,
      createdAt: new Date().toISOString(),
    });
    if (blob) {
      const file = new File([blob], `preview-annotation-${id}.png`, { type: "image/png" });
      await readComposerImageBytes(file);
      addImage(threadRef, {
        type: "image",
        id,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        previewUrl: URL.createObjectURL(file),
        file,
      });
    }
    popupRef.current?.focus();
    setStrokes([]);
    setNoteStatus(attachFrame && !blob ? "text-only" : "added");
    setTimeout(() => setNoteStatus(null), 4000);
  };

  const close = () => onClose(videoRef.current?.currentTime ?? time);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      noteOpen &&
      strokes.length > 0 &&
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "z" &&
      (!(event.target instanceof HTMLTextAreaElement) || lastEdit.current === "stroke")
    ) {
      event.preventDefault();
      setStrokes(strokes.slice(0, -1));
      return;
    }
    if (
      event.target instanceof HTMLSelectElement ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement
    )
      return;
    // Ctrl, Alt and Meta combinations belong to the browser and the OS (Ctrl+S, Ctrl+A, ...).
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    // A keyboard-focused button keeps Space and Enter; after a click, Space still plays.
    if (
      (event.key === " " || event.key === "Enter") &&
      target instanceof HTMLButtonElement &&
      target.matches(":focus-visible")
    ) {
      return;
    }
    // The open shortcuts list keeps the keys that scroll it; every other shortcut still works.
    if (target?.closest("[data-analyzer-shortcuts]") && LIST_SCROLL_KEYS.has(event.key)) return;
    const step = event.shiftKey ? 10 : 1;
    const handled = (() => {
      switch (event.key) {
        case " ":
        case "k":
        case "K":
          togglePlay();
          return true;
        case "ArrowRight":
        case ".":
          stepFrames(step);
          return true;
        case "ArrowLeft":
        case ",":
          stepFrames(-step);
          return true;
        case "Home":
          seekTo(loop.a ?? 0);
          return true;
        case "End":
          seekTo(loop.b ?? duration);
          return true;
        case "[":
          changeSpeed(-1);
          return true;
        case "]":
          changeSpeed(1);
          return true;
        case "a":
        case "A":
          markLoop("a");
          return true;
        case "b":
        case "B":
          markLoop("b");
          return true;
        case "l":
        case "L":
          setLoop(NO_LOOP);
          return true;
        case "0":
        case "z":
        case "Z":
          setView({ zoom: 1, x: 0, y: 0 });
          return true;
        case "p":
        case "P":
          setSharp((current) => !current);
          return true;
        case "s":
        case "S":
          saveFrame();
          return true;
        case "m":
        case "M":
          toggleMute();
          return true;
        case "n":
        case "N":
          if (composer?.current && threadRef) openNote();
          return true;
        case "?":
          setShortcutsOpen((current) => !current);
          return true;
        default:
          return false;
      }
    })();
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || view.zoom <= 1) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.moved && Math.hypot(dx, dy) < 3) return;
    drag.current = { x: event.clientX, y: event.clientY, moved: true };
    setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
  };
  const onPointerUp = () => {
    if (drag.current && !drag.current.moved) togglePlay();
    drag.current = null;
  };

  const stageStyle = {
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
    imageRendering: sharp ? ("pixelated" as const) : undefined,
  };

  const loopActive = loop.a !== null || loop.b !== null;
  const loopLeft = loop.a !== null && duration > 0 ? (loop.a / duration) * 100 : 0;
  const loopRight = loop.b !== null && duration > 0 ? (loop.b / duration) * 100 : 100;

  // A Base UI dialog, so it nests inside the media dialog's focus trap instead of fighting it.
  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        // The dialog owns Escape, so the shortcuts overlay closes here before the analyzer does.
        if (noteOpen && eventDetails.reason === "escape-key") {
          eventDetails.cancel();
          setNoteOpen(false);
          popupRef.current?.focus();
          return;
        }
        if (shortcutsOpen && eventDetails.reason === "escape-key") {
          eventDetails.cancel();
          setShortcutsOpen(false);
          return;
        }
        close();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Popup
          ref={popupRef}
          data-slot="dialog-popup"
          aria-label={gt`Video analyzer`}
          // Focus the stage, not the first button, so Space plays instead of pressing Close.
          initialFocus={popupRef}
          onKeyDown={onKeyDown}
          className="fixed inset-0 z-[200] flex flex-col bg-black text-white outline-none"
        >
          <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-white/70">
            <span className="min-w-0 truncate font-medium text-white">{label}</span>
            <Button
              size="sm"
              variant="media-control"
              aria-label={gt`Keyboard shortcuts`}
              aria-expanded={shortcutsOpen}
              data-pressed={shortcutsOpen ? "" : undefined}
              title={gt`Keyboard shortcuts (?)`}
              className="ml-auto shrink-0"
              onClick={() => setShortcutsOpen((current) => !current)}
            >
              <KeyboardIcon />
              <span className="hidden sm:inline">{gt`Shortcuts`}</span>
              <kbd className="font-mono text-white/60">?</kbd>
            </Button>
            <Button
              size="icon-sm"
              variant="media-control"
              aria-label={gt`Close video analyzer`}
              className="shrink-0"
              onClick={close}
            >
              <XIcon />
            </Button>
          </div>
          <div
            className={cn(
              "relative min-h-0 flex-1 touch-none overflow-hidden",
              view.zoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
            )}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => {
              drag.current = null;
            }}
            onDoubleClick={() => setView({ zoom: 1, x: 0, y: 0 })}
          >
            <video
              key={corsLoad ? "cors" : "plain"}
              ref={attachVideo}
              src={src}
              crossOrigin={corsLoad ? "anonymous" : undefined}
              onError={() => {
                if (corsLoad) setCorsLoad(false);
              }}
              aria-label={label}
              autoPlay={startPlaying}
              playsInline
              preload="auto"
              className="absolute inset-0 size-full object-contain"
              style={stageStyle}
              onLoadedMetadata={(event) => {
                const video = event.currentTarget;
                setDuration(video.duration);
                setVideoSize({ width: video.videoWidth, height: video.videoHeight });
                video.playbackRate = speed;
                applyAudio(video);
                if (startTime > 0) video.currentTime = startTime;
              }}
              onDurationChange={(event) => setDuration(event.currentTarget.duration)}
              onSeeked={(event) => setTime(event.currentTarget.currentTime)}
              onTimeUpdate={(event) => {
                const video = event.currentTarget;
                if (typeof video.requestVideoFrameCallback !== "function") {
                  setTime(video.currentTime);
                  applyLoop(video, video.currentTime);
                }
              }}
              onPlay={() => setPaused(false)}
              onPause={() => setPaused(true)}
              onEnded={(event) => {
                if (loopActive) {
                  event.currentTarget.currentTime = loop.a ?? 0;
                  void event.currentTarget.play().catch(() => undefined);
                } else setPaused(true);
              }}
            />
            {noteOpen && videoSize && videoSize.width > 0 ? (
              <SketchCanvas
                width={videoSize.width}
                height={videoSize.height}
                color={penColor}
                strokes={strokes}
                style={stageStyle}
                onStroke={(stroke) => {
                  lastEdit.current = "stroke";
                  setStrokes((current) => [...current, stroke]);
                }}
              />
            ) : null}
          </div>
          {noteOpen ? (
            <AnalyzerNote
              heading={gt`Frame ${{ frame }} at ${{ time: formatAnalyzerTime(time) }}`}
              onSubmit={(note, attachFrame) => void addNote(note, attachFrame)}
              pen={{
                color: penColor,
                setColor: setPenColor,
                hasStrokes: strokes.length > 0,
                undo: () => setStrokes((current) => current.slice(0, -1)),
                clear: () => setStrokes([]),
                onType: () => {
                  lastEdit.current = "text";
                },
              }}
              onCancel={() => {
                setNoteOpen(false);
                popupRef.current?.focus();
              }}
            />
          ) : null}
          {shortcutsOpen ? (
            <AnalyzerShortcuts
              onDismiss={() => setShortcutsOpen(false)}
              returnFocus={() => popupRef.current?.focus()}
            />
          ) : null}
          <div className="flex flex-col gap-2 border-t border-white/10 bg-black px-3 pt-2 pb-3">
            <div className="relative flex h-5 items-center">
              {loopActive ? (
                <span
                  aria-hidden
                  className="pointer-events-none absolute h-1.5 rounded-full bg-warning/60"
                  style={{ left: `${loopLeft}%`, width: `${Math.max(loopRight - loopLeft, 0)}%` }}
                />
              ) : null}
              <input
                type="range"
                aria-label={gt`Position`}
                min={0}
                max={duration || 0}
                step={1 / fps}
                value={Math.min(time, duration || time)}
                onChange={(event) => seekTo(Number(event.currentTarget.value))}
                className="relative w-full accent-white"
              />
            </div>
            <div className="flex flex-wrap items-center gap-x-1 gap-y-2 text-xs">
              <Button
                size="icon-sm"
                variant="media-control"
                aria-label={gt`Back 10 frames`}
                title={gt`Back 10 frames (Shift+←)`}
                onClick={() => stepFrames(-10)}
              >
                <ChevronsLeftIcon />
              </Button>
              <Button
                size="icon-sm"
                variant="media-control"
                aria-label={gt`Previous frame`}
                title={gt`Previous frame (←)`}
                onClick={() => stepFrames(-1)}
              >
                <StepBackIcon />
              </Button>
              <Button
                size="icon-sm"
                variant="media-control"
                aria-label={paused ? gt`Play` : gt`Pause`}
                title={gt`Play or pause (Space)`}
                onClick={togglePlay}
              >
                {paused ? <PlayIcon /> : <PauseIcon />}
              </Button>
              <Button
                size="icon-sm"
                variant="media-control"
                aria-label={gt`Next frame`}
                title={gt`Next frame (→)`}
                onClick={() => stepFrames(1)}
              >
                <StepForwardIcon />
              </Button>
              <Button
                size="icon-sm"
                variant="media-control"
                aria-label={gt`Forward 10 frames`}
                title={gt`Forward 10 frames (Shift+→)`}
                onClick={() => stepFrames(10)}
              >
                <ChevronsRightIcon />
              </Button>
              <span className="ml-1 font-mono tabular-nums text-white">
                {formatAnalyzerTime(time)}
                <span className="text-white/50"> / {formatAnalyzerTime(duration)}</span>
              </span>
              <span className="ml-2 font-mono tabular-nums text-white/80">
                {gt`Frame ${{ frame }} / ${{ totalFrames }}`}
              </span>
              <span className="ml-auto flex flex-wrap items-center gap-1">
                <Button
                  size="icon-sm"
                  variant="media-control"
                  aria-label={muted ? gt`Unmute` : gt`Mute`}
                  title={gt`Mute or unmute (M)`}
                  aria-pressed={muted}
                  onClick={toggleMute}
                >
                  {muted || volume === 0 ? <VolumeXIcon /> : <Volume2Icon />}
                </Button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  aria-label={gt`Volume`}
                  onChange={(event) => setVolume(Number(event.currentTarget.value))}
                  className="mr-2 w-20 accent-white"
                />
                <label className="flex items-center gap-1 text-white/70">
                  {gt`Speed`}
                  <select
                    value={speed}
                    onChange={(event) => setRate(Number(event.currentTarget.value))}
                    className="rounded border border-white/15 bg-black px-1 py-0.5 text-white"
                  >
                    {SPEEDS.map((value) => (
                      <option key={value} value={value}>
                        {value}×
                      </option>
                    ))}
                  </select>
                </label>
                <label className="ml-1 flex items-center gap-1 text-white/70">
                  {gt`Frame rate`}
                  <select
                    value={chosenFps ?? "auto"}
                    onChange={(event) =>
                      setChosenFps(
                        event.currentTarget.value === "auto"
                          ? null
                          : Number(event.currentTarget.value),
                      )
                    }
                    className="rounded border border-white/15 bg-black px-1 py-0.5 text-white"
                  >
                    <option value="auto">
                      {detectedFps === null
                        ? gt`Auto (play to detect)`
                        : gt`Auto (${{ fps: detectedFps }})`}
                    </option>
                    {FRAME_RATES.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  size="sm"
                  variant="media-control"
                  title={gt`Set loop start (A)`}
                  onClick={() => markLoop("a")}
                >
                  A{loop.a !== null ? ` ${formatAnalyzerTime(loop.a)}` : ""}
                </Button>
                <Button
                  size="sm"
                  variant="media-control"
                  title={gt`Set loop end (B)`}
                  onClick={() => markLoop("b")}
                >
                  B{loop.b !== null ? ` ${formatAnalyzerTime(loop.b)}` : ""}
                </Button>
                <Button
                  size="icon-sm"
                  variant="media-control"
                  aria-label={gt`Clear loop`}
                  title={gt`Clear loop (L)`}
                  disabled={!loopActive}
                  data-pressed={loopActive ? "" : undefined}
                  onClick={() => setLoop(NO_LOOP)}
                >
                  <RepeatIcon />
                </Button>
                <Button
                  size="sm"
                  variant="media-control"
                  title={gt`Reset zoom (Z). Scroll to zoom, drag to pan.`}
                  onClick={() => setView({ zoom: 1, x: 0, y: 0 })}
                >
                  <span className="font-mono tabular-nums">{Math.round(view.zoom * 100)}%</span>
                </Button>
                <Button
                  size="icon-sm"
                  variant="media-control"
                  aria-label={gt`Sharp pixels`}
                  aria-pressed={sharp}
                  title={gt`Sharp pixels when zoomed (P)`}
                  data-pressed={sharp ? "" : undefined}
                  onClick={() => setSharp((current) => !current)}
                >
                  <Grid3x3Icon />
                </Button>
                <Button
                  size="icon-sm"
                  variant="media-control"
                  aria-label={gt`Save frame as PNG`}
                  title={
                    captureFailed ? gt`This video can't be captured` : gt`Save frame as PNG (S)`
                  }
                  onClick={saveFrame}
                >
                  <ImageDownIcon />
                </Button>
                {composer?.current && threadRef ? (
                  <Button
                    size="sm"
                    variant="media-control"
                    title={gt`Add a note about this frame to your reply (N)`}
                    data-pressed={noteOpen ? "" : undefined}
                    onClick={openNote}
                  >
                    <MessageSquarePlusIcon />
                    {gt`Note`}
                  </Button>
                ) : null}
                {noteStatus ? (
                  <span role="status" className="text-white/70">
                    {noteStatus === "added"
                      ? gt`Added to your reply`
                      : noteStatus === "text-only"
                        ? gt`Added to your reply without the image`
                        : gt`Could not add to the reply box`}
                  </span>
                ) : null}
              </span>
            </div>
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function AnalyzerShortcuts({
  onDismiss,
  returnFocus,
}: {
  onDismiss: () => void;
  returnFocus: () => void;
}) {
  const gt = useGT();
  const keys: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
    [[gt`Space`, "K"], gt`Play or pause`],
    [["→", "."], gt`Next frame`],
    [["←", ","], gt`Previous frame`],
    [[gt`Shift`], gt`With a frame key, move 10 frames`],
    [[gt`Home`, gt`End`], gt`Jump to the start or end (of the loop, if set)`],
    [["[", "]"], gt`Slower or faster`],
    [["A", "B"], gt`Set the loop start or end`],
    [["L"], gt`Clear loop`],
    [["Z", "0"], gt`Reset zoom`],
    [["P"], gt`Sharp pixels when zoomed`],
    [["S"], gt`Save frame as PNG`],
    [["M"], gt`Mute or unmute`],
    [["N"], gt`Add a note about this frame to your reply`],
    [["Ctrl", "Z"], gt`Undo last line`],
    [["?"], gt`Show or hide shortcuts`],
    [[gt`Esc`], gt`Close shortcuts, then the analyzer`],
  ];
  const mouse: ReadonlyArray<readonly [string, string]> = [
    [gt`Scroll`, gt`Zoom at the cursor`],
    [gt`Drag`, gt`Pan when zoomed`],
    [gt`Click`, gt`Play or pause`],
    [gt`Double-click`, gt`Reset zoom`],
  ];
  // Focus the list so arrow keys scroll it, and hand focus back so analyzer keys work after.
  const focusList = (section: HTMLElement) => {
    section.focus();
    return () => {
      if (section.contains(document.activeElement)) returnFocus();
    };
  };
  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-black/70 p-4"
      onClick={onDismiss}
    >
      <section
        ref={focusList}
        tabIndex={0}
        data-analyzer-shortcuts
        aria-label={gt`Keyboard shortcuts`}
        className="max-h-full w-full max-w-md overflow-y-auto rounded-lg border border-white/15 bg-black/90 p-4 text-sm shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 className="mb-3 font-medium text-white">{gt`Keyboard shortcuts`}</h2>
        <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5">
          {keys.map(([combo, action]) => (
            <ShortcutRow key={action} keys={combo} action={action} />
          ))}
          <dt className="col-span-2 mt-3 text-xs font-medium text-white/60">{gt`Mouse`}</dt>
          {mouse.map(([input, action]) => (
            <ShortcutRow key={input} keys={[input]} action={action} />
          ))}
        </dl>
      </section>
    </div>
  );
}

function ShortcutRow({ keys, action }: { keys: ReadonlyArray<string>; action: string }) {
  return (
    <>
      <dt className="flex gap-1">
        {keys.map((key) => (
          <kbd
            key={key}
            className="min-w-6 rounded border border-white/20 bg-white/10 px-1.5 text-center font-mono text-xs text-white"
          >
            {key}
          </kbd>
        ))}
      </dt>
      <dd className="text-white/75">{action}</dd>
    </>
  );
}

function AnalyzerNote({
  heading,
  pen,
  onSubmit,
  onCancel,
}: {
  heading: string;
  pen: {
    color: string;
    setColor: (color: string) => void;
    hasStrokes: boolean;
    undo: () => void;
    onType: () => void;
    clear: () => void;
  };
  onSubmit: (note: string, attachFrame: boolean) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [note, setNote] = useState("");
  const [attachFrame, setAttachFrame] = useState(true);
  return (
    <form
      className="absolute right-3 bottom-24 z-10 flex w-[min(24rem,calc(100%-1.5rem))] flex-col gap-2 rounded-lg border border-white/15 bg-black/90 p-3 text-sm shadow-lg"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(note, attachFrame);
      }}
    >
      <span className="font-mono text-xs tabular-nums text-white/70">{heading}</span>
      <span className="flex items-center gap-1.5 text-xs text-white/70">
        {SKETCH_COLORS.map((color, index) => (
          <button
            key={color}
            type="button"
            aria-label={gt`Pen color ${{ number: index + 1 }}`}
            aria-pressed={pen.color === color}
            onClick={() => pen.setColor(color)}
            className={cn(
              "size-5 rounded-full border-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60",
              pen.color === color ? "border-white" : "border-transparent",
            )}
            style={{ backgroundColor: color }}
          />
        ))}
        <span className="min-w-0 flex-1 truncate">{gt`Draw on the frame to mark it`}</span>
        <Button
          size="icon-xs"
          variant="media-control"
          type="button"
          disabled={!pen.hasStrokes}
          aria-label={gt`Undo last line`}
          title={gt`Undo last line`}
          onClick={pen.undo}
        >
          <Undo2Icon />
        </Button>
        <Button
          size="icon-xs"
          variant="media-control"
          type="button"
          disabled={!pen.hasStrokes}
          aria-label={gt`Clear drawing`}
          title={gt`Clear drawing`}
          onClick={pen.clear}
        >
          <Trash2Icon />
        </Button>
      </span>
      <textarea
        ref={(element) => element?.focus()}
        value={note}
        rows={3}
        aria-label={gt`Note`}
        placeholder={gt`What do you see on this frame?`}
        onChange={(event) => {
          pen.onType();
          setNote(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSubmit(note, attachFrame);
          }
        }}
        className="resize-none rounded border border-white/15 bg-black px-2 py-1.5 text-white outline-none placeholder:text-white/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60"
      />
      <span className="flex flex-wrap items-center gap-2 text-xs text-white/70">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={attachFrame}
            onChange={(event) => setAttachFrame(event.currentTarget.checked)}
            className="accent-white"
          />
          {gt`Attach the frame image`}
        </label>
        <span className="ml-auto flex gap-1">
          <Button size="sm" variant="media-control" type="button" onClick={onCancel}>
            {gt`Cancel`}
          </Button>
          <Button size="sm" variant="media-close" type="submit">
            {gt`Add to reply`}
          </Button>
        </span>
      </span>
    </form>
  );
}
