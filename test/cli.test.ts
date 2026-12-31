import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { type Clip, openClip } from '../src/cli/clip.ts';
import { RAW_RGB, decodeFrames, encodingFor, pictureFilters } from '../src/cli/decode.ts';
import { run } from '../src/cli/ffmpeg.ts';
import { readFrames, saveFrames } from '../src/cli/frames.ts';
import { runCommand } from '../src/cli/gitframe.ts';
import { type Selection, parseTime, pickFrames } from '../src/cli/pick.ts';
import { contactSheet } from '../src/cli/sheet.ts';
import { formatById } from '../src/lib/format.ts';
import type { Manifest } from '../src/lib/script.ts';
import { makeClip, pixels, shadeOf, trimStart } from './helpers/clips.ts';
import { fixturePath } from './helpers/dom.ts';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let dir: string;
let steady: string;
let varying: string;
let trimmed: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gitframe-test-'));
  steady = join(dir, 'steady.mp4');
  trimmed = join(dir, 'trimmed.mp4');
  [, varying] = await Promise.all([
    makeClip(dir, 'steady.mp4').then(() => trimStart(steady, trimmed, 10.4)),
    // Three times as slow from the 21st frame on.
    makeClip(dir, 'varying.mp4', { times: 'if(lt(N,20),N,20+(N-20)*3)' }),
  ]);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const all = (clip: Clip): number[] => Array.from({ length: clip.facts.frameCount }, (_, i) => i);
const jpeg = { format: 'jpeg', quality: 85, maxEdge: 0 };

/** Which picture each of these frames turns out to be, by its shade. */
async function shades(clip: Clip, indices: readonly number[]): Promise<number[]> {
  const out = await mkdtemp(join(dir, 'raw-'));
  const { files } = await decodeFrames(clip, indices, { width: 64, height: 36 }, RAW_RGB, out);
  return Promise.all(indices.map(async (index) => shadeOf(await readFile(join(out, files.get(index)!)))));
}

describe('openClip', () => {
  it('gives the facts the app gives', async () => {
    expect((await openClip(steady)).facts).toEqual({
      id: expect.stringMatching(/^\d+:steady\.mp4$/),
      name: 'steady.mp4',
      bytes: expect.any(Number),
      duration: 2,
      width: 64,
      height: 36,
      fps: 30,
      fpsSource: 'file',
      variableRate: false,
      frameCount: 60,
      cutFrame: null,
      codec: 'H.264',
      codecId: expect.stringMatching(/^avc1\./),
    });
    expect((await openClip(varying)).facts).toMatchObject({ frameCount: 60, variableRate: true });
    expect((await openClip(fixturePath('hevc-main10.mp4'))).facts).toMatchObject({ codec: 'HEVC', codecId: 'hvc1.2.4.L30.90', frameCount: 6 });
  });

  it('finds the frames of a file the app has no reader for', async () => {
    const { facts, timeline } = await openClip(fixturePath('vp9.webm'));
    expect(facts).toMatchObject({ codec: 'VP9', codecId: 'V_VP9', frameCount: 6, fps: 30, variableRate: false });
    expect(timeline.startOf(3)).toBeCloseTo(0.1, 3);
  });

  it('gives the size a player shows: turned upright, with square pixels', async () => {
    const [turned, wide, tall] = await Promise.all([
      run('ffmpeg', ['-v', 'error', '-display_rotation', '90', '-i', steady, '-c', 'copy', join(dir, 'turned.mp4')]).then(() => openClip(join(dir, 'turned.mp4'))),
      makeClip(dir, 'wide.mp4', { frames: 3, output: ['-aspect', '32:9'] }).then((path) => openClip(path)),
      makeClip(dir, 'tall.mp4', { frames: 3, output: ['-aspect', '8:9'] }).then((path) => openClip(path)),
    ]);
    expect(turned.facts).toMatchObject({ width: 36, height: 64 });
    expect(wide.facts).toMatchObject({ width: 128, height: 36 });
    expect(tall.facts).toMatchObject({ width: 64, height: 72 });
    const { frames } = await readFrames(turned, [0], { ...jpeg, format: 'png' });
    expect(frames[0]!.facts).toMatchObject({ width: 36, height: 64 });
    expect([frames[0]!.bytes.readInt32BE(16), frames[0]!.bytes.readInt32BE(20)]).toEqual([36, 64]);
  });

  it('says what is wrong with a file it can\'t use', async () => {
    await expect(openClip(join(dir, 'none.mp4'))).rejects.toThrow(/^No such file/);
    await writeFile(join(dir, 'text.mp4'), 'not a video');
    await expect(openClip(join(dir, 'text.mp4'))).rejects.toThrow(/^ffprobe failed/);
    const sound = join(dir, 'sound.m4a');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', sound]);
    await expect(openClip(sound)).rejects.toThrow(/^No video in/);
  });
});

