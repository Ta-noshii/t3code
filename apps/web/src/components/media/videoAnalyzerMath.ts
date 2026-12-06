const COMMON_FRAME_RATES = [
  23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 144, 165, 240,
];

/**
 * The frame showing at `time`. Decoders report a frame's timestamp rounded to the container's
 * timebase (frame 95 at 30 fps comes back as 3.166, not 3.1667), so allow a twentieth of a frame.
 */
export function analyzerFrameIndex(time: number, fps: number): number {
  return Math.max(0, Math.floor(time * fps + 0.05));
}

/** A seek target just inside frame `index`, so the decoder can't land on the one before. */
export function analyzerFrameTime(index: number, fps: number): number {
  return Math.max(0, index) / fps + 0.001;
}

/** The frame rate for a source frame interval, snapped to the nearest standard rate within 1%. */
/**
 * The source frame interval from gaps between consecutive presented frames. Timestamps are
 * rounded to the timebase (30 fps arrives as 33 and 34 ms gaps) and dropped frames show up as
 * double gaps, so average the gaps near the shortest one.
 */
export function frameIntervalFromGaps(gaps: readonly number[]): number {
  const shortest = Math.min(...gaps);
  const single = gaps.filter((gap) => gap < shortest * 1.5);
  return single.reduce((sum, gap) => sum + gap, 0) / single.length;
}

export function frameRateFromInterval(interval: number): number {
  const raw = 1 / interval;
  const nearest = COMMON_FRAME_RATES.reduce((best, rate) =>
    Math.abs(rate - raw) < Math.abs(best - raw) ? rate : best,
  );
  return Math.abs(nearest - raw) / nearest < 0.01 ? nearest : Math.round(raw * 100) / 100;
}

export function formatAnalyzerTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalMs = Math.floor(safe * 1000);
  const ms = String(totalMs % 1000).padStart(3, "0");
  const s = Math.floor(totalMs / 1000);
  const ss = String(s % 60).padStart(2, "0");
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m).padStart(2, "0")}:${ss}.${ms}`;
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${ss}.${ms}`;
}

export interface AnalyzerView {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
}

/**
 * Zoom by `factor` keeping the point under the cursor still. The cursor is given relative
 * to the stage centre, which is the transform origin. Zoom 1 always recentres.
 */
export function zoomAround(
  view: AnalyzerView,
  factor: number,
  cursor: { readonly x: number; readonly y: number; readonly maxZoom: number },
): AnalyzerView {
  const zoom = Math.min(Math.max(view.zoom * factor, 1), cursor.maxZoom);
  if (zoom === 1) return { zoom: 1, x: 0, y: 0 };
  const scale = zoom / view.zoom;
  return {
    zoom,
    x: cursor.x - (cursor.x - view.x) * scale,
    y: cursor.y - (cursor.y - view.y) * scale,
  };
}
