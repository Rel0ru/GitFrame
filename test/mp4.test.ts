import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { type BlobLike, readFrameTiming } from '../src/lib/mp4.ts';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/* ------------------------------------------------------------------ */
/* A tiny box writer, so each case states exactly the bytes it tests.  */
/* ------------------------------------------------------------------ */

const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n: number): number[] => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

function box(type: string, ...payload: number[][]): number[] {
  const body = payload.flat();
  return [...u32(8 + body.length), ...ascii(type), ...body];
}

function mdhd(timescale: number, version: 0 | 1 = 0): number[] {
  return version === 1
    ? box('mdhd', [1, 0, 0, 0], u64(0), u64(0), u32(timescale), u64(0), [0, 0, 0, 0])
    : box('mdhd', [0, 0, 0, 0], u32(0), u32(0), u32(timescale), u32(0), [0, 0, 0, 0]);
}

const hdlr = (handler: string): number[] => box('hdlr', [0, 0, 0, 0], u32(0), ascii(handler), u32(0), u32(0), u32(0), [0]);

function stts(runs: ReadonlyArray<readonly [number, number]>): number[] {
  return box('stts', [0, 0, 0, 0], u32(runs.length), ...runs.map(([count, delta]) => [...u32(count), ...u32(delta)]));
}

function trak(handler: string, timescale: number, runs: ReadonlyArray<readonly [number, number]>, version: 0 | 1 = 0): number[] {
  return box('trak', box('mdia', mdhd(timescale, version), hdlr(handler), box('minf', box('stbl', stts(runs)))));
}

const i32 = (n: number): number[] => u32(n >>> 0);
const i64 = (n: number): number[] => (n < 0 ? [...u32(0xffffffff), ...i32(n)] : u64(n));

function mvhd(timescale: number): number[] {
  return box('mvhd', [0, 0, 0, 0], u32(0), u32(0), u32(timescale), u32(0));
}

function ctts(runs: ReadonlyArray<readonly [number, number]>, version: 0 | 1 = 0): number[] {
  return box('ctts', [version, 0, 0, 0], u32(runs.length), ...runs.map(([count, offset]) => [...u32(count), ...i32(offset)]));
}

/** Edit-list entries as [duration in movie ticks, media time, rate]. */
type EditEntry = readonly [number, number, number?];

function elst(edits: readonly EditEntry[], version: 0 | 1 = 0): number[] {
  const rate = (r = 1): number[] => [(Math.floor(r) >> 8) & 255, Math.floor(r) & 255, 0, 0];
  return box(
    'edts',
    box(
      'elst',
      [version, 0, 0, 0],
      u32(edits.length),
      ...edits.map(([duration, media, r]) =>
        version === 1 ? [...u64(duration), ...i64(media), ...rate(r)] : [...u32(duration), ...i32(media), ...rate(r)],
      ),
    ),
  );
}

interface VideoTrack {
  readonly timescale: number;
  readonly durations: ReadonlyArray<readonly [number, number]>;
  readonly offsets?: ReadonlyArray<readonly [number, number]>;
  readonly offsetsVersion?: 0 | 1;
  readonly edits?: readonly EditEntry[];
  readonly editsVersion?: 0 | 1;
}

/** A moov with a 1000-tick movie timeline and one video track. */
function movie(track: VideoTrack, withMvhd = true): number[] {
  const stbl = box('stbl', stts(track.durations), ...(track.offsets ? [ctts(track.offsets, track.offsetsVersion)] : []));
  const mdia = box('mdia', mdhd(track.timescale), hdlr('vide'), box('minf', stbl));
  const edts = track.edits ? [elst(track.edits, track.editsVersion)] : [];
  return box('moov', ...(withMvhd ? [mvhd(1000)] : []), box('trak', ...edts, mdia));
}