describe('decodeFrames', () => {
  it('finds every frame under its number, all at once and one by one', async () => {
    for (const path of [steady, varying]) {
      const clip = await openClip(path);
      const numbers = all(clip).map((index) => index + 1);
      expect(await shades(clip, all(clip))).toEqual(numbers);
      const few = [0, 1, 24, 25, 26, 48, 59];
      expect(await shades(clip, few)).toEqual(few.map((index) => index + 1));
      const alone = await Promise.all([31, 47, 59].map((index) => shades(clip, [index])));
      expect(alone).toEqual([[32], [48], [60]]);
    }
  });

  it('numbers a clip trimmed part-way into a frame as ffmpeg does, or as Safari does', async () => {
    const dropped = await openClip(trimmed);
    expect(dropped.facts).toMatchObject({ cutFrame: 'dropped', frameCount: 49 });
    // The cut is in the 11th frame of the whole clip, so the 12th is the first one shown whole.
    expect(await shades(dropped, all(dropped))).toEqual(all(dropped).map((index) => index + 12));
    expect(dropped.timeline.startOf(0)).toBe(0);

    const counted = await openClip(trimmed, 'counted');
    expect(counted.facts).toMatchObject({ cutFrame: 'counted', frameCount: 50 });
    expect(await shades(counted, all(counted))).toEqual(all(counted).map((index) => index + 11));
    expect((await openClip(steady, 'counted')).facts.cutFrame).toBeNull();
  });

  it('reports the frames it could not get, and gives the rest', async () => {
    // The end of the clip is missing, as after a copy that broke off.
    const broken = join(dir, 'broken.mp4');
    await run('ffmpeg', ['-v', 'error', '-i', steady, '-c', 'copy', '-movflags', '+faststart', broken]);
    const bytes = await readFile(broken);
    await writeFile(broken, bytes.subarray(0, bytes.length - 300));
    const clip = await openClip(broken);
    const { frames, failed } = await readFrames(clip, [0, 5, 59], jpeg);
    expect(frames.map(({ facts }) => facts.frameNumber)).toEqual([1, 6]);
    expect(failed).toEqual([{ frameIndex: 59, frameNumber: 60, startTime: expect.closeTo(59 / 30, 4), message: expect.any(String) }]);
    // On its own it is looked for near its place in the file first, and then from the start.
    expect(await readFrames(clip, [59], jpeg)).toMatchObject({ frames: [], failed: [{ frameNumber: 60 }] });
  });

  it('stops when told to', async () => {
    const stop = new AbortController();
    const reading = readFrames(await openClip(steady), [3], jpeg, stop.signal);
    stop.abort();
    await expect(reading).rejects.toThrow(/abort/i);
  });
});

