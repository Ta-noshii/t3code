import { useLayoutEffect, useRef, type CSSProperties, type PointerEvent } from "react";

export type SketchPoint = readonly [x: number, y: number];
export interface SketchStroke {
  readonly color: string;
  readonly width: number;
  readonly points: readonly SketchPoint[];
}

export const SKETCH_COLORS = ["#ef4444", "#facc15", "#22c55e", "#22d3ee", "#ffffff"] as const;

export function strokeBounds(stroke: SketchStroke) {
  const xs = stroke.points.map(([x]) => x);
  const ys = stroke.points.map(([, y]) => y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Draws strokes in video pixel coordinates, so the same call serves the overlay and the PNG. */
export function paintStrokes(context: CanvasRenderingContext2D, strokes: readonly SketchStroke[]) {
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const stroke of strokes) {
    const [first, ...rest] = stroke.points;
    if (!first) continue;
    context.strokeStyle = stroke.color;
    context.lineWidth = stroke.width;
    context.beginPath();
    context.moveTo(first[0], first[1]);
    // A tap has one point; a zero-length segment with round caps draws a dot.
    for (const [x, y] of rest.length > 0 ? rest : [first]) context.lineTo(x, y);
    context.stroke();
  }
}

/**
 * Drawing layer over the analyzer's video. It shares the video's box, object-fit and transform,
 * so its pixels line up with the frame at any zoom.
 */
export function SketchCanvas({
  width,
  height,
  color,
  strokes,
  style,
  onStroke,
}: {
  readonly width: number;
  readonly height: number;
  readonly color: string;
  readonly strokes: readonly SketchStroke[];
  readonly style: CSSProperties;
  readonly onStroke: (stroke: SketchStroke) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const live = useRef<{ id: number; points: SketchPoint[] } | null>(null);
  const lineWidth = Math.max(3, Math.round(Math.max(width, height) / 300));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- repaints the canvas pixels, which React does not render, from the committed strokes
  useLayoutEffect(() => {
    const context = canvasRef.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, width, height);
    paintStrokes(context, strokes);
  }, [strokes, width, height]);

  const toVideoPoint = (event: PointerEvent<HTMLCanvasElement>): SketchPoint => {
    const box = event.currentTarget.getBoundingClientRect();
    const scale = Math.min(box.width / width, box.height / height);
    const left = box.left + (box.width - width * scale) / 2;
    const top = box.top + (box.height - height * scale) / 2;
    return [(event.clientX - left) / scale, (event.clientY - top) / scale];
  };

  const paintLive = () => {
    const context = canvasRef.current?.getContext("2d");
    if (context && live.current) {
      paintStrokes(context, [{ color, width: lineWidth, points: live.current.points }]);
    }
  };

  const finish = () => {
    const stroke = live.current;
    live.current = null;
    if (stroke) onStroke({ color, width: lineWidth, points: stroke.points });
  };

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      className="absolute inset-0 size-full cursor-crosshair touch-none object-contain"
      style={style}
      // The analyzer's stage pans and toggles playback on pointer input; drawing owns it here.
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        live.current = { id: event.pointerId, points: [toVideoPoint(event)] };
        paintLive();
      }}
      onPointerMove={(event) => {
        event.stopPropagation();
        if (live.current?.id !== event.pointerId) return;
        live.current.points.push(toVideoPoint(event));
        paintLive();
      }}
      onPointerUp={(event) => {
        event.stopPropagation();
        finish();
      }}
      onPointerCancel={finish}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    />
  );
}
