/**
 * Which codec a video file's picture is in, read from the file.
 *
 * MP4 and QuickTime files say so in the video track's sample description
 * (moov → trak → mdia → minf → stbl → `stsd`), WebM and Matroska files in the
 * track's CodecID (Segment → Tracks → TrackEntry). Both are nested elements
 * with a type and a size in front, so this hops from header to header and
 * reads a few hundred bytes, whatever the size of the file.
 */

import type { BlobLike } from './mp4.ts';

export interface VideoCodec {
  /** What people call it: "HEVC", "H.264", "ProRes 422 HQ". The file's own code where this knows no name. */
  readonly name: string;
  /**
   * The codec as the file writes it, profile and level included where it says:
   * the string browsers take (`hvc1.2.4.L123.b0`) for MP4 and QuickTime, the
   * CodecID (`V_VP9`) for WebM and Matroska.
   */
  readonly id: string;
}

const NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^avc[1-4]$|^V_MPEG4\/ISO\/AVC/, 'H.264'],
  [/^(hvc1|hev1)$|^V_MPEGH\/ISO\/HEVC/, 'HEVC'],
  [/^(dvh1|dvhe|dva1|dvav)$/, 'Dolby Vision'],
  [/^(vvc1|vvi1)$|^V_MPEGI\/ISO\/VVC/, 'VVC'],
  [/^(av01|V_AV1)$/, 'AV1'],
  [/^(vp09|V_VP9)$/, 'VP9'],
  [/^(vp08|V_VP8)$/, 'VP8'],
  [/^mp4v$|^V_MPEG4\/ISO\//, 'MPEG-4'],
  [/^apch$/, 'ProRes 422 HQ'],
  [/^apcn$/, 'ProRes 422'],
  [/^apcs$/, 'ProRes 422 LT'],
  [/^apco$/, 'ProRes 422 Proxy'],
  [/^ap4h$/, 'ProRes 4444'],
  [/^ap4x$/, 'ProRes 4444 XQ'],
  [/^(aprn|aprh)$/, 'ProRes RAW'],
  [/^(jpeg|mjpa|mjpb)$/, 'Motion JPEG'],
  [/^(s263|h263)$/, 'H.263'],
];

function named(code: string, id: string = code): VideoCodec {
  return { name: NAMES.find(([pattern]) => pattern.test(code))?.[1] ?? code, id };
}

/* ---------------------------------------------------------------- */
/* Walking a file's elements                                         */
/* ---------------------------------------------------------------- */

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Element extends Span {
  readonly type: string;
}

/** Reads the type and size at the front of `view`, for an element at `at` that has to end by `limit`. */
type HeaderReader = (view: DataView, at: number, limit: number) => Element | null;

/** Bytes that hold any element's type and size, in either family of formats. */
const HEADER_BYTES = 16;

async function read(file: BlobLike, start: number, end: number): Promise<DataView> {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

/** The elements of `type` directly inside `parent`, reading nothing but headers. */
async function* inside(file: BlobLike, parent: Span, type: string, header: HeaderReader): AsyncGenerator<Element> {
  let at = parent.start;
  while (at < parent.end) {
    const element = header(await read(file, at, Math.min(parent.end, at + HEADER_BYTES)), at, parent.end);
    if (!element) return;
    if (element.type === type) yield element;
    at = element.end;
  }
}

/** The first element at the end of `path`, or null. */
async function find(file: BlobLike, parent: Span, path: readonly string[], header: HeaderReader): Promise<Span | null> {
  let span: Span = parent;
  for (const type of path) {
    const next = await inside(file, span, type, header).next();
    if (next.done) return null;
    span = next.value;
  }
  return span;
}

const text = (view: DataView, at: number, length: number): string =>
  String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + at, length));

/* ---------------------------------------------------------------- */
/* MP4 and QuickTime                                                 */
/* ---------------------------------------------------------------- */

const boxHeader: HeaderReader = (view, at, limit) => {
  if (view.byteLength < 8) return null;
  let size = view.getUint32(0);
  let header = 8;
  if (size === 1 && view.byteLength >= 16) {
    size = Number(view.getBigUint64(8));
    header = 16;
  } else if (size === 0) {
    size = limit - at;
  }
  if (size < header || at + size > limit) return null;
  return { type: text(view, 4, 4), start: at + header, end: at + size };
};

/** The fixed part of a video sample entry, before the boxes inside it: 8 bytes all entries have, 70 of video. */
const VIDEO_ENTRY_BYTES = 78;

async function mp4Codec(file: BlobLike): Promise<VideoCodec | null> {
  const moov = await find(file, { start: 0, end: file.size }, ['moov'], boxHeader);
  if (!moov) return null;
  for await (const trak of inside(file, moov, 'trak', boxHeader)) {
    const hdlr = await find(file, trak, ['mdia', 'hdlr'], boxHeader);
    // The handler's type follows version and flags (4 bytes) and another code (4).
    if (!hdlr || text(await read(file, hdlr.start, hdlr.start + 12), 8, 4) !== 'vide') continue;
    const stsd = await find(file, trak, ['mdia', 'minf', 'stbl', 'stsd'], boxHeader);
    if (!stsd) continue;
    // Version and flags, then how many descriptions there are; the first is the one that matters.
    const at = stsd.start + 8;
    const entry = boxHeader(await read(file, at, Math.min(stsd.end, at + HEADER_BYTES)), at, stsd.end);
    if (!entry) continue;
    return named(entry.type.trim(), `${entry.type.trim()}${await profile(file, entry)}`);
  }
  return null;
}

