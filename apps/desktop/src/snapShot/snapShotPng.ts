import * as NodeZlib from "node:zlib";

type RgbaImage = { readonly pixels: Uint8Array; readonly width: number; readonly height: number };

type Coverage = { readonly first: number; readonly weights: ReadonlyArray<number> };

/** Which source pixels each target pixel covers, and how much of each. */
function coverage(from: number, to: number): ReadonlyArray<Coverage> {
  const step = from / to;
  return Array.from({ length: to }, (_, index) => {
    const start = index * step;
    const end = Math.min(from, start + step);
    const first = Math.floor(start);
    const weights: Array<number> = [];
    for (let source = first; source < end; source++) {
      weights.push((Math.min(end, source + 1) - Math.max(start, source)) / (end - start));
    }
    return { first, weights };
  });
}

/** Drops alpha, which screen pixels do not use, and averages down to the target size. */
function toRgb({ pixels, width, height }: RgbaImage, toWidth: number, toHeight: number): Buffer {
  const rgb = Buffer.allocUnsafe(toWidth * toHeight * 3);
  if (toWidth === width && toHeight === height) {
    for (let from = 0, to = 0; to < rgb.length; from += 4, to += 3) {
      rgb[to] = pixels[from]!;
      rgb[to + 1] = pixels[from + 1]!;
      rgb[to + 2] = pixels[from + 2]!;
    }
    return rgb;
  }
  const columns = coverage(width, toWidth);
  const row = new Float32Array(width * 3);
  let to = 0;
  for (const { first, weights } of coverage(height, toHeight)) {
    row.fill(0);
    for (let index = 0; index < weights.length; index++) {
      const weight = weights[index]!;
      let from = (first + index) * width * 4;
      for (let channel = 0; channel < row.length; channel += 3, from += 4) {
        row[channel]! += pixels[from]! * weight;
        row[channel + 1]! += pixels[from + 1]! * weight;
        row[channel + 2]! += pixels[from + 2]! * weight;
      }
    }
    for (const column of columns) {
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let index = 0; index < column.weights.length; index++) {
        const weight = column.weights[index]!;
        const from = (column.first + index) * 3;
        red += row[from]! * weight;
        green += row[from + 1]! * weight;
        blue += row[from + 2]! * weight;
      }
      rgb[to++] = red + 0.5;
      rgb[to++] = green + 0.5;
      rgb[to++] = blue + 0.5;
    }
  }
  return rgb;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(NodeZlib.crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/**
 * Shrinks a capture to fit `maxSize` and encodes it as a PNG. It favors speed over file size:
 * xa11y's own encoder needs about 3 s for a 2880x1800 window, where this needs a few 100 ms.
 */
export function encodeSnapShotPng(
  image: RgbaImage,
  maxSize: { readonly width: number; readonly height: number },
): { readonly width: number; readonly height: number; readonly png: Buffer } {
  const scale = Math.min(maxSize.width / image.width, maxSize.height / image.height, 1);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const rgb = toRgb(image, width, height);

  // Every row after the first stores its difference to the row above (PNG filter 2).
  const stride = width * 3;
  const rows = Buffer.allocUnsafe((stride + 1) * height);
  rows[0] = 0;
  rgb.copy(rows, 1, 0, stride);
  for (let from = stride, to = stride + 1; from < rgb.length;) {
    rows[to++] = 2;
    for (const end = from + stride; from < end; from++) {
      rows[to++] = rgb[from]! - rgb[from - stride]!;
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  return {
    width,
    height,
    png: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", NodeZlib.deflateSync(rows, { level: 1 })),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  };
}
