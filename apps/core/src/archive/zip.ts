import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export class ZipError extends Error {}

export interface ZipFileInput {
  name: string;
  data: Buffer | string;
}

interface CentralEntry {
  name: Buffer;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  time: number;
  date: number;
}

function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getUTCFullYear());
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

/**
 * Build a zip archive incrementally with Node's zlib. Each entry is compressed and yielded in turn,
 * and the central directory is written at the end, so the archive never has to be held in memory.
 */
export async function* zipArchive(
  entries: AsyncIterable<ZipFileInput>,
  opts: { now?: Date } = {},
): AsyncGenerator<Buffer> {
  const { time, date } = dosDateTime(opts.now ?? new Date());
  const central: CentralEntry[] = [];
  let offset = 0;

  for await (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    if (name.length === 0 || name.length > 0xffff) throw new ZipError('A file name in this export is invalid.');
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    if (data.length > 0xffffffff) throw new ZipError('This export is too large for a zip archive.');
    if (central.length >= 0xffff) throw new ZipError('This export has too many files for a zip archive.');
    const compressed = deflateRawSync(data, { level: 6 });
    if (offset > 0xffffffff - 30 - name.length || compressed.length > 0xffffffff - offset - 30 - name.length) {
      throw new ZipError('This export is too large for a zip archive.');
    }
    const crc = crc32(data) >>> 0;
    const localOffset = offset;
    const header = Buffer.alloc(30 + name.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28); // extra length
    name.copy(header, 30);
    yield header;
    if (compressed.length) yield compressed;
    offset += header.length + compressed.length;
    central.push({ name, crc, compressedSize: compressed.length, uncompressedSize: data.length, localOffset, time, date });
  }

  const centralOffset = offset;
  if (centralOffset > 0xffffffff) throw new ZipError('This export is too large for a zip archive.');
  const centralChunks: Buffer[] = [];
  for (const entry of central) {
    if (offset > 0xffffffff - 46 - entry.name.length) throw new ZipError('This export is too large for a zip archive.');
    const header = Buffer.alloc(46 + entry.name.length);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4); // version made by
    header.writeUInt16LE(20, 6); // version needed
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(entry.time, 12);
    header.writeUInt16LE(entry.date, 14);
    header.writeUInt32LE(entry.crc, 16);
    header.writeUInt32LE(entry.compressedSize, 20);
    header.writeUInt32LE(entry.uncompressedSize, 24);
    header.writeUInt16LE(entry.name.length, 28);
    header.writeUInt16LE(0, 30); // extra
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk
    header.writeUInt16LE(0, 36); // internal attrs
    header.writeUInt32LE(0, 38); // external attrs
    header.writeUInt32LE(entry.localOffset, 42);
    entry.name.copy(header, 46);
    centralChunks.push(header);
    offset += header.length;
  }
  if (centralChunks.length) yield Buffer.concat(centralChunks);
  const centralSize = offset - centralOffset;
  if (centralSize > 0xffffffff) throw new ZipError('This export is too large for a zip archive.');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  yield eocd;
}

export interface ZipReadLimits {
  maxZipBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

function safeEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 300 || name.includes('\\') || name.includes('\0')) return false;
  if (!SAFE_NAME.test(name)) return false;
  return !name.split('/').some(part => part === '.' || part === '..');
}

