/** A small ZIP reader and writer. Sizes are checked while unpacking, not trusted from the archive. */

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c;
});
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (c >>> 8) ^ TABLE[(c ^ byte) & 0xff];
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipFile {
  path: string;
  data: Uint8Array;
}

/** Files are stored without compression, which every reader understands. */
export function writeZip(files: { path: string; data: Uint8Array | string }[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.path);
    const data = typeof file.data === "string" ? encoder.encode(file.data) : file.data;
    // Version, UTF-8 names, stored, 1 January 1980, checksum and sizes.
    const shared = new Uint8Array(26);
    const view = new DataView(shared.buffer);
    view.setUint16(0, 20, true);
    view.setUint16(2, 0x0800, true);
    view.setUint16(8, 0x21, true);
    view.setUint32(10, crc32(data), true);
    view.setUint32(14, data.length, true);
    view.setUint32(18, data.length, true);
    view.setUint16(22, name.length, true);

    const entry = new Uint8Array(46);
    const entryView = new DataView(entry.buffer);
    entryView.setUint32(0, 0x02014b50, true);
    entryView.setUint16(4, 20, true);
    entry.set(shared, 6);
    entryView.setUint32(42, offset, true);
    central.push(entry, name);

    const head = new Uint8Array(30);
    new DataView(head.buffer).setUint32(0, 0x04034b50, true);
    head.set(shared, 4);
    chunks.push(head, name, data);
    offset += head.length + name.length + data.length;
  }
  const size = central.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, files.length, true);
  view.setUint16(10, files.length, true);
  view.setUint32(12, size, true);
  view.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + end.length);
  let at = 0;
  for (const part of [...chunks, ...central, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export interface ZipLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
}

export class ZipError extends Error {}

async function inflate(data: Uint8Array, max: number): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read().catch(() => {
      throw new ZipError("The zip file is damaged.");
    });
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new ZipError("A file in the zip is too large.");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Unpacks the files `want` accepts. Links, encrypted entries, and any path that
 * leaves the archive make the whole file refused, wanted or not.
 */
export async function readZip(
  bytes: Uint8Array,
  limits: ZipLimits,
  want: (path: string) => boolean = () => true,
): Promise<ZipFile[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const damaged = () => new ZipError("The zip file is damaged.");
  let end = bytes.length - 22;
  const floor = Math.max(0, end - 0xffff);
  while (end >= floor && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < floor || end < 0) throw new ZipError("That is not a zip file.");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count > 2000) throw new ZipError("The zip holds too many files.");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const out: ZipFile[] = [];
  let total = 0;
  try {
    for (let index = 0; index < count; index++) {
      if (view.getUint32(at, true) !== 0x02014b50) throw damaged();
      const flags = view.getUint16(at + 8, true);
      const method = view.getUint16(at + 10, true);
      const crc = view.getUint32(at + 16, true);
      const packed = view.getUint32(at + 20, true);
      const nameLength = view.getUint16(at + 28, true);
      const mode = view.getUint32(at + 38, true) >>> 16;
      const local = view.getUint32(at + 42, true);
      const path = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
      at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);

      const folder = path.endsWith("/");
      const parts = (folder ? path.slice(0, -1) : path).split("/");
      if (/[\\:\0]/.test(path) || parts.some((part) => part === "" || part === "." || part === "..")) {
        throw new ZipError("The zip has a file path that is not allowed.");
      }
      if ((mode & 0o170000) === 0o120000) throw new ZipError("The zip has a link in it, which is not allowed.");
      if (flags & 1) throw new ZipError("The zip is encrypted.");
      if (folder || !want(path)) continue;
      if (out.length >= limits.files) throw new ZipError(`The zip holds more than ${limits.files} files.`);
      if (view.getUint32(local, true) !== 0x04034b50) throw damaged();
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      if (start + packed > bytes.length) throw damaged();
      const raw = bytes.subarray(start, start + packed);
      const max = Math.min(limits.fileBytes, limits.totalBytes - total);
      if (method === 0 && raw.length > max) throw new ZipError("A file in the zip is too large.");
      if (method !== 0 && method !== 8) throw new ZipError("The zip uses a compression that is not supported.");
      const data = method === 0 ? raw : await inflate(raw, max);
      if (crc32(data) !== crc) throw damaged();
      total += data.length;
      out.push({ path, data });
    }
  } catch (error) {
    if (error instanceof ZipError) throw error;
    // Offsets outside the file and names that are not UTF-8.
    throw damaged();
  }
  return out;
}
