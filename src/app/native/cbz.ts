import { GalleryDetailResponse } from '../api';

/**
 * Minimal ZIP support for CBZ files (a CBZ is a ZIP of page images).
 *
 * Writing uses "stored" entries (no compression: page images are already
 * compressed), produced one entry at a time so a large comic never has to be held
 * in memory or sent to the native side in one piece. Reading also accepts
 * "deflated" entries, so CBZ files made by other apps open too.
 */

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
/** General purpose flag: file names are UTF-8. */
const UTF8_NAMES = 0x0800;
const STORED = 0;
const DEFLATED = 8;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface CentralRecord {
  name: Uint8Array;
  crc: number;
  size: number;
  offset: number;
}

/**
 * Builds a ZIP file piece by piece: `add()` returns the bytes for one entry (to be
 * appended to the file), `finish()` the closing directory.
 */
export class ZipWriter {
  private readonly records: CentralRecord[] = [];
  private offset = 0;
  private readonly time: number;
  private readonly date: number;

  constructor(now = new Date()) {
    this.time = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
    this.date = ((Math.max(now.getFullYear(), 1980) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  }

  add(fileName: string, data: Uint8Array): Uint8Array {
    const name = new TextEncoder().encode(fileName);
    const crc = crc32(data);
    const header = new Uint8Array(30 + name.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, LOCAL_HEADER, true);
    view.setUint16(4, 20, true); // version needed
    view.setUint16(6, UTF8_NAMES, true);
    view.setUint16(8, STORED, true);
    view.setUint16(10, this.time, true);
    view.setUint16(12, this.date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, 0, true);
    header.set(name, 30);
    this.records.push({ name, crc, size: data.length, offset: this.offset });
    this.offset += header.length + data.length;
    return concat([header, data]);
  }

  finish(): Uint8Array {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (const record of this.records) {
      const entry = new Uint8Array(46 + record.name.length);
      const view = new DataView(entry.buffer);
      view.setUint32(0, CENTRAL_HEADER, true);
      view.setUint16(4, 20, true); // version made by
      view.setUint16(6, 20, true); // version needed
      view.setUint16(8, UTF8_NAMES, true);
      view.setUint16(10, STORED, true);
      view.setUint16(12, this.time, true);
      view.setUint16(14, this.date, true);
      view.setUint32(16, record.crc, true);
      view.setUint32(20, record.size, true);
      view.setUint32(24, record.size, true);
      view.setUint16(28, record.name.length, true);
      view.setUint32(42, record.offset, true);
      entry.set(record.name, 46);
      parts.push(entry);
      size += entry.length;
    }
    const end = new Uint8Array(22);
    const view = new DataView(end.buffer);
    view.setUint32(0, END_OF_CENTRAL_DIRECTORY, true);
    view.setUint16(8, this.records.length, true);
    view.setUint16(10, this.records.length, true);
    view.setUint32(12, size, true);
    view.setUint32(16, this.offset, true);
    parts.push(end);
    return concat(parts);
  }
}

export interface ZipEntry {
  name: string;
  /** The entry's contents (decompressed if needed). */
  bytes(): Promise<Uint8Array>;
}

type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;
export const MAX_TRAILER = 22 + 0xffff;

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function directory(tail: Uint8Array, start: number) {
  const view = viewOf(tail);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) !== END_OF_CENTRAL_DIRECTORY || i + 22 + view.getUint16(i + 20, true) !== tail.length) continue;
    const count = view.getUint16(i + 10, true);
    const length = view.getUint32(i + 12, true);
    const offset = view.getUint32(i + 16, true);
    if (offset + length > start + i || count * 46 > length) throw new Error('Damaged ZIP directory');
    return { count, length, offset };
  }
  throw new Error('Not a ZIP file');
}

/** In-memory path for browsers and providers that cannot seek. */
export function readZip(zip: Uint8Array): ZipEntry[] {
  const start = Math.max(0, zip.length - MAX_TRAILER);
  const info = directory(zip.subarray(start), start);
  return entries(zip.subarray(info.offset, info.offset + info.length), info,
    async (offset, length) => zip.subarray(offset, offset + length));
}