/** Read a small zip from untrusted input: bounded sizes, no traversal, no encryption or data descriptors. */
export function readZip(input: Buffer, limits: ZipReadLimits, opts: { skip?: (name: string) => boolean } = {}): Map<string, Buffer> {
  if (input.length > limits.maxZipBytes) {
    throw new ZipError(`This export is too large. The maximum archive size is ${Math.floor(limits.maxZipBytes / (1024 * 1024))} MB.`);
  }
  if (input.length < 22) throw new ZipError('This is not a valid export archive.');
  let eocd = -1;
  const earliest = Math.max(0, input.length - 22 - 0xffff);
  for (let pos = input.length - 22; pos >= earliest; pos--) {
    if (input.readUInt32LE(pos) !== 0x06054b50) continue;
    const commentLength = input.readUInt16LE(pos + 20);
    if (pos + 22 + commentLength === input.length) { eocd = pos; break; }
  }
  if (eocd < 0) throw new ZipError('This is not a valid export archive.');
  if (input.readUInt16LE(eocd + 4) !== 0 || input.readUInt16LE(eocd + 6) !== 0) {
    throw new ZipError('This is not a valid export archive.');
  }
  const diskEntries = input.readUInt16LE(eocd + 8);
  const totalEntries = input.readUInt16LE(eocd + 10);
  if (diskEntries !== totalEntries) throw new ZipError('This is not a valid export archive.');
  if (totalEntries > limits.maxEntries) throw new ZipError('This export has too many files to import.');
  const centralSize = input.readUInt32LE(eocd + 12);
  const centralOffset = input.readUInt32LE(eocd + 16);
  if (centralOffset + centralSize > eocd) throw new ZipError('This is not a valid export archive.');

  const files = new Map<string, Buffer>();
  const seenNames = new Set<string>();
  let pos = centralOffset;
  let totalUncompressed = 0;
  let actualTotal = 0;
  for (let index = 0; index < totalEntries; index++) {
    if (pos + 46 > eocd || input.readUInt32LE(pos) !== 0x02014b50) throw new ZipError('This is not a valid export archive.');
    const flags = input.readUInt16LE(pos + 8);
    const method = input.readUInt16LE(pos + 10);
    const crc = input.readUInt32LE(pos + 16);
    const compressedSize = input.readUInt32LE(pos + 20);
    const uncompressedSize = input.readUInt32LE(pos + 24);
    const nameLength = input.readUInt16LE(pos + 28);
    const extraLength = input.readUInt16LE(pos + 30);
    const commentLength = input.readUInt16LE(pos + 32);
    const diskStart = input.readUInt16LE(pos + 34);
    const localOffset = input.readUInt32LE(pos + 42);
    if (pos + 46 + nameLength + extraLength + commentLength > eocd) throw new ZipError('This is not a valid export archive.');
    if ((flags & 0x0009) !== 0 || diskStart !== 0) throw new ZipError('This export uses an unsupported zip feature.');
    if (method !== 0 && method !== 8) throw new ZipError('This export uses an unsupported zip feature.');
    const name = input.subarray(pos + 46, pos + 46 + nameLength).toString('utf8');
    if (!safeEntryName(name)) throw new ZipError('This export contains an unsafe file path.');
    if (seenNames.has(name)) throw new ZipError('This export contains duplicate file names.');
    seenNames.add(name);
    if (uncompressedSize > limits.maxEntryBytes) throw new ZipError('This export contains a file that is too large.');
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > limits.maxTotalBytes) throw new ZipError('This export is too large to unpack.');

    if (localOffset + 30 > input.length || input.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ZipError('This is not a valid export archive.');
    }
    const localFlags = input.readUInt16LE(localOffset + 6);
    const localMethod = input.readUInt16LE(localOffset + 8);
    const localNameLength = input.readUInt16LE(localOffset + 26);
    const localExtraLength = input.readUInt16LE(localOffset + 28);
    if ((localFlags & 0x0009) !== 0 || localMethod !== method) throw new ZipError('This is not a valid export archive.');
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > input.length) throw new ZipError('This is not a valid export archive.');
    const localName = input.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8');
    if (localName !== name) throw new ZipError('This is not a valid export archive.');
    if (opts.skip?.(name)) {
      pos += 46 + nameLength + extraLength + commentLength;
      continue;
    }
    const compressed = input.subarray(dataStart, dataStart + compressedSize);
    if (method === 8 && uncompressedSize >= 256 * 1024 && compressedSize > 0 && uncompressedSize / compressedSize > 100) {
      throw new ZipError('This export is too large to unpack.');
    }
    let data: Buffer;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw new ZipError('This is not a valid export archive.');
      data = Buffer.from(compressed);
    } else {
      const limit = Math.max(1, Math.min(uncompressedSize, limits.maxEntryBytes, limits.maxTotalBytes - actualTotal));
      try {
        data = inflateRawSync(compressed, { maxOutputLength: limit });
      } catch {
        throw new ZipError('This export contains an invalid or oversized file.');
      }
    }
    if (data.length !== uncompressedSize || (crc32(data) >>> 0) !== crc) {
      throw new ZipError('This export contains corrupt file data.');
    }
    actualTotal += data.length;
    if (actualTotal > limits.maxTotalBytes) throw new ZipError('This export is too large to unpack.');
    files.set(name, data);
    pos += 46 + nameLength + extraLength + commentLength;
  }
  if (pos !== centralOffset + centralSize) throw new ZipError('This is not a valid export archive.');
  if (totalUncompressed >= 1024 * 1024 && totalUncompressed > 100 * input.length) {
    throw new ZipError('This export is too large to unpack.');
  }
  return files;
}
