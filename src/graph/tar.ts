import { gunzipSync } from 'node:zlib';

export interface TarEntry {
  path: string;
  content: Buffer;
}

const BLOCK = 512;

function field(header: Buffer, start: number, length: number): string {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
}

function octal(header: Buffer, start: number, length: number): number {
  const text = field(header, start, length).trim();
  return text === '' ? 0 : Number.parseInt(text, 8);
}

/** `path=` from a pax extended header ("<len> key=value\n" records). */
function paxPath(data: Buffer): string | null {
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    if (record.startsWith('path=')) return record.slice(5);
    offset += length;
  }
  return null;
}

/**
 * Regular files of a gzipped tar archive (the format of GitHub's repository tarballs). `wanted`
 * filters by path before a file's bytes are copied. Decompression stops with a RangeError past
 * `maxBytes`, so an archive that inflates far beyond its stated size cannot exhaust memory.
 */
export function readTarGz(archive: Buffer, wanted: (path: string) => boolean, maxBytes: number): TarEntry[] {
  if (archive.length > maxBytes) throw new RangeError(`archive of ${archive.length} bytes is over the ${maxBytes}-byte limit`);
  const tar = gunzipSync(archive, { maxOutputLength: maxBytes });
  const entries: TarEntry[] = [];
  let offset = 0;
  let longPath: string | null = null;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x') {
      longPath = paxPath(data);
      continue;
    }
    if (type === 'L') {
      longPath = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'g') continue;
    const prefix = field(header, 345, 155);
    const name = longPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longPath = null;
    if (type !== '0' && type !== '\0') continue;
    if (wanted(name)) entries.push({ path: name, content: Buffer.from(data) });
  }
  return entries;
}