/** Read the directory once, then seek directly to each requested page. */
export async function readZipRanges(size: number, read: ReadRange): Promise<ZipEntry[]> {
  const start = Math.max(0, size - MAX_TRAILER);
  const tail = await read(start, size - start);
  const info = directory(tail, start);
  const bytes = info.offset >= start
    ? tail.subarray(info.offset - start, info.offset - start + info.length)
    : await read(info.offset, info.length);
  return entries(bytes, info, read);
}

function entries(bytes: Uint8Array, info: ReturnType<typeof directory>, read: ReadRange): ZipEntry[] {
  const view = viewOf(bytes);
  const files: ZipEntry[] = [];
  const decoder = new TextDecoder();
  let position = 0;
  for (let i = 0; i < info.count; i++) {
    if (view.getUint32(position, true) !== CENTRAL_HEADER) throw new Error('Damaged ZIP file');
    const flags = view.getUint16(position + 8, true);
    const method = view.getUint16(position + 10, true);
    const compressedSize = view.getUint32(position + 20, true);
    const size = view.getUint32(position + 24, true);
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const offset = view.getUint32(position + 42, true);
    const name = decoder.decode(bytes.subarray(position + 46, position + 46 + nameLength));
    position += 46 + nameLength + extraLength + commentLength;
    if (position > bytes.length) throw new Error('Truncated ZIP directory');
    if (name.endsWith('/')) continue;
    files.push({
      name,
      bytes: async () => {
        if ((flags & 1) || (method !== STORED && method !== DEFLATED)) throw new Error('Unsupported ZIP entry');
        // One read for the header and payload in app-created archives. Other ZIP
        // writers may include a different extra field in the local header.
        const length = Math.min(info.offset - offset, 30 + nameLength + extraLength + compressedSize);
        if (length < 30 + compressedSize) throw new Error('Truncated ZIP entry');
        const block = await read(offset, length);
        const local = viewOf(block);
        if (local.getUint32(0, true) !== LOCAL_HEADER) throw new Error('Damaged ZIP file');
        const start = 30 + local.getUint16(26, true) + local.getUint16(28, true);
        if (offset + start + compressedSize > info.offset) throw new Error('Truncated ZIP entry');
        const data = start + compressedSize <= block.length
          ? block.subarray(start, start + compressedSize)
          : await read(offset + start, compressedSize);
        const result = method === STORED ? data : await inflate(data);
        if (result.length !== size) throw new Error('Invalid ZIP entry size');
        return result;
      },
    });
  }
  return files;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(data as BodyInit).body!.pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const LANGUAGE_CODES: Record<string, string> = { english: 'en', japanese: 'ja', chinese: 'zh' };

/**
 * ComicInfo.xml, the metadata file most comic readers understand (title, artists,
 * tags, page count), so the CBZ files also look right in other apps.
 */
export function comicInfoXml(gallery: GalleryDetailResponse): string {
  const names = (type: string) => gallery.tags.filter((tag) => tag.type === type).map((tag) => tag.name);
  const language = names('language').map((name) => LANGUAGE_CODES[name]).find(Boolean);
  const fields: [string, string | number | undefined][] = [
    ['Title', gallery.title.english || gallery.title.pretty],
    ['Series', gallery.title.pretty || undefined],
    ['Writer', names('artist').join(', ') || undefined],
    ['Penciller', names('artist').join(', ') || undefined],
    ['Publisher', names('group').join(', ') || undefined],
    ['Genre', names('parody').join(', ') || undefined],
    ['Tags', names('tag').join(', ') || undefined],
    ['Characters', names('character').join(', ') || undefined],
    ['Web', `https://nhentai.net/g/${gallery.id}/`],
    ['PageCount', gallery.pages.length],
    ['LanguageISO', language],
    ['Manga', 'YesAndRightToLeft'],
    ['AgeRating', 'Adults Only 18+'],
  ];
  const body = fields
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `  <${key}>${escapeXml(String(value))}</${key}>`)
    .join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>\n<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">\n${body}\n</ComicInfo>\n`;
}

function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]!);
}
