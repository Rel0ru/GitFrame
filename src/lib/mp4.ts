/**
 * Frame timing read straight from an MP4 / QuickTime (.mov) file.
 *
 * Both formats are built from the same nested "boxes" (ISO/IEC 14496-12, the
 * ISO base media file format, which grew out of QuickTime). The path to the
 * timing is moov → trak → mdia, where `mdhd` gives the track's timescale
 * (ticks per second), `hdlr` says whether the track is video, and
 * minf → stbl → `stts` lists every frame's duration in those ticks. Dividing
 * the timescale by a frame's duration gives the frame rate exactly — no
 * playback, no guessing, and independent of the screen the app runs on.
 *
 * The same boxes say when each frame is shown: `stts` gives decode times,
 * `ctts` how far after decoding each frame appears (B-frames), and the
 * track's edit list (trak → edts → `elst`) where that lands on the video's
 * timeline. That table is what frame stepping follows, because a clip's
 * frames are often not every 1/fps from 0: phones record at a varying rate,
 * screen recordings hold a frame while nothing moves, and a video track can
 * start after the audio.
 *
 * Only the `moov` box is read, never the video data, so a multi-gigabyte
 * file costs no more than a small one. Anything this can't read — another
 * container, a fragmented MP4 whose timing lives in `moof` boxes, a corrupt
 * file — yields `null`, and the caller keeps the frame rate it already had.
 */

import { STANDARD_FPS } from './time.ts';

