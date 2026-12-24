/**
 * A small PNG codec for the visual comparison, built on Node's own `zlib`.
 *
 * Screenshots come from Firefox as non-interlaced 8-bit PNGs. Decode supports colour types 0 (grey),
 * 2 (RGB), 4 (grey + alpha) and 6 (RGBA), all five filter types, and multiple IDAT chunks. Encode writes
 * RGBA with filter 0 for the synthetic test images and the highlighted diff images.
 */
import { deflateSync, inflateSync } from 'node:zlib';

export interface DecodedPng {
  width: number;
  height: number;
  /** RGBA, four bytes per pixel, top to bottom. */
  rgba: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export function decodePng(input: Uint8Array): DecodedPng {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG file.');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  let sawEnd = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`Truncated PNG chunk ${type}.`);
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Invalid IHDR chunk.');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawEnd || !width || !height) throw new Error('PNG is missing IHDR or IEND.');
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${bitDepth}.`);
  if (interlace !== 0) throw new Error('Interlaced PNG files are not supported.');
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error(`Unsupported PNG colour type ${colorType}.`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (raw.length < expected) throw new Error('PNG image data is truncated.');
  const rgba = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  let read = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[read++]!;
    const row = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const value = raw[read++]!;
      const left = x >= channels ? row[x - channels]! : 0;
      const up = previous[x]!;
      const upLeft = x >= channels ? previous[x - channels]! : 0;
      let restored: number;
      if (filter === 0) restored = value;
      else if (filter === 1) restored = value + left;
      else if (filter === 2) restored = value + up;
      else if (filter === 3) restored = value + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        restored = value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else throw new Error(`Unknown PNG filter ${filter} on row ${y}.`);
      row[x] = restored & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      const i = x * channels;
      if (channels === 4) {
        rgba[out] = row[i]!;
        rgba[out + 1] = row[i + 1]!;
        rgba[out + 2] = row[i + 2]!;
        rgba[out + 3] = row[i + 3]!;
      } else if (channels === 3) {
        rgba[out] = row[i]!;
        rgba[out + 1] = row[i + 1]!;
        rgba[out + 2] = row[i + 2]!;
        rgba[out + 3] = 255;
      } else if (channels === 1) {
        rgba[out] = row[i]!;
        rgba[out + 1] = row[i]!;
        rgba[out + 2] = row[i]!;
        rgba[out + 3] = 255;
      } else {
        rgba[out] = row[i]!;
        rgba[out + 1] = row[i]!;
        rgba[out + 2] = row[i]!;
        rgba[out + 3] = row[i + 1]!;
      }
    }
    previous = row;
  }
  return { width, height, rgba };
}

export type PngFilter = 0 | 1 | 2 | 3 | 4;

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  return pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
}

/** Encode RGBA pixels as an 8-bit RGBA PNG, optionally using one of the five row filters. */
export function encodePng(width: number, height: number, rgba: Uint8Array, filter: PngFilter = 0): Buffer {
  if (rgba.length !== width * height * 4) throw new Error('RGBA data length does not match the image dimensions.');
  if (![0, 1, 2, 3, 4].includes(filter)) throw new Error(`Unsupported PNG filter ${filter}.`);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const channels = 4;
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const out = y * (stride + 1);
    raw[out] = filter;
    for (let x = 0; x < stride; x++) {
      const value = row[x]!;
      const left = x >= channels ? row[x - channels]! : 0;
      const up = previous[x]!;
      const upLeft = x >= channels ? previous[x - channels]! : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) predictor = paeth(left, up, upLeft);
      raw[out + 1 + x] = (value - predictor) & 0xff;
    }
    previous = new Uint8Array(row);
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
