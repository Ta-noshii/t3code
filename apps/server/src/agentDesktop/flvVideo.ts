/**
 * ffmpeg's FLV muxer writes every encoded frame as soon as it exists, already in the length-prefixed
 * (AVCC) layout WebCodecs takes together with an `AVCDecoderConfigurationRecord`. A raw H.264
 * stream would instead hold each frame back until the next start code arrives.
 */
export type VideoChunk = {
  readonly type: "description" | "keyframe" | "delta";
  readonly payload: Uint8Array;
};

const FLV_HEADER_BYTES = 9;
const PREVIOUS_TAG_SIZE_BYTES = 4;
const TAG_HEADER_BYTES = 11;
const VIDEO_TAG = 9;
const CODEC_AVC = 7;
const FRAME_TYPE_KEY = 1;
const AVC_SEQUENCE_HEADER = 0;
const AVC_NALU = 1;
// A 1920-wide keyframe is a few hundred KB; a larger claim is corrupt framing.
const MAX_TAG_BYTES = 16 * 1024 * 1024;

export function makeFlvVideoParser() {
  let buffer = new Uint8Array(256 * 1024);
  let length = 0;
  let headerRead = false;
  return {
    /** The frames completed by `bytes`, or null once the framing is corrupt. */
    push(bytes: Uint8Array): ReadonlyArray<VideoChunk> | null {
      if (length + bytes.length > buffer.length) {
        let capacity = buffer.length;
        while (capacity < length + bytes.length) capacity *= 2;
        const grown = new Uint8Array(capacity);
        grown.set(buffer.subarray(0, length));
        buffer = grown;
      }
      buffer.set(bytes, length);
      length += bytes.length;
      const chunks: Array<VideoChunk> = [];
      let offset = 0;
      if (!headerRead) {
        if (length < FLV_HEADER_BYTES + PREVIOUS_TAG_SIZE_BYTES) return chunks;
        if (buffer[0] !== 0x46 || buffer[1] !== 0x4c || buffer[2] !== 0x56) {
          return null;
        }
        const view = new DataView(buffer.buffer, buffer.byteOffset, FLV_HEADER_BYTES);
        offset = view.getUint32(5, false) + PREVIOUS_TAG_SIZE_BYTES;
        headerRead = true;
      }
      while (length - offset >= TAG_HEADER_BYTES) {
        const type = buffer[offset]! & 0x1f;
        const size = (buffer[offset + 1]! << 16) | (buffer[offset + 2]! << 8) | buffer[offset + 3]!;
        if (size > MAX_TAG_BYTES) return null;
        const end = offset + TAG_HEADER_BYTES + size + PREVIOUS_TAG_SIZE_BYTES;
        if (length < end) break;
        const data = offset + TAG_HEADER_BYTES;
        if (type === VIDEO_TAG && size > 5 && (buffer[data]! & 0x0f) === CODEC_AVC) {
          const packetType = buffer[data + 1];
          const payload = buffer.slice(data + 5, data + size);
          if (packetType === AVC_SEQUENCE_HEADER) chunks.push({ type: "description", payload });
          else if (packetType === AVC_NALU && payload.length > 0) {
            const key = buffer[data]! >> 4 === FRAME_TYPE_KEY;
            chunks.push({ type: key ? "keyframe" : "delta", payload });
          }
        }
        offset = end;
      }
      if (offset > 0) {
        buffer.copyWithin(0, offset, length);
        length -= offset;
      }
      return chunks;
    },
  };
}

const AVCC_TAGS = { description: 1, keyframe: 2, delta: 3 } as const;

/** The device hub's AVCC framing (`AvccDemuxer` in client-runtime): u32 length, tag, payload. */
export function encodeAvccChunk(chunk: VideoChunk): Uint8Array {
  const framed = new Uint8Array(5 + chunk.payload.length);
  new DataView(framed.buffer).setUint32(0, 1 + chunk.payload.length, false);
  framed[4] = AVCC_TAGS[chunk.type];
  framed.set(chunk.payload, 5);
  return framed;
}