/** The slice of `Blob` this module needs. */
export interface BlobLike {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface FrameTiming {
  /**
   * Frames per second: exact from the common frame duration when the clip is
   * constant-rate, otherwise the average over the clip.
   */
  readonly fps: number;
  /** False when frame durations vary enough that one rate doesn't describe the clip. */
  readonly constant: boolean;
  /** Frames in the video track. */
  readonly frames: number;
  /**
   * When each frame starts showing, in seconds on the video's timeline,
   * ascending. Absent when the track's edit list is one this doesn't map.
   */
  readonly starts?: Float64Array;
  /** When the last frame in `starts` stops showing. */
  readonly end?: number;
  /**
   * The frames as Chromium lays them out, for a track whose edit list starts
   * part-way into a frame. Safari shows the rest of that frame first, as the
   * file says. Chromium reads the file through FFmpeg, which drops that frame
   * and starts the timeline at the next one, moving every later frame earlier
   * by the cut frame's remaining length. Absent when the two agree.
   */
  readonly trimmed?: FrameLayout;
  /**
   * What to add to a time in `starts` for the timestamp the file itself gives
   * that frame, before the edit list. Comes with `starts`.
   */
  readonly mediaOffset?: number;
}

export interface FrameLayout {
  readonly starts: Float64Array;
  readonly end: number;
}

/**
 * The biggest `moov` this will load. It holds a few bytes per frame, so even
 * an hour of 240 fps footage stays in the low tens of megabytes; beyond this
 * something is wrong with the file.
 */
const MAX_MOOV_BYTES = 64 * 1024 * 1024;

/**
 * Share of frames that must have the most common duration for the clip to
 * count as constant-rate. Phone recordings often stretch or shorten a single
 * frame here and there (and the last frame is frequently odd), which should
 * not make an otherwise steady 60 fps clip read as variable.
 */
const CONSTANT_SHARE = 0.9;

interface Box {
  readonly type: string;
  /** Offset of the box's payload within the view. */
  readonly start: number;
  readonly end: number;
}

function fourcc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

/** Header of the box at `offset`, or null if it doesn't fit inside `limit`. */
function readHeader(view: DataView, offset: number, limit: number): Box | null {
  if (offset + 8 > limit) return null;
  let size = view.getUint32(offset);
  const type = fourcc(view, offset + 4);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    size = Number(view.getBigUint64(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < header || offset + size > limit) return null;
  return { type, start: offset + header, end: offset + size };
}

function children(view: DataView, parent: Box): Box[] {
  const found: Box[] = [];
  let offset = parent.start;
  while (offset < parent.end) {
    const box = readHeader(view, offset, parent.end);
    if (!box) break;
    found.push(box);
    offset = box.end;
  }
  return found;
}

function child(view: DataView, parent: Box, type: string): Box | undefined {
  return children(view, parent).find((box) => box.type === type);
}

/** Ticks per second, from `mdhd` (versions 0 and 1 differ only in field widths). */
function readTimescale(view: DataView, mdhd: Box): number | null {
  const version = view.getUint8(mdhd.start);
  const at = mdhd.start + (version === 1 ? 20 : 12);
  if (at + 4 > mdhd.end) return null;
  return view.getUint32(at);
}

/** The handler type: 'vide' for video in both MP4 and QuickTime. */
function readHandler(view: DataView, hdlr: Box): string | null {
  // version+flags (4), then pre_defined (MP4) / component type (QuickTime) (4).
  const at = hdlr.start + 8;
  return at + 4 <= hdlr.end ? fourcc(view, at) : null;
}

/** `stts` as [frame count, duration in ticks] runs. */
function readStts(view: DataView, stts: Box): Array<[number, number]> {
  const entries = view.getUint32(stts.start + 4);
  const runs: Array<[number, number]> = [];
  for (let i = 0; i < entries; i += 1) {
    const at = stts.start + 8 + i * 8;
    if (at + 8 > stts.end) break;
    runs.push([view.getUint32(at), view.getUint32(at + 4)]);
  }
  return runs;
}

/**
 * `ctts` as [frame count, offset in ticks] runs: how far after its decode time
 * each frame is shown, which reorders B-frames. Read signed in both versions,
 * because muxers write negative offsets into version 0 boxes too.
 */
function readCtts(view: DataView, ctts: Box): Array<[number, number]> {
  const entries = view.getUint32(ctts.start + 4);
  const runs: Array<[number, number]> = [];
  for (let i = 0; i < entries; i += 1) {
    const at = ctts.start + 8 + i * 8;
    if (at + 8 > ctts.end) break;
    runs.push([view.getUint32(at), view.getInt32(at + 4)]);
  }
  return runs;
}

/** Ticks per second of the movie timeline, from `mvhd`; edit-list durations are in these. */
function readMovieTimescale(view: DataView, moov: Box): number | null {
  const mvhd = child(view, moov, 'mvhd');
  if (!mvhd) return null;
  return readTimescale(view, mvhd);
}

interface Edit {
  /** In movie ticks. */
  readonly duration: number;
  /** In media ticks; -1 for an empty edit, which delays what follows. */
  readonly mediaTime: number;
  readonly rate: number;
}

function readElst(view: DataView, elst: Box): Edit[] | null {
  const version = view.getUint8(elst.start);
  const entries = view.getUint32(elst.start + 4);
  const size = version === 1 ? 20 : 12;
  const edits: Edit[] = [];
  for (let i = 0; i < entries; i += 1) {
    const at = elst.start + 8 + i * size;
    if (at + size > elst.end) return null;
    edits.push(
      version === 1
        ? {
            duration: Number(view.getBigUint64(at)),
            mediaTime: Number(view.getBigInt64(at + 8)),
            rate: view.getInt16(at + 16) + view.getUint16(at + 18) / 65536,
          }
        : {
            duration: view.getUint32(at),
            mediaTime: view.getInt32(at + 4),
            rate: view.getInt16(at + 8) + view.getUint16(at + 10) / 65536,
          },
    );
  }
  return edits;
}

/** The part of the media a track shows, and when on the video's timeline it starts. */
interface EditWindow {
  /** Seconds of nothing before the media starts. */
  readonly delay: number;
  /** Media tick shown at the end of the delay. */
  readonly mediaStart: number;
  /** Seconds of media shown. */
  readonly length: number;
}

/**
 * Turn an edit list into one window. Only the shapes encoders write for an
 * ordinary recording are mapped: no edit list, one edit, or an empty edit
 * then one edit. Anything else (several cuts, a speed change) gives null and
 * the caller falls back to a frame rate.
 */
function editWindow(edits: readonly Edit[] | null, movieTimescale: number | null): EditWindow | null {
  if (edits === null) return null;
  if (edits.length === 0) return { delay: 0, mediaStart: 0, length: Number.POSITIVE_INFINITY };
  let delay = 0;
  let rest = edits;
  if (rest.length === 2 && rest[0]!.mediaTime === -1) {
    if (!movieTimescale) return null;
    delay = rest[0]!.duration / movieTimescale;
    rest = rest.slice(1);
  }
  if (rest.length !== 1) return null;
  const edit = rest[0]!;
  if (edit.mediaTime < 0 || edit.rate !== 1) return null;
  // A zero duration means "to the end of the media".
  const length =
    edit.duration === 0
      ? Number.POSITIVE_INFINITY
      : movieTimescale
        ? edit.duration / movieTimescale
        : null;
  if (length === null) return null;
  return { delay, mediaStart: edit.mediaTime, length };
}

/** Beyond this a frame table costs more memory than it is worth on a phone. */
const MAX_TABLE_FRAMES = 2_000_000;

/**
 * When every frame starts showing, after B-frame reordering and the edit list,
 * on the timeline the video element reports. Frames the edit list cuts are
 * left out, and repeated timestamps are kept once.
 */
function frameTable(
  durations: ReadonlyArray<readonly [number, number]>,
  offsets: ReadonlyArray<readonly [number, number]>,
  timescale: number,
  window: EditWindow,
  frames: number,
): (FrameLayout & { trimmed?: FrameLayout }) | null {
  if (frames > MAX_TABLE_FRAMES) return null;
  const shown = new Float64Array(frames);
  let lastEnd = Number.NEGATIVE_INFINITY;
  let decode = 0;
  let index = 0;
  let run = 0;
  let left = offsets[0]?.[0] ?? 0;
  for (const [count, delta] of durations) {
    for (let i = 0; i < count; i += 1) {
      while (left === 0 && run + 1 < offsets.length) {
        run += 1;
        left = offsets[run]![0];
      }
      const offset = left > 0 ? offsets[run]![1] : 0;
      if (left > 0) left -= 1;
      const at = window.delay + (decode + offset - window.mediaStart) / timescale;
      shown[index] = at;
      lastEnd = Math.max(lastEnd, at + delta / timescale);
      index += 1;
      decode += delta;
    }
  }
  shown.sort();

  const windowEnd = window.delay + window.length;
  const end = Math.min(lastEnd, windowEnd);
  const kept: number[] = [];
  for (let i = 0; i < shown.length; i += 1) {
    const start = shown[i]!;
    const next = i + 1 < shown.length ? shown[i + 1]! : lastEnd;
    if (next <= window.delay + 1e-9 || start >= end - 1e-9) continue;
    if (kept.length > 0 && start - kept[kept.length - 1]! < 1e-9) continue;
    kept.push(start);
  }
  if (kept.length === 0) return null;
  const starts = Float64Array.from(kept);
  if (kept.length < 2 || kept[0]! >= window.delay - 1e-9) return { starts, end };
  const shift = kept[1]! - window.delay;
  return {
    starts,
    end,
    trimmed: { starts: Float64Array.from(kept.slice(1), (start) => start - shift), end: end - shift },
  };
}

/** Rates within this share of a standard one are that rate, measured a little off. */
const SNAP_SHARE = 0.005;

/** An averaged rate, snapped to the standard rate it is a near miss of. */
function averageRate(fps: number): number {
  let best = fps;
  let bestShare = SNAP_SHARE;
  for (const rate of STANDARD_FPS) {
    const share = Math.abs(fps - rate) / rate;
    if (share <= bestShare) {
      best = rate;
      bestShare = share;
    }
  }
  return best;
}

/** Frame timing of the first video track in a parsed `moov`, or null. */
function timingFromMoov(view: DataView, moov: Box): FrameTiming | null {
  for (const trak of children(view, moov)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(view, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = child(view, mdia, 'hdlr');
    if (!hdlr || readHandler(view, hdlr) !== 'vide') continue;
    const mdhd = child(view, mdia, 'mdhd');
    const minf = child(view, mdia, 'minf');
    const stbl = minf && child(view, minf, 'stbl');
    const stts = stbl && child(view, stbl, 'stts');
    if (!mdhd || !stts) continue;

    const timescale = readTimescale(view, mdhd);
    const runs = readStts(view, stts).filter(([count, delta]) => count > 0 && delta > 0);
    if (!timescale || runs.length === 0) continue;

    const byDelta = new Map<number, number>();
    let frames = 0;
    let ticks = 0;
    for (const [count, delta] of runs) {
      byDelta.set(delta, (byDelta.get(delta) ?? 0) + count);
      frames += count;
      ticks += count * delta;
    }
    let dominant = 0;
    let dominantCount = 0;
    for (const [delta, count] of byDelta) {
      if (count > dominantCount) {
        dominant = delta;
        dominantCount = count;
      }
    }
    const constant = dominantCount / frames >= CONSTANT_SHARE;

    const ctts = child(view, stbl, 'ctts');
    const edts = child(view, trak, 'edts');
    const elst = edts && child(view, edts, 'elst');
    const window = editWindow(elst ? readElst(view, elst) : [], readMovieTimescale(view, moov));
    const table = window
      ? frameTable(runs, ctts ? readCtts(view, ctts) : [], timescale, window, frames)
      : null;

    // The commonest frame duration is exact for a steady clip, but on a
    // jittery one it is just whichever of many near-equal durations happened
    // to come up most, so a varying clip is described by its average.
    const average = table
      ? table.starts.length / (table.end - table.starts[0]!)
      : (frames * timescale) / ticks;
    const fps = constant ? timescale / dominant : averageRate(average);
    if (!Number.isFinite(fps) || fps <= 0) continue;
    if (!table || !window) return { fps, constant, frames };
    return {
      fps,
      constant,
      frames,
      starts: table.starts,
      end: table.end,
      mediaOffset: window.mediaStart / timescale - window.delay,
      ...(table.trimmed ? { trimmed: table.trimmed } : {}),
    };
  }
  return null;
}

async function readRange(file: BlobLike, start: number, end: number): Promise<DataView> {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

/**
 * Find the top-level `moov` box by hopping from header to header. `mdat`,
 * which holds the video itself, is skipped over without being read, whether
 * `moov` comes before it or after it.
 */
export async function readFrameTiming(file: BlobLike): Promise<FrameTiming | null> {
  try {
    let offset = 0;
    while (offset + 8 <= file.size) {
      const head = await readRange(file, offset, Math.min(file.size, offset + 16));
      let size = head.getUint32(0);
      const type = fourcc(head, 4);
      let header = 8;
      if (size === 1) {
        if (head.byteLength < 16) return null;
        size = Number(head.getBigUint64(8));
        header = 16;
      } else if (size === 0) {
        size = file.size - offset;
      }
      if (size < header || offset + size > file.size) return null;
      if (type === 'moov') return await parseMoov(file, offset + header, offset + size);
      offset += size;
    }
    return null;
  } catch {
    return null;
  }
}

async function parseMoov(file: BlobLike, start: number, end: number): Promise<FrameTiming | null> {
  if (end - start > MAX_MOOV_BYTES) return null;
  const view = await readRange(file, start, end);
  return timingFromMoov(view, { type: 'moov', start: 0, end: view.byteLength });
}

