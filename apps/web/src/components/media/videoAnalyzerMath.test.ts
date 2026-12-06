import { describe, expect, it } from "vite-plus/test";

import {
  analyzerFrameIndex,
  analyzerFrameTime,
  formatAnalyzerTime,
  frameIntervalFromGaps,
  frameRateFromInterval,
  zoomAround,
} from "./videoAnalyzerMath";

describe("videoAnalyzerMath", () => {
  it("names the frame a decoder timestamp belongs to, and seeks back into it", () => {
    expect(analyzerFrameIndex(3.166, 30)).toBe(95);
    expect(analyzerFrameIndex(95 / 30, 30)).toBe(95);
    expect(analyzerFrameIndex(analyzerFrameTime(95, 30), 30)).toBe(95);
    expect(analyzerFrameIndex(analyzerFrameTime(7, 29.97), 29.97)).toBe(7);
  });

  it("snaps a frame interval to the nearest standard rate", () => {
    expect(frameRateFromInterval(0.0333)).toBe(30);
    expect(frameRateFromInterval(1 / 29.97)).toBe(29.97);
    expect(frameRateFromInterval(1 / 60)).toBe(60);
    expect(frameRateFromInterval(1 / 12.5)).toBe(12.5);
  });

  it("reads the frame interval through timestamp rounding and dropped frames", () => {
    // 30 fps in a millisecond timebase, with one dropped frame.
    const rounded = [0.033, 0.033, 0.034, 0.033, 0.067, 0.033, 0.034, 0.033, 0.033, 0.034];
    expect(frameRateFromInterval(frameIntervalFromGaps(rounded))).toBe(30);
  });

  it("formats times to the millisecond", () => {
    expect(formatAnalyzerTime(3.1667)).toBe("00:03.166");
    expect(formatAnalyzerTime(3725.5)).toBe("1:02:05.500");
    expect(formatAnalyzerTime(Number.NaN)).toBe("00:00.000");
  });

  it("keeps the point under the cursor still while zooming", () => {
    const cursor = { x: 100, y: -50, maxZoom: 32 };
    const zoomed = zoomAround({ zoom: 1, x: 0, y: 0 }, 4, cursor);
    // The content point under the cursor, (cursor - pan) / zoom, is unchanged.
    expect((cursor.x - zoomed.x) / zoomed.zoom).toBeCloseTo(cursor.x);
    expect((cursor.y - zoomed.y) / zoomed.zoom).toBeCloseTo(cursor.y);
    expect(zoomAround(zoomed, 0.01, cursor)).toEqual({ zoom: 1, x: 0, y: 0 });
    expect(zoomAround(zoomed, 1000, cursor).zoom).toBe(32);
  });
});
