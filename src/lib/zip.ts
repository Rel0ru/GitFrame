/**
 * Minimal store-only ZIP writer.
 *
 * Frames are already-compressed PNG/JPEG/WebP, so deflating them would burn
 * phone CPU for ~0% gain. Storing keeps the writer to a hundred lines with no
 * dependencies, and stays fast enough to run on the main thread between yields.
 *
 * The archive is assembled out of the frames' own blobs, never out of their
 * bytes: each frame is read once, for its checksum, and let go before the next.
 * Copying every frame into one array instead took several times the archive's
 * size in memory, which is what got the tab killed on large exports.
 */

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const VERSION = 20;
/** Fixed part of each record, before the file name. */
const LOCAL_BYTES = 30;
const CENTRAL_BYTES = 46;
const EOCD_BYTES = 22;

/** ZIP stores 32-bit sizes and offsets; an archive this big or bigger would need Zip64. */
export const MAX_ZIP_BYTES = 0xffffffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE) of `bytes`, returned as an unsigned 32-bit value. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode a Date into the DOS time/date pair ZIP headers use. */
export function toDosDateTime(date: Date): { time: number; date: number } {
  const year = date.getFullYear();
  // DOS epoch starts in 1980 and cannot represent anything earlier.
  const safeYear = year < 1980 ? 1980 : Math.min(year, 2107);
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const dosDate = ((safeYear - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time: time & 0xffff, date: dosDate & 0xffff };
}

/** Little-endian fields, as ZIP headers store them. */
function record(
  values: ReadonlyArray<readonly [size: 2 | 4, value: number]>,
  name: Uint8Array = new Uint8Array(0),
): Uint8Array<ArrayBuffer> {
  const size = values.reduce((sum, [width]) => sum + width, 0);
  const bytes = new Uint8Array(size + name.length);
  const view = new DataView(bytes.buffer);
  let cursor = 0;
  for (const [width, value] of values) {
    if (width === 2) view.setUint16(cursor, value & 0xffff, true);
    else view.setUint32(cursor, value >>> 0, true);
    cursor += width;
  }
  bytes.set(name, size);
  return bytes;
}

/**
 * Give a buffer's memory back now rather than at the next garbage collection,
 * which on Safari comes late enough for a large export's frames to pile up.
 * Moving the contents out to a buffer of no length is how to do that; browsers
 * from before `transfer` (Safari 17.4, Chrome 114) wait for the collection.
 */
function freeBuffer(buffer: ArrayBuffer & { transfer?(length: number): ArrayBuffer }): void {
  buffer.transfer?.(0);
}

/** How big an archive of these files comes out, headers included. */
export function zipSize(files: ReadonlyArray<{ readonly name: string; readonly size: number }>): number {
  const encoder = new TextEncoder();
  return files.reduce(
    (sum, file) => sum + LOCAL_BYTES + CENTRAL_BYTES + 2 * encoder.encode(file.name).length + file.size,
    EOCD_BYTES,
  );
}

/** Whether these files fit in one archive. */
export function fitsInZip(files: ReadonlyArray<{ readonly name: string; readonly size: number }>): boolean {
  return zipSize(files) < MAX_ZIP_BYTES;
}

/** Builds an archive one file at a time. */
export class ZipWriter {
  private readonly encoder = new TextEncoder();
  private readonly body: BlobPart[] = [];
  private readonly central: Uint8Array<ArrayBuffer>[] = [];
  private offset = 0;

  /** Add a file. Its bytes are read here, for the checksum, and not kept. */
  async add(name: string, file: Blob, modified: Date = new Date()): Promise<void> {
    const bytes = await file.arrayBuffer();
    const crc = crc32(new Uint8Array(bytes));
    freeBuffer(bytes);
    const nameBytes = this.encoder.encode(name);
    const { time, date } = toDosDateTime(modified);

    const local = record(
      [
        [4, LOCAL_SIG],
        [2, VERSION],
        [2, UTF8_FLAG],
        [2, 0],
        [2, time],
        [2, date],
        [4, crc],
        [4, file.size],
        [4, file.size],
        [2, nameBytes.length],
        [2, 0],
      ],
      nameBytes,
    );
    this.central.push(
      record(
        [
          [4, CENTRAL_SIG],
          [2, VERSION],
          [2, VERSION],
          [2, UTF8_FLAG],
          [2, 0],
          [2, time],
          [2, date],
          [4, crc],
          [4, file.size],
          [4, file.size],
          [2, nameBytes.length],
          [2, 0],
          [2, 0],
          [2, 0],
          [2, 0],
          [4, 0],
          [4, this.offset],
        ],
        nameBytes,
      ),
    );
    this.body.push(local, file);
    this.offset += local.length + file.size;
  }

  /** The finished archive: a blob that refers to the files' blobs rather than copying them. */
  finish(): Blob {
    const centralBytes = this.central.reduce((sum, entry) => sum + entry.length, 0);
    if (this.offset + centralBytes + EOCD_BYTES >= MAX_ZIP_BYTES) {
      throw new RangeError('Too big for one ZIP file (4 GB at most)');
    }
    const end = record([
      [4, EOCD_SIG],
      [2, 0],
      [2, 0],
      [2, this.central.length],
      [2, this.central.length],
      [4, centralBytes],
      [4, this.offset],
      [2, 0],
    ]);
    return new Blob([...this.body, ...this.central, end], { type: 'application/zip' });
  }
}