async function startsOf(bytes: number[]): Promise<number[] | undefined> {
  const timing = await readFrameTiming(fakeFile(bytes));
  return timing?.starts ? Array.from(timing.starts) : undefined;
}

const close = (values: readonly number[]): unknown[] => values.map((value) => expect.closeTo(value, 9));

const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isomiso2mp41'));

/** A Blob stand-in that records which byte ranges were read. */
function fakeFile(bytes: number[], size = bytes.length): BlobLike & { reads: Array<[number, number]> } {
  const data = new Uint8Array(bytes);
  const reads: Array<[number, number]> = [];
  return {
    size,
    reads,
    slice(start: number, end: number) {
      reads.push([start, end]);
      return { arrayBuffer: async () => data.slice(start, end).buffer };
    },
  };
}

function fixture(name: string): BlobLike {
  return new Blob([readFileSync(resolve(fixtures, name))]);
}

describe('readFrameTiming', () => {
  it('reads an NTSC rate exactly from the timescale and frame duration', async () => {
    const file = fakeFile([...ftyp, ...box('moov', trak('vide', 30000, [[60, 1001]]))]);
    const timing = await readFrameTiming(file);
    expect(timing).toMatchObject({ fps: 30000 / 1001, constant: true, frames: 60 });
    expect(timing?.starts).toHaveLength(60);
    expect(timing?.starts?.[59]).toBeCloseTo((59 * 1001) / 30000, 9);
    expect(timing?.end).toBeCloseTo(2.002, 9);
  });

  it('finds moov after the video data without reading the video data', async () => {
    const mdat = box('mdat', new Array<number>(5000).fill(0));
    const file = fakeFile([...ftyp, ...mdat, ...box('moov', trak('vide', 600, [[240, 5]]))]);
    expect((await readFrameTiming(file))?.fps).toBe(120);
    const readBytes = file.reads.reduce((n, [a, b]) => n + (b - a), 0);
    expect(readBytes).toBeLessThan(500);
  });

  it('follows a 64-bit box size past a large mdat', async () => {
    const payload = new Array<number>(40).fill(0);
    const mdat64 = [...u32(1), ...ascii('mdat'), ...u64(16 + payload.length), ...payload];
    const file = fakeFile([...ftyp, ...mdat64, ...box('moov', trak('vide', 90000, [[10, 3000]]))]);
    expect((await readFrameTiming(file))?.fps).toBe(30);
  });

  it('treats a size of zero as running to the end of the file', async () => {
    const moov = box('moov', trak('vide', 24, [[24, 1]]));
    moov.splice(0, 4, ...u32(0));
    expect((await readFrameTiming(fakeFile([...ftyp, ...moov])))?.fps).toBe(24);
  });

  it('reads a version 1 media header', async () => {
    const file = fakeFile(box('moov', trak('vide', 48000, [[10, 200]], 1)));
    expect((await readFrameTiming(file))?.fps).toBe(240);
  });

  it('skips audio tracks to find the video track', async () => {
    const moov = box('moov', trak('soun', 44100, [[100, 1024]]), trak('vide', 25, [[50, 1]]));
    expect((await readFrameTiming(fakeFile(moov)))?.fps).toBe(25);
  });

  it('reports the dominant rate of a steady clip, and the average of one whose frame durations vary', async () => {
    const steady = await readFrameTiming(fakeFile(box('moov', trak('vide', 600, [[95, 10], [5, 11]]))));
    expect(steady).toMatchObject({ fps: 60, constant: true, frames: 100 });
    // A second at 60 fps, then a second at 20: 80 frames in 2 s.
    const uneven = await readFrameTiming(fakeFile(box('moov', trak('vide', 600, [[60, 10], [20, 30]]))));
    expect(uneven).toMatchObject({ fps: 40, constant: false, frames: 80 });
  });

  it('averages a jittery clip instead of trusting its commonest frame duration', async () => {
    // A phone at 30 fps writing durations a few ticks either side of 3000.
    const jitter: Array<[number, number]> = [];
    for (let i = 0; i < 30; i += 1) jitter.push([1, 2990], [1, 3013], [1, 2997]);
    jitter.push([4, 2970]);
    const timing = await readFrameTiming(fakeFile(box('moov', trak('vide', 90000, jitter))));
    expect(timing).toMatchObject({ fps: 30, constant: false, frames: 94 });
  });

  it('keeps an averaged rate that is not near a standard one', async () => {
    const timing = await readFrameTiming(fakeFile(box('moov', trak('vide', 600, [[50, 13], [50, 17]]))));
    expect(timing?.constant).toBe(false);
    expect(timing?.fps).toBeCloseTo(40, 9);
  });

  describe('frame table', () => {
    // Four frames 0.1 s apart in decode order, shown in the order 0, 2, 3, 1.
    const reordered = { timescale: 10, durations: [[4, 1]] as Array<[number, number]>, offsets: [[1, 1], [1, 3], [2, 0]] as Array<[number, number]> };

    it('puts B-frames back in presentation order and applies the edit that hides the reorder delay', async () => {
      expect(await startsOf(movie({ ...reordered, edits: [[400, 1]] }))).toEqual(close([0, 0.1, 0.2, 0.3]));
      const timing = await readFrameTiming(fakeFile(movie({ ...reordered, edits: [[400, 1]] })));
      expect(timing?.end).toBeCloseTo(0.4, 9);
    });

    it('starts a track with no edit list where its first frame is shown', async () => {
      expect(await startsOf(movie(reordered))).toEqual(close([0.1, 0.2, 0.3, 0.4]));
    });

    it('reads negative composition offsets in either version', async () => {
      const offsets: Array<[number, number]> = [[1, 0], [1, 2], [2, -1]];
      for (const offsetsVersion of [0, 1] as const) {
        expect(await startsOf(movie({ timescale: 10, durations: [[4, 1]], offsets, offsetsVersion }))).toEqual(close([0, 0.1, 0.2, 0.3]));
      }
    });

    it('delays a track whose edit list starts with an empty edit', async () => {
      // The video starts 100 ms after the audio.
      const bytes = movie({ ...reordered, edits: [[100, -1], [400, 1]] });
      expect(await startsOf(bytes)).toEqual(close([0.1, 0.2, 0.3, 0.4]));
      expect((await readFrameTiming(fakeFile(bytes)))?.end).toBeCloseTo(0.5, 9);
    });

    it('reads a version 1 edit list', async () => {
      expect(await startsOf(movie({ ...reordered, edits: [[100, -1], [400, 1]], editsVersion: 1 }))).toEqual(close([0.1, 0.2, 0.3, 0.4]));
    });

    it('drops frames the edit list cuts from either end, and keeps one it starts part-way into', async () => {
      const plain = { timescale: 10, durations: [[4, 1]] as Array<[number, number]> };
      // Only 200 ms of the media is shown.
      expect(await startsOf(movie({ ...plain, edits: [[200, 0]] }))).toEqual(close([0, 0.1]));
      // Two frames of pre-roll before the edit starts; a zero duration runs to the end.
      expect(await startsOf(movie({ ...plain, edits: [[0, 2]] }))).toEqual(close([0, 0.1]));
      // An edit starting half-way into a frame keeps that frame.
      expect(await startsOf(movie({ timescale: 20, durations: [[3, 2]], edits: [[0, 1]] }))).toEqual(close([-0.05, 0.05, 0.15]));
    });

    it('also lays out a cut first frame the way Chromium does: dropped, with the next frame starting the timeline', async () => {
      const timing = await readFrameTiming(fakeFile(movie({ timescale: 20, durations: [[3, 2]], edits: [[0, 1]] })));
      expect(Array.from(timing!.trimmed!.starts)).toEqual(close([0, 0.1]));
      expect(timing!.trimmed!.end).toBeCloseTo(0.2, 9);
      // Behind an empty edit, the next frame starts where the delay ends.
      const delayed = await readFrameTiming(fakeFile(movie({ timescale: 20, durations: [[3, 2]], edits: [[100, -1], [0, 1]] })));
      expect(Array.from(delayed!.trimmed!.starts)).toEqual(close([0.1, 0.2]));
    });

    it('gives no second layout when the edit starts on a frame, or leaves only the cut frame', async () => {
      expect((await readFrameTiming(fakeFile(movie({ ...reordered, edits: [[400, 1]] }))))?.trimmed).toBeUndefined();
      expect((await readFrameTiming(fakeFile(movie({ timescale: 20, durations: [[1, 2]], edits: [[0, 1]] }))))?.trimmed).toBeUndefined();
    });

    it('keeps a repeated timestamp once', async () => {
      const offsets: Array<[number, number]> = [[2, 0], [1, -1]];
      expect(await startsOf(movie({ timescale: 10, durations: [[3, 1]], offsets }))).toEqual(close([0, 0.1]));
    });

    it('leaves the table out for edit lists it does not map, and still reads the rate', async () => {
      const unmapped: EditEntry[][] = [
        [[200, 0], [200, 2]], // two cuts
        [[400, 0, 2]], // played at double speed
        [[400, -1]], // nothing but an empty edit
        [[100, -1], [100, -1], [400, 0]], // two empty edits
      ];
      for (const edits of unmapped) {
        const timing = await readFrameTiming(fakeFile(movie({ ...reordered, edits })));
        expect(timing).toMatchObject({ fps: 10, constant: true, frames: 4 });
        expect(timing?.starts).toBeUndefined();
      }
      // Durations in movie ticks can't be read without the movie's timescale.
      for (const edits of [[[100, -1], [400, 1]], [[400, 1]]] as EditEntry[][]) {
        expect((await readFrameTiming(fakeFile(movie({ ...reordered, edits }, false))))?.starts).toBeUndefined();
      }
      // A truncated edit list.
      const truncated = movie({ ...reordered, edits: [[400, 1]] });
      const at = truncated.findIndex((_, i) => String.fromCharCode(...truncated.slice(i, i + 4)) === 'elst');
      truncated.splice(at + 8, 4, ...u32(9));
      expect((await readFrameTiming(fakeFile(truncated)))?.starts).toBeUndefined();
    });

    it('leaves the table out when every frame of the edit is cut', async () => {
      expect(await startsOf(movie({ timescale: 10, durations: [[2, 1]], edits: [[0, 5]] }))).toBeUndefined();
    });

    it('leaves the table out for a track too long to hold one for', async () => {
      const timing = await readFrameTiming(fakeFile(box('moov', trak('vide', 30, [[2_000_001, 1]]))));
      expect(timing).toMatchObject({ fps: 30, constant: true, frames: 2_000_001 });
      expect(timing?.starts).toBeUndefined();
    });

    it('averages a varying clip without a table over its total duration', async () => {
      const timing = await readFrameTiming(fakeFile(movie({ timescale: 600, durations: [[60, 10], [20, 30]], edits: [[2000, 0], [100, 0]] })));
      expect(timing).toMatchObject({ fps: 40, constant: false, frames: 80 });
      expect(timing?.starts).toBeUndefined();
    });
  });

  it('returns null when there is no timing to read', async () => {
    const cases = [
      box('moov', trak('soun', 44100, [[100, 1024]])), // no video track
      box('moov', trak('vide', 30, [])), // fragmented: timing lives in moof
      box('moov', trak('vide', 0, [[10, 1]])), // no timescale
      [...ftyp, ...box('mdat', [1, 2, 3])], // no moov at all
      [0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0], // WebM / Matroska
      [...ftyp.slice(0, 6)], // truncated
    ];
    for (const bytes of cases) expect(await readFrameTiming(fakeFile(bytes))).toBeNull();
  });

  it('refuses a moov too large to be real rather than loading it', async () => {
    const size = 200 * 1024 * 1024;
    const huge = fakeFile([...u32(size), ...ascii('moov')], size);
    expect(await readFrameTiming(huge)).toBeNull();
    // Only the header was read; the claimed 200 MB never was.
    expect(huge.reads).toEqual([[0, 16]]);
  });

  it('returns null rather than throwing when reading fails', async () => {
    const broken: BlobLike = {
      size: 100,
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }),
    };
    expect(await readFrameTiming(broken)).toBeNull();
  });

  describe('on files written by ffmpeg', () => {
    it('reads 29.97 fps from an MP4 with its index up front', async () => {
      const timing = await readFrameTiming(fixture('fps29.97-faststart.mp4'));
      expect(timing?.fps).toBeCloseTo(29.97003, 5);
      expect(timing).toMatchObject({ constant: true, frames: 60 });
    });

    it('reads 240 fps from a QuickTime file with its index after the video data', async () => {
      const timing = await readFrameTiming(fixture('fps240-moov-at-end.mov'));
      expect(timing).toMatchObject({ fps: 240, constant: true, frames: 480 });
      expect(timing?.starts).toHaveLength(480);
    });

    it('flags a variable-rate recording, and lists where its frames really are', async () => {
      // 60 fps for a second, then every third frame kept.
      const timing = await readFrameTiming(fixture('variable-rate.mp4'));
      expect(timing).toMatchObject({ constant: false, frames: 80 });
      const starts = timing!.starts!;
      expect(starts[1]! - starts[0]!).toBeCloseTo(1 / 60, 6);
      expect(starts[70]! - starts[69]!).toBeCloseTo(1 / 20, 6);
      expect(timing!.fps).toBeCloseTo(80 / timing!.end!, 9);
    });

    it('starts the frames of a video track that begins after its audio where the audio puts them', async () => {
      // -itsoffset 0.05: an empty edit, then B-frame video, behind an AAC track.
      const timing = await readFrameTiming(fixture('video-starts-late.mp4'));
      expect(timing).toMatchObject({ fps: 30, constant: true, frames: 60 });
      expect(timing!.starts![0]).toBeCloseTo(0.05, 9);
      for (let i = 0; i < 60; i += 1) expect(timing!.starts![i]).toBeCloseTo(0.05 + i / 30, 6);
      expect(timing!.end).toBeCloseTo(2.05, 6);
    });

    it('lays out an edit that starts part-way into a frame both as written and as Chromium plays it', async () => {
      // B-frames with jittered timestamps; ffmpeg set the edit 89 ticks into the first frame.
      const timing = await readFrameTiming(fixture('edit-starts-mid-frame.mp4'));
      expect(timing).toMatchObject({ constant: false, frames: 60 });
      expect(Math.abs(timing!.fps - 30) / 30).toBeLessThan(0.005);
      expect(Array.from(timing!.starts!.slice(0, 3))).toEqual(close([-89 / 90000, 2910 / 90000, 5961 / 90000]));
      // What Chromium reports for these frames (FFmpeg's timestamps, checked with ffprobe).
      expect(Array.from(timing!.trimmed!.starts.slice(0, 3))).toEqual(close([0, 3051 / 90000, 6167 / 90000]));
      expect(timing!.trimmed!.starts).toHaveLength(59);
    });

    it('lists the frames of a screen recording that holds still between bursts', async () => {
      // 60 fps bursts of 40 frames, each followed by a half-second hold.
      const timing = await readFrameTiming(fixture('screen-recording.mov'));
      expect(timing).toMatchObject({ constant: false, frames: 120 });
      const starts = timing!.starts!;
      expect(starts[40]! - starts[39]!).toBeCloseTo(0.5 + 1 / 60, 2);
      expect(starts[2]! - starts[1]!).toBeCloseTo(1 / 60, 2);
    });
  });
});