const hex = (value: number, width = 2): string => value.toString(16).padStart(width, '0');
const two = (value: number): string => String(value).padStart(2, '0');

/**
 * The profile and level a sample entry's configuration box records, as the
 * rest of an RFC 6381 codec string; empty for a codec with no such box.
 */
async function profile(file: BlobLike, entry: Element): Promise<string> {
  const known = Object.entries(PROFILES).find(([, { codes }]) => codes.includes(entry.type));
  if (!known) return '';
  const [box, { bytes, write }] = known;
  const config = await find(file, { start: entry.start + VIDEO_ENTRY_BYTES, end: entry.end }, [box], boxHeader);
  if (!config || config.end - config.start < bytes) return '';
  return `.${write(new Uint8Array((await read(file, config.start, config.start + bytes)).buffer))}`;
}

const PROFILES: Readonly<
  Record<string, { readonly codes: readonly string[]; readonly bytes: number; readonly write: (config: Uint8Array) => string }>
> = {
  avcC: {
    codes: ['avc1', 'avc2', 'avc3', 'avc4'],
    bytes: 4,
    write: (config) => hex(config[1]!) + hex(config[2]!) + hex(config[3]!),
  },
  hvcC: {
    codes: ['hvc1', 'hev1', 'dvh1', 'dvhe'],
    bytes: 13,
    write: (config) => {
      const space = ['', 'A', 'B', 'C'][config[1]! >> 6]!;
      const tier = config[1]! & 0x20 ? 'H' : 'L';
      // The compatibility flags are written lowest bit first.
      let compatibility = 0;
      for (let bit = 0; bit < 32; bit += 1) {
        if (config[2 + (bit >> 3)]! & (0x80 >> (bit & 7))) compatibility += 2 ** bit;
      }
      const constraints = [...config.subarray(6, 12)];
      while (constraints.at(-1) === 0) constraints.pop();
      const level = `${tier}${config[12]!}`;
      return [`${space}${config[1]! & 0x1f}`, compatibility.toString(16), level, ...constraints.map((byte) => byte.toString(16))].join('.');
    },
  },
  av1C: {
    codes: ['av01'],
    bytes: 3,
    write: (config) => {
      const depth = config[2]! & 0x40 ? (config[2]! & 0x20 ? 12 : 10) : 8;
      return `${config[1]! >> 5}.${two(config[1]! & 0x1f)}${config[2]! & 0x80 ? 'H' : 'M'}.${two(depth)}`;
    },
  },
  vpcC: {
    codes: ['vp08', 'vp09'],
    bytes: 7,
    write: (config) => `${two(config[4]!)}.${two(config[5]!)}.${two(config[6]! >> 4)}`,
  },
};

/* ---------------------------------------------------------------- */
/* WebM and Matroska                                                 */
/* ---------------------------------------------------------------- */

const EBML = '1a45dfa3';
const SEGMENT = '18538067';
const TRACKS = '1654ae6b';
const TRACK_ENTRY = 'ae';
const TRACK_TYPE = '83';
const CODEC_ID = '86';
const VIDEO_TRACK = 1;

/** An element's ID and size are both as long as the zeros in front of their first set bit say. */
const ebmlHeader: HeaderReader = (view, at, limit) => {
  if (view.byteLength < 2) return null;
  const idBytes = Math.clz32(view.getUint8(0)) - 23;
  if (idBytes > 4 || view.byteLength <= idBytes) return null;
  const sizeBytes = Math.clz32(view.getUint8(idBytes)) - 23;
  if (sizeBytes > 8 || view.byteLength < idBytes + sizeBytes) return null;
  let size = view.getUint8(idBytes) & (0xff >> sizeBytes);
  let unknown = size === 0xff >> sizeBytes;
  for (let i = 1; i < sizeBytes; i += 1) {
    const byte = view.getUint8(idBytes + i);
    size = size * 256 + byte;
    unknown &&= byte === 0xff;
  }
  let type = '';
  for (let i = 0; i < idBytes; i += 1) type += hex(view.getUint8(i));
  const start = at + idBytes + sizeBytes;
  // A recording written as it was made doesn't know how long its parts came out.
  const end = unknown ? limit : start + size;
  return end > limit ? null : { type, start, end };
};

async function matroskaCodec(file: BlobLike): Promise<VideoCodec | null> {
  const tracks = await find(file, { start: 0, end: file.size }, [SEGMENT, TRACKS], ebmlHeader);
  if (!tracks) return null;
  for await (const track of inside(file, tracks, TRACK_ENTRY, ebmlHeader)) {
    const type = await find(file, track, [TRACK_TYPE], ebmlHeader);
    if (!type || (await read(file, type.start, type.end)).getUint8(0) !== VIDEO_TRACK) continue;
    const codec = await find(file, track, [CODEC_ID], ebmlHeader);
    if (!codec) continue;
    const view = await read(file, codec.start, codec.end);
    // The text can be padded with zeros.
    return named(text(view, 0, view.byteLength).replace(/\0+$/, ''));
  }
  return null;
}

/** The codec of a file's first video track, or null where the file doesn't say in a way this can read. */
export async function readCodec(file: BlobLike): Promise<VideoCodec | null> {
  try {
    const first = await read(file, 0, Math.min(file.size, HEADER_BYTES));
    const isMatroska = first.byteLength >= 4 && hex(first.getUint32(0), 8) === EBML;
    return await (isMatroska ? matroskaCodec(file) : mp4Codec(file));
  } catch {
    return null;
  }
}
