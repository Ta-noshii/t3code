import * as NodeZlib from "node:zlib";
import { expect, it } from "vite-plus/test";

import { encodeSnapShotPng } from "./snapShotPng.ts";

function decodeRgb(png: Buffer, width: number, height: number): Array<Array<number>> {
  const data: Array<Buffer> = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const body = png.subarray(offset + 4, offset + 8 + length);
    expect(png.readUInt32BE(offset + 8 + length)).toBe(NodeZlib.crc32(body));
    if (body.toString("latin1", 0, 4) === "IDAT") data.push(body.subarray(4));
    offset += length + 12;
  }
  const rows = NodeZlib.inflateSync(Buffer.concat(data));
  const stride = width * 3;
  const decoded: Array<Array<number>> = [];
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const above = rows[start] === 2 ? decoded[y - 1]! : undefined;
    decoded.push(
      [...rows.subarray(start + 1, start + 1 + stride)].map(
        (value, index) => (value + (above?.[index] ?? 0)) & 255,
      ),
    );
  }
  return decoded;
}

const rgba = (...pixels: ReadonlyArray<readonly [number, number, number]>) =>
  Buffer.from(pixels.flatMap(([red, green, blue]) => [red, green, blue, 255]));

it("keeps every pixel of a capture that fits", () => {
  const pixels = rgba([1, 2, 3], [250, 0, 9], [0, 200, 4], [7, 8, 255]);
  const { png, ...size } = encodeSnapShotPng(
    { pixels, width: 2, height: 2 },
    { width: 2_560, height: 1_600 },
  );

  expect(size).toEqual({ width: 2, height: 2 });
  expect(decodeRgb(png, 2, 2)).toEqual([
    [1, 2, 3, 250, 0, 9],
    [0, 200, 4, 7, 8, 255],
  ]);
});

it("averages a larger capture down and keeps its proportions", () => {
  const pixels = rgba([0, 0, 0], [30, 60, 90], [60, 120, 180]);
  const { png, ...size } = encodeSnapShotPng(
    { pixels, width: 3, height: 1 },
    { width: 2, height: 1 },
  );

  expect(size).toEqual({ width: 2, height: 1 });
  // Each target pixel covers one and a half source pixels.
  expect(decodeRgb(png, 2, 1)).toEqual([[10, 20, 30, 50, 100, 150]]);
});