describe('pictureFilters', () => {
  const plain = { matrix: 'bt709', transfer: 'bt709', primaries: 'bt709', range: 'tv' };
  const size = { width: 64, height: 36 };

  it('brings HDR and wide colour into standard colour', async () => {
    for (const [name, tags] of [
      ['hlg.mp4', ['-color_trc', 'arib-std-b67', '-color_primaries', 'bt2020', '-colorspace', 'bt2020nc']],
      ['p3.mp4', ['-color_trc', 'bt709', '-color_primaries', 'smpte432', '-colorspace', 'bt709']],
    ] as const) {
      const clip = await openClip(await makeClip(dir, name, { frames: 60, output: tags }));
      const { frames } = await readFrames(clip, [0, 30, 59], { ...jpeg, format: 'png' });
      const means = [];
      for (const { facts, bytes } of frames) {
        const file = join(dir, `${name}-${facts.frameNumber}.png`);
        await writeFile(file, bytes);
        const rgb = await pixels(file);
        // Grey stays grey.
        expect(Math.max(...rgb) - Math.min(...rgb)).toBeLessThan(4);
        means.push(rgb[0]!);
      }
      expect(means[0]).toBeLessThan(4);
      expect(means[1]).toBeGreaterThan(60);
      expect(means[2]).toBeGreaterThan(means[1]! + 40);
    }
  });

  it('assumes what a player does of a file that says nothing', () => {
    const silent = { matrix: 'unknown', transfer: 'unknown', primaries: 'unknown', range: 'unknown' };
    expect(pictureFilters(silent, 480, size, RAW_RGB)[0]).toContain('in_color_matrix=bt601');
    expect(pictureFilters(silent, 1080, size, RAW_RGB)[0]).toContain('in_color_matrix=bt709');
    expect(pictureFilters({ ...plain, matrix: 'gbr' }, 1080, size, RAW_RGB)[0]).not.toContain('in_color_matrix');
  });
});

describe('encodingFor', () => {
  it('makes files the size a browser would for the same quality', () => {
    const scale = (quality: number): string | undefined => encodingFor(formatById('jpeg'), quality).codec.at(-1);
    expect([100, 90, 85, 75, 50, 30].map(scale)).toEqual(['1', '1', '2', '3', '5', '8']);
  });
});

