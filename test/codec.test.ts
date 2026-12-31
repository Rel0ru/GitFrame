import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { readCodec } from '../src/lib/codec.js';
import type { BlobLike } from '../src/lib/mp4.js';
import { fixturePath } from './helpers/dom.js';

const fixture = (name: string): Blob => new Blob([readFileSync(fixturePath(name))]);
const file = (bytes: readonly number[]): Blob => new Blob([Uint8Array.from(bytes)]);

const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const zeros = (n: number): number[] => new Array<number>(n).fill(0);

function box(type: string, ...payload: number[][]): number[] {
  const body = payload.flat();
  return [...u32(8 + body.length), ...ascii(type), ...body];
}

/** A movie with one track per entry: its handler, its codec's code, and the configuration box in its sample entry. */
function movie(...tracks: ReadonlyArray<readonly [handler: string, code: string, config?: number[]]>): Blob {
  return file(
    box(
      'moov',
      ...tracks.map(([handler, code, config = []]) =>
        box(
          'trak',
          box(
            'mdia',
            box('hdlr', zeros(8), ascii(handler), zeros(13)),
            box('minf', box('stbl', box('stsd', u32(0), u32(1), box(code, zeros(78), config)))),
          ),
        ),
      ),
    ),
  );
}

const hvcC = (...bytes: number[]): number[] => box('hvcC', bytes, zeros(23 - bytes.length));

/** An EBML element with a one-byte size, or with the size left unknown. */
const ebml = (id: number[], body: number[], sized = true): number[] =>
  sized ? [...id, 0x80 | body.length, ...body] : [...id, 0x01, ...new Array<number>(7).fill(0xff), ...body];
const track = (type: number, codec: string): number[] =>
  ebml([0xae], [...ebml([0xd7], [1]), ...ebml([0x83], [type]), ...ebml([0x86], ascii(codec))]);
function matroska(tracks: number[][], sized = true): Blob {
  return file([
    ...ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], ascii('webm'))),
    ...ebml([0x18, 0x53, 0x80, 0x67], [...ebml([0xec], zeros(5)), ...ebml([0x16, 0x54, 0xae, 0x6b], tracks.flat())], sized),
  ]);
}

describe('readCodec', () => {
  it('reads the codec of files written by ffmpeg, profile and level included', async () => {
    expect(await readCodec(fixture('hevc-main10.mp4'))).toEqual({ name: 'HEVC', id: 'hvc1.2.4.L30.90' });
    expect(await readCodec(fixture('fps240-moov-at-end.mov'))).toEqual({ name: 'H.264', id: 'avc1.640015' });
    expect(await readCodec(fixture('vp9.webm'))).toEqual({ name: 'VP9', id: 'V_VP9' });
  });

  it('writes the configuration a sample entry holds as browsers expect it', async () => {
    const id = async (code: string, config: number[]): Promise<string | undefined> =>
      (await readCodec(movie(['vide', code, config])))?.id;
    // An iPhone's Main 10 clip.
    expect(await id('hvc1', hvcC(1, 0x02, 0x20, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 120))).toBe('hvc1.2.4.L120.b0');
    // A profile space, the high tier, and a constraint byte after an empty one.
    expect(await id('hev1', hvcC(1, 0x61, 0x60, 0, 0, 0, 0xb0, 0, 0x08, 0, 0, 0, 93))).toBe('hev1.A1.6.H93.b0.0.8');
    expect(await id('av01', box('av1C', [0x81, 0x05, 0x4c, 0]))).toBe('av01.0.05M.10');
    expect(await id('av01', box('av1C', [0x81, 0x4d, 0xe0, 0]))).toBe('av01.2.13H.12');
    expect(await id('vp09', box('vpcC', [1, 0, 0, 0, 2, 31, 0xa2, 1]))).toBe('vp09.02.31.10');
    // No configuration, or one cut short: just the code.
    expect(await id('hvc1', [])).toBe('hvc1');
    expect(await id('avc1', box('avcC', [1]))).toBe('avc1');
  });

  it('names ProRes and gives the file\'s own code for a codec it doesn\'t know', async () => {
    expect(await readCodec(movie(['vide', 'apcn']))).toEqual({ name: 'ProRes 422', id: 'apcn' });
    expect(await readCodec(movie(['vide', 'rle ']))).toEqual({ name: 'rle', id: 'rle' });
  });

  it('takes the first video track, past any audio', async () => {
    expect((await readCodec(movie(['soun', 'mp4a'], ['vide', 'avc1'], ['vide', 'hvc1'])))?.name).toBe('H.264');
    expect((await readCodec(matroska([track(2, 'A_OPUS'), track(1, 'V_AV1')])))?.name).toBe('AV1');
  });

  it('reads a recording whose size was never filled in', async () => {
    expect(await readCodec(matroska([track(1, 'V_VP8\0\0')], false))).toEqual({ name: 'VP8', id: 'V_VP8' });
  });

  it('reads a few hundred bytes of a long file', async () => {
    const blob = new Blob([Uint8Array.from(box('mdat', zeros(200_000))), await movie(['vide', 'hvc1']).arrayBuffer()]);
    let bytes = 0;
    const counted: BlobLike = {
      size: blob.size,
      slice(start, end) {
        bytes += end - start;
        return blob.slice(start, end);
      },
    };
    expect((await readCodec(counted))?.name).toBe('HEVC');
    expect(bytes).toBeLessThan(500);
  });

  it('gives null where there is nothing to read', async () => {
    const files = [
      file([]),
      file(ascii('not a video')),
      file(box('ftyp', ascii('isom'))),
      movie(['soun', 'mp4a']),
      matroska([]),
      matroska([track(2, 'A_OPUS')]),
      file([0x1a, 0x45, 0xdf, 0xa3]),
      { size: 100, slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) },
    ];
    for (const each of files) expect(await readCodec(each)).toBeNull();
  });
});