describe('pickFrames', () => {
  const numbers = async (selection: Selection, path = steady): Promise<number[]> =>
    pickFrames(await openClip(path), selection).map((index) => index + 1);

  it('takes numbers, times, and spreads over a range', async () => {
    expect(await numbers({ frames: '54, 1,3-5,4' })).toEqual([1, 3, 4, 5, 54]);
    expect(await numbers({ times: '0,0:01.000,1.99' })).toEqual([1, 31, 60]);
    expect(await numbers({ count: 4 })).toEqual([1, 16, 31, 46]);
    expect(await numbers({ interval: 0.5, start: '1' })).toEqual([31, 46]);
    expect(await numbers({ everyFrame: true })).toHaveLength(60);
    expect(await numbers({ start: '0.5', end: '0.6' })).toEqual([16, 17, 18, 19]);
    expect(await numbers({ start: '1', end: '1.01' })).toEqual([31]);
    // By the file's own times: the 30th frame starts at (20 + 9 × 3) / 30 s.
    expect(await numbers({ times: '1.57' }, varying)).toEqual([30]);
  });

  it('explains what it can\'t do', async () => {
    const refusals: ReadonlyArray<[Selection, RegExp]> = [
      [{}, /^Say which frames/],
      [{ frames: '1', count: 3 }, /one way at a time, not by frames and count/],
      [{ frames: '1', start: '1' }, /start and an end go with/],
      [{ frames: '0' }, /no frame 0: the clip's frames are 1 to 60/],
      [{ frames: '5-3' }, /no frame 5-3/],
      [{ frames: '61' }, /no frame 61/],
      [{ frames: 'x' }, /"x" is not a frame number/],
      [{ frames: ',' }, /No frames asked for/],
      [{ times: '3' }, /past the end of the clip/],
      [{ start: '3' }, /The start is past the end/],
      [{ start: '1', end: '0.5' }, /start has to be before the end/],
      [{ interval: 0 }, /interval has to be more than 0/],
      [{ count: 1.5 }, /count has to be a whole number/],
    ];
    for (const [selection, message] of refusals) await expect(numbers(selection)).rejects.toThrow(message);
  });

  it('reads times as the app writes them', () => {
    expect(['12.5', '.5', '0:12.500', '1:02:03.25'].map(parseTime)).toEqual([12.5, 0.5, 12.5, 3723.25]);
    for (const text of ['', '1:2:3:4', '-1', '1s']) expect(() => parseTime(text)).toThrow(/is not a time/);
  });
});

describe('saveFrames', () => {
  const manifestIn = async (folder: string): Promise<Manifest> => JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')) as Manifest;

  it('names files as the app does, describes them, and adds to what is there', async () => {
    const clip = await openClip(steady);
    const folder = join(dir, 'saved');
    await saveFrames(clip, [53], jpeg, folder);
    await saveFrames(clip, [0], { ...jpeg, format: 'png', maxEdge: 32 }, folder);
    expect((await readdir(folder)).sort()).toEqual(['manifest.json', 'steady_001_00h00m00s000.png', 'steady_054_00h00m01s767.jpg']);
    expect(await shadeOf(join(folder, 'steady_054_00h00m01s767.jpg'))).toBe(54);

    const manifest = await manifestIn(folder);
    expect(manifest).toMatchObject({ generator: 'GitFrame', version: 2, clips: [clip.facts] });
    expect(manifest.files.map(({ file, frameNumber, width, quality }) => [file, frameNumber, width, quality])).toEqual([
      ['steady_001_00h00m00s000.png', 1, 32, null],
      ['steady_054_00h00m01s767.jpg', 54, 64, 85],
    ]);
    // A frame saved again is still there once, and one that was deleted is no longer described.
    await rm(join(folder, 'steady_001_00h00m00s000.png'));
    await saveFrames(clip, [53], { ...jpeg, quality: 40 }, folder);
    expect((await manifestIn(folder)).files.map(({ file, quality }) => [file, quality])).toEqual([['steady_054_00h00m01s767.jpg', 40]]);
  });

  it('will not mix up a folder that means something else by the same names', async () => {
    const folder = join(dir, 'trimmed-frames');
    await saveFrames(await openClip(trimmed), [0], jpeg, folder);
    await expect(saveFrames(await openClip(trimmed, 'counted'), [0], jpeg, folder)).rejects.toThrow(/numbered with its cut frame dropped/);

    await mkdir(join(dir, 'other'));
    const namesake = await makeClip(join(dir, 'other'), 'trimmed.mp4', { frames: 5 });
    await expect(saveFrames(await openClip(namesake), [0], jpeg, folder)).rejects.toThrow(/another video called trimmed\.mp4/);

    for (const text of ['{"name":"someone else\'s"}', 'nothing like it']) {
      await writeFile(join(folder, 'manifest.json'), text);
      await expect(saveFrames(await openClip(trimmed), [0], jpeg, folder)).rejects.toThrow(/is not GitFrame's/);
    }
  });
});

describe('contactSheet', () => {
  it('puts each frame in its place, with something written under it', async () => {
    const clip = await openClip(steady);
    const indices = [0, 11, 23, 35, 47, 59];
    const sheet = await contactSheet(clip, indices, { format: 'png' });
    expect(sheet).toMatchObject({ mime: 'image/png', failed: [] });
    expect(sheet.frames.map(({ frameNumber }) => frameNumber)).toEqual([1, 12, 24, 36, 48, 60]);
    const file = join(dir, 'sheet.png');
    await writeFile(file, sheet.bytes);
    const rgb = await pixels(file);
    expect(rgb).toHaveLength(sheet.width * sheet.height * 3);

    const { cells, picture } = await import('../src/lib/sheet.ts').then(({ layoutSheet }) => layoutSheet(sheet.frames, clip.facts));
    const area = (x: number, y: number, width: number, height: number): Buffer =>
      Buffer.concat(Array.from({ length: height }, (_, row) => rgb.subarray(((y + row) * sheet.width + x) * 3, ((y + row) * sheet.width + x + width) * 3)));
    for (const [n, { x, y }] of cells.entries()) {
      expect(await shadeOf(area(x, y, picture.width, picture.height))).toBe(indices[n]! + 1);
      const strip = area(x, y + picture.height, picture.width, 6);
      expect(Math.max(...strip)).toBeGreaterThan(Math.min(...strip) + 60);
    }
  });

  it('holds 100 frames at most', async () => {
    const clip = await openClip(steady);
    await expect(contactSheet(clip, Array.from({ length: 101 }, (_, i) => i))).rejects.toThrow(/101 frames are too many/);
  });
});

describe('the command line', () => {
  const parsed = async (...args: string[]): Promise<Record<string, unknown>> => JSON.parse((await runCommand(args)).output) as Record<string, unknown>;

  it('prints facts, saves frames and makes sheets', async () => {
    expect(await parsed('info', steady)).toMatchObject({ frameCount: 60, codec: 'H.264' });
    expect(await parsed('info', trimmed, '--cut-frame', 'counted')).toMatchObject({ frameCount: 50, cutFrame: 'counted' });
    const folder = join(dir, 'by-command');
    expect(await parsed('extract', steady, '--frames', '1,54', '--format', 'webp', '--max-edge', '32', '--out', folder)).toEqual({
      folder,
      manifest: join(folder, 'manifest.json'),
      saved: 2,
      failed: [],
    });
    expect((await readdir(folder)).filter((name) => name.endsWith('.webp'))).toHaveLength(2);
    const file = join(dir, 'by-command.jpg');
    expect(await parsed('sheet', steady, '--out', file)).toMatchObject({ file, failed: [], frames: { length: 24 } });
    expect(await parsed('sheet', steady, '--frames', '1-3', '--max-edge', '300', '--out', file)).toMatchObject({ frames: { length: 3 } });
  });

  it('explains itself, and what is wrong with a command', async () => {
    for (const args of [[], ['help'], ['extract', '--help']]) expect((await runCommand(args)).output).toMatch(/^Usage/);
    const refusals: ReadonlyArray<[string[], RegExp]> = [
      [['grab', steady], /no command "grab"/],
      [['info'], /takes one video, not 0/],
      [['info', steady, '--count', '3'], /Unknown option '--count'/],
      [['extract', steady, '--count', 'x'], /--count has to be a number of 1 or more, not "x"/],
      [['extract', steady, '--count', '2', '--quality', '101'], /--quality has to be a number from 1 to 100/],
      [['extract', steady, '--count', '2', '--format', 'gif'], /--format has to be one of png, jpeg, webp/],
      [['sheet', steady, '--out', 'sheet.gif'], /--out has to end in/],
    ];
    for (const [args, message] of refusals) await expect(runCommand(args)).rejects.toThrow(message);
  });

  it('runs under plain Node, with exit codes to go by', async () => {
    const tool = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((done) => {
        execFile(process.execPath, [resolve('src/cli/gitframe.ts'), ...args], (error, stdout, stderr) =>
          done({ code: Number(error?.code ?? 0), stdout, stderr }),
        );
      });
    const [good, wrong, gone] = await Promise.all([tool('info', steady), tool('extract', steady), tool('info', 'none.mp4')]);
    expect(good).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(good.stdout)).toMatchObject({ frameCount: 60 });
    expect(wrong).toMatchObject({ code: 2, stdout: '', stderr: expect.stringMatching(/^Say which frames/) });
    expect(gone).toMatchObject({ code: 1, stdout: '', stderr: 'No such file: none.mp4\n' });
  });
});
