// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 20_000 });

import { type AppHandle, type UiDeps, createApp } from '../src/app/ui.ts';
import type { FrameTiming } from '../src/lib/mp4.ts';
import { frameFacts, settingsFromQuery, settingsProblems, toBase64 } from '../src/lib/script.ts';
import type { Frame } from '../src/lib/store.ts';
import { type FakeMedia, fixturePath, mountMarkup, patchVideo, setFiles, tick } from './helpers/dom.ts';
import { FakeCanvas } from './helpers/fakes.ts';
import { readZip } from './helpers/zip.ts';

interface Harness {
  app: AppHandle;
  api: AppHandle['script'];
  media: FakeMedia;
  video: HTMLVideoElement;
  downloads: Blob[];
  click: (id: string) => void;
  text: (id: string) => string | null;
  active: (group: string) => string | null | undefined;
  /** Pick files without the browser having read anything of them yet. */
  pick: (...names: string[]) => void;
  metadata: (duration?: number) => void;
  load: (name?: string, duration?: number) => Promise<void>;
}

let open: AppHandle | null = null;
afterEach(() => {
  open?.destroy();
  open = null;
});

function setup(deps: Partial<UiDeps> = {}): Harness {
  mountMarkup(document);
  const video = document.getElementById('video') as HTMLVideoElement;
  const media = patchVideo(video);
  const downloads: Blob[] = [];
  let urls = 0;
  const app = createApp({
    document,
    createObjectURL: () => `blob:${(urls += 1)}`,
    revokeObjectURL: () => {},
    triggerDownload: (blob) => downloads.push(blob),
    createCanvas: () => new FakeCanvas(),
    yieldToUi: () => Promise.resolve(),
    now: () => 0,
    ...deps,
  });
  open = app;
  const byId = (id: string): HTMLElement => document.getElementById(id)!;
  const pick = (...names: string[]): void => {
    const input = byId('file-input') as HTMLInputElement;
    setFiles(input, names.map((name) => new File(['data'], name, { type: 'video/mp4' })));
    input.dispatchEvent(new Event('change'));
  };
  const metadata = (duration = 10): void => {
    media.setDuration(duration);
    media.emitMetadata();
  };
  return {
    app,
    api: app.script,
    media,
    video,
    downloads,
    click: (id) => byId(id).click(),
    text: (id) => byId(id).textContent,
    active: (group) => byId(group).querySelector('.is-active')?.textContent,
    pick,
    metadata,
    async load(name = 'My Clip.mp4', duration = 10) {
      pick(name);
      metadata(duration);
      await app.script.ready();
    },
  };
}

const at30 = (): Promise<FrameTiming> => Promise.resolve({ fps: 30, constant: true, frames: 300 });

describe('settingsFromQuery', () => {
  it('reads a preset link', () => {
    expect(settingsFromQuery('?format=jpeg&quality=85&maxEdge=720&colour=srgb')).toEqual({
      settings: { formatId: 'jpeg', quality: 0.85, maxEdge: 720, colour: 'srgb' },
      problems: [],
    });
    expect(settingsFromQuery('?mode=count&count=12&interval=0.5').settings).toEqual({
      mode: 'count',
      frameCount: 12,
      intervalSeconds: 0.5,
    });
  });

  it('changes nothing without settings in it', () => {
    for (const search of ['', '?', '?utm_source=x&toString=1&fps=60&start=3']) {
      expect(settingsFromQuery(search)).toEqual({ settings: {}, problems: [] });
    }
  });

  it('leaves out what is not valid and keeps the rest', () => {
    const { settings, problems } = settingsFromQuery('?format=gif&quality=&maxEdge=&count=2.5&colour=srgb');
    expect(settings).toEqual({ colour: 'srgb' });
    expect(problems).toEqual([
      'format must be one of png, jpeg, webp, not "gif"',
      'quality must be a whole number from 30 to 100, not ""',
      'maxEdge must be one of 0, 1920, 1280, 720, not ""',
      'count must be a whole number from 1 to 300, not 2.5',
    ]);
  });
});

describe('settingsProblems', () => {
  it('names every setting that is wrong', () => {
    expect(settingsProblems({ quality: 0.85, color: 'srgb', toString: 1, fps: '30', start: -1, end: Number.NaN })).toEqual([
      'quality must be a whole number from 30 to 100, not 0.85',
      expect.stringMatching(/^color is not a setting; the settings are format, quality, /),
      expect.stringMatching(/^toString is not a setting/),
      'fps must be a number from 1 to 240, not "30"',
      'start must be a time in seconds, not -1',
      'end must be a time in seconds, not NaN',
    ]);
    expect(settingsProblems({ end: null, start: 0 })).toEqual([]);
    for (const value of [null, 'png', ['png']]) expect(settingsProblems(value)).toEqual(['settings must be an object']);
  });
});

describe('frameFacts', () => {
  const frame = (type: string, ext: string): Frame => ({
    id: 'f1', time: 0.05, frameTime: 1 / 30, frameIndex: 1, frameCount: 300, blob: new Blob(['abc'], { type }),
    url: 'blob:1', width: 720, height: 405, ext, quality: 0.85, colour: 'p3', videoKey: '4:a.mp4', source: 'a',
    signature: '',
  });

  it('says what the browser wrote, not what it was asked for', () => {
    expect(frameFacts(frame('image/webp', 'webp'))).toMatchObject({ format: 'webp', mime: 'image/webp', quality: 85 });
    // A browser with no WebP encoder hands back a PNG.
    expect(frameFacts(frame('image/png', 'webp'))).toMatchObject({ format: 'png', mime: 'image/png', quality: null });
    expect(frameFacts(frame('', 'jpg'))).toMatchObject({ format: 'jpeg', mime: 'image/jpeg', quality: 85 });
  });
});

describe('toBase64', () => {
  it('joins the pieces of a big file', async () => {
    const bytes = Uint8Array.from({ length: 100_001 }, (_, i) => (i * 31) % 256);
    expect(await toBase64(new Blob([bytes]))).toBe(Buffer.from(bytes).toString('base64'));
    expect(await toBase64(new Blob([]))).toBe('');
  });
});

describe('ready and getClip', () => {
  it('waits for the browser and for the file\'s own frame rate', async () => {
    let timing!: (value: FrameTiming) => void;
    const h = setup({ readFrameTiming: () => new Promise((resolve) => (timing = resolve)) });
    expect(h.api.getClip()).toBeNull();
    await expect(h.api.ready()).rejects.toThrow('No video loaded');

    h.pick('Beach Day.mp4');
    const seen = vi.fn();
    const ready = h.api.ready().then(seen);
    h.metadata();
    await tick();
    expect(seen).not.toHaveBeenCalled();
    expect(h.api.getClip()).toBeNull();

    timing({ fps: 25, constant: false, frames: 250 });
    await ready;
    const facts = {
      id: '4:Beach Day.mp4', name: 'Beach Day.mp4', bytes: 4, duration: 10, width: 1920, height: 1080,
      fps: 25, fpsSource: 'file', variableRate: true, frameCount: 250, cutFrame: null, codec: null, codecId: null,
    };
    expect(seen).toHaveBeenCalledWith(facts);
    expect(h.api.getClip()).toEqual(facts);
  });

  it('says when the frame rate is only assumed', async () => {
    const h = setup();
    await h.load();
    expect(h.api.getClip()).toMatchObject({ fps: 30, fpsSource: 'assumed' });
    h.api.setSettings({ fps: 60 });
    expect(h.api.getClip()).toMatchObject({ fps: 60, fpsSource: 'user', frameCount: 600 });
  });

  it('rejects, before or after the fact, for a video that will not play', async () => {
    const h = setup();
    h.pick('bad.mp4');
    const waiting = expect(h.api.ready()).rejects.toThrow("couldn't be decoded");
    await tick();
    h.media.emitError();
    await waiting;
    await expect(h.api.ready()).rejects.toThrow("couldn't be decoded");
    expect(h.api.getClip()).toBeNull();
    await h.load('good.mp4');
    expect(h.api.getClip()!.name).toBe('good.mp4');
  });

  it('rejects a video whose sound plays but whose picture the browser can\'t decode', async () => {
    const h = setup();
    h.media.setSize(0, 0);
    h.pick('hevc.mov');
    h.metadata();
    const waiting = expect(h.api.ready()).rejects.toThrow("can't show that video's format");
    await tick();
    expect(h.api.getClip()).toBeNull();
    h.video.dispatchEvent(new Event('loadeddata'));
    await waiting;
    expect(h.text('load-error')).toBe("This browser can't show that video's format. Try a different video.");
    expect(document.getElementById('workspace')!.hidden).toBe(true);
    // Nothing left behind to play its sound.
    expect(h.video.hasAttribute('src')).toBe(false);
    await expect(h.api.extract()).rejects.toThrow("can't show that video's format");
    h.media.setSize(1920, 1080);
    await h.load('good.mp4');
    expect(h.api.getClip()!.name).toBe('good.mp4');
  });

  it('names the codec of a video it turns down', async () => {
    const hevc = new File([readFileSync(fixturePath('hevc-main10.mp4'))], 'IMG_0001.MOV');
    const h = setup();
    const input = document.getElementById('file-input') as HTMLInputElement;
    const pick = (...files: File[]): void => {
      setFiles(input, files);
      input.dispatchEvent(new Event('change'));
    };
    h.media.setSize(0, 0);
    pick(hevc);
    h.metadata();
    h.video.dispatchEvent(new Event('loadeddata'));
    await expect(h.api.ready()).rejects.toThrow("This browser can't show HEVC video");
    pick(hevc);
    h.media.emitError();
    await expect(h.api.ready()).rejects.toThrow("That HEVC video couldn't be decoded");
    expect(h.text('load-error')).toBe("That HEVC video couldn't be decoded. Try a different video.");

    pick(hevc, new File(['data'], 'good.mp4'));
    h.media.emitError();
    await vi.waitFor(() => expect(h.text('toast')).toBe("Skipped IMG_0001.MOV: its HEVC video couldn't be decoded"));
  });

  it('says what codec a video it can use is in', async () => {
    const h = setup();
    const input = document.getElementById('file-input') as HTMLInputElement;
    setFiles(input, [new File([readFileSync(fixturePath('hevc-main10.mp4'))], 'a.mp4')]);
    input.dispatchEvent(new Event('change'));
    h.metadata();
    expect(await h.api.ready()).toMatchObject({ codec: 'HEVC', codecId: expect.stringMatching(/^hvc1\.2\./) });
  });

  it.each(['resize', 'loadeddata'])('takes a video whose size the browser only knows by %s', async (event) => {
    const h = setup();
    h.media.setSize(0, 0);
    h.pick('late.mov');
    h.metadata();
    const ready = h.api.ready();
    h.media.setSize(1080, 1920);
    h.video.dispatchEvent(new Event(event));
    expect(await ready).toMatchObject({ width: 1080, height: 1920 });
    expect(h.text('video-meta')).toBe('1080×1920 · 0:10');
  });

  it('goes on to the next of several videos when one will not play', async () => {
    const h = setup();
    h.pick('bad.mp4', 'good.mp4');
    const ready = h.api.ready();
    h.media.emitError();
    await tick();
    h.metadata();
    expect((await ready).name).toBe('good.mp4');
  });
});

describe('a clip the browser may lay out in two ways', () => {
  // The file cuts into its first frame; Chromium drops that frame (see FrameTiming.trimmed).
  const file = Float64Array.from([-0.0183, 0.015, 0.0483, 0.0817, 0.115]);
  const trimmed = Float64Array.from([0, 0.0333, 0.0667, 0.1]);
  const readFrameTiming = (): Promise<FrameTiming> =>
    Promise.resolve({ fps: 30, constant: true, frames: 5, starts: file, end: 0.1483, trimmed: { starts: trimmed, end: 0.1333 } });

  /** Paint what a browser using `starts` would, a moment after each request. */
  function paint(h: Harness, starts: Float64Array): void {
    h.video.requestVideoFrameCallback = (callback) => {
      setTimeout(() => {
        const mediaTime = [...starts].reverse().find((start) => start <= h.video.currentTime + 1e-9) ?? starts[0]!;
        callback(0, { mediaTime } as VideoFrameCallbackMetadata);
      }, 0);
      return 1;
    };
  }

  it.each([
    ['Chromium', trimmed, 4, 'dropped'],
    ['Safari', file, 5, 'counted'],
  ])('is settled the way %s does it before a script gets to extract', async (_browser, starts, frames, cutFrame) => {
    const h = setup({ readFrameTiming });
    paint(h, starts);
    await h.load('trim.mp4', 0.15);
    expect(h.api.getClip()).toMatchObject({ frameCount: frames, cutFrame });
    expect(h.video.currentTime).toBe(0);
    h.api.setSettings({ mode: 'every-frame' });
    const { added } = await h.api.extract();
    expect(added.map((frame) => frame.startTime)).toEqual([...starts].map((start) => Math.max(0, start)));
  });

  it.each(['grab-btn', 'auto-btn'])('is settled before the first capture by hand (%s)', async (button) => {
    const h = setup({ readFrameTiming });
    paint(h, trimmed);
    h.pick('trim.mp4');
    h.metadata(0.15);
    await tick();
    h.video.currentTime = 0.05;
    h.click(button);
    await h.app.whenIdle();
    expect(h.api.getFrames()[0]!.frameCount).toBe(4);
  });

  it('is settled even when the cut is half-way through a frame', async () => {
    // The middle of each frame as the file has it is where Chromium changes
    // frame, and rounding there can leave the earlier one on show.
    const half = Float64Array.from([-1 / 60, 1 / 60, 3 / 60, 5 / 60, 7 / 60]);
    const whole = Float64Array.from([0, 2 / 60, 4 / 60, 6 / 60]);
    const h = setup({
      readFrameTiming: () =>
        Promise.resolve({ fps: 30, constant: true, frames: 5, starts: half, end: 9 / 60, trimmed: { starts: whole, end: 8 / 60 } }),
    });
    paint(h, whole.map((start) => start + 1e-5));
    await h.load('trim.mp4', 0.15);
    expect(h.api.getClip()!.frameCount).toBe(4);
  });

  it('keeps the file\'s layout when the seek to find out fails', async () => {
    const h = setup({ readFrameTiming });
    paint(h, trimmed);
    h.pick('trim.mp4');
    h.metadata(0.15);
    await tick();
    const ready = h.api.ready();
    await Promise.resolve();
    h.media.emitError();
    await expect(ready).rejects.toThrow("couldn't be decoded");
  });
});

describe('getSettings and setSettings', () => {
  it('starts from the defaults, and from a link\'s settings', () => {
    expect(setup().api.getSettings()).toEqual({
      format: 'jpeg', quality: 100, maxEdge: 0, colour: 'srgb', mode: 'interval', interval: 1, count: 24, fps: 30, start: 0, end: null,
    });
    const h = setup({ initialSettings: { quality: 0.85, maxEdge: 720, colour: 'p3' } });
    // Wide colour in a link is no use to a browser that can't draw it.
    expect(h.api.getSettings()).toMatchObject({ quality: 85, maxEdge: 720, colour: 'srgb' });
    expect(h.active('size-group')).toBe('720');
    expect(h.text('quality-value')).toBe('85%');
  });

  it('changes the settings on screen', async () => {
    const h = setup({ createCanvas: () => new FakeCanvas({ wideColour: true }), readFrameTiming: at30 });
    await h.load();
    const changed = h.api.setSettings({
      format: 'webp', quality: 70, maxEdge: 1280, colour: 'p3', mode: 'count', count: 5, interval: 2, start: 2.01, end: 4,
    });
    expect(changed).toEqual({
      format: 'webp', quality: 70, maxEdge: 1280, colour: 'p3', mode: 'count', count: 5, interval: 2, fps: 30, start: 2, end: 4,
    });
    expect(h.active('format-group')).toBe('WebP');
    expect(h.active('size-group')).toBe('1280');
    expect(h.active('colour-group')).toBe('Wide (P3)');
    expect(h.text('quality-value')).toBe('70%');
    expect((document.getElementById('count-input') as HTMLInputElement).value).toBe('5');
    expect(h.text('range-start-time')).toBe('0:02.000');
    expect(h.text('range-end-time')).toBe('0:04.000');
    expect(h.text('plan-summary')).toBe('5 frames · 1280×720');
    // Handing the settings straight back changes nothing, the file's frame rate included.
    expect(h.api.setSettings(changed)).toEqual(changed);
    expect(h.api.getClip()!.fpsSource).toBe('file');
    expect(h.api.setSettings({ start: 0, end: null })).toMatchObject({ start: 0, end: null });
  });

  it('throws, and changes none of them, when one is invalid', async () => {
    const h = setup();
    const before = h.api.getSettings();
    expect(() => h.api.setSettings({ format: 'png', quality: 20, maxEdge: 700 })).toThrow(
      'Invalid settings: quality must be a whole number from 30 to 100, not 20; maxEdge must be one of 0, 1920, 1280, 720, not 700',
    );
    expect(() => h.api.setSettings({ format: 'png', colour: 'p3' })).toThrow('not supported by this browser');
    expect(() => h.api.setSettings({ format: 'png', start: 1 })).toThrow('need a loaded video');
    await h.load();
    expect(() => h.api.setSettings({ format: 'png', end: 11 })).toThrow('end must be within the clip (10 s), not 11');
    expect(() => h.api.setSettings({ format: 'png', start: 5, end: 5 })).toThrow('start must be before end');
    expect(h.api.getSettings()).toEqual(before);
    expect(h.active('format-group')).toBe('JPG');
  });

  it('keeps an every-frame range to what one run can hold, following the start', async () => {
    const h = setup({ readFrameTiming: at30 });
    await h.load('long.mp4', 60);
    const first = h.api.setSettings({ mode: 'every-frame' });
    expect(first.end).toBeCloseTo(299 / 30, 9);
    const moved = h.api.setSettings({ start: 20 });
    expect(moved.start).toBe(20);
    expect(moved.end).toBeCloseTo((600 + 299) / 30, 9);
    // The rate set in the same call is the one the range is measured by.
    expect(h.api.setSettings({ fps: 10, start: 1.05, end: 2 })).toMatchObject({ fps: 10, start: 1, end: 2 });
  });
});

describe('extract and the frames', () => {
  it('runs the Extract button\'s run and hands back what it added', async () => {
    const h = setup({ readFrameTiming: at30 });
    await h.load();
    h.api.setSettings({ mode: 'count', count: 4, maxEdge: 720, quality: 85, end: 2 });
    const summary = await h.api.extract();
    expect(summary).toMatchObject({ alreadyInGallery: [], failed: [], cancelled: false, requested: 4, truncated: false });
    expect(summary.added).toEqual(h.api.getFrames());
    expect(summary.added.map((frame) => frame.frameIndex)).toEqual([0, 15, 30, 45]);
    expect(summary.added[1]).toEqual({
      id: 'f2', clip: '4:My Clip.mp4', frameIndex: 15, frameNumber: 16, frameCount: 300, startTime: 0.5, captureTime: expect.closeTo(15.5 / 30, 9),
      width: 720, height: 405, bytes: 8, format: 'jpeg', mime: 'image/jpeg', quality: 85, colour: 'srgb',
    });
    expect(h.text('gallery-count')).toBe('4');

    const { base64, ...facts } = await h.api.getFrame('f2');
    expect(facts).toEqual(summary.added[1]);
    expect(Buffer.from(base64, 'base64')).toEqual(Buffer.alloc(8, 7));
    expect(h.api.getBlob('f2')).toBe(h.app.store.get('f2')!.blob);
    await expect(h.api.getFrame('f99')).rejects.toThrow('No frame f99');
    expect(() => h.api.getBlob('f99')).toThrow('No frame f99');
  });

  it('reports frames the gallery already had instead of adding them again', async () => {
    const h = setup({ readFrameTiming: at30 });
    await h.load();
    h.api.setSettings({ mode: 'count', count: 2 });
    const { added } = await h.api.extract();
    h.api.setSettings({ format: 'png' });
    expect(await h.api.extract()).toMatchObject({ added: [], alreadyInGallery: added });
    h.api.setSettings({ count: 4 });
    const more = await h.api.extract();
    expect(more.alreadyInGallery).toEqual(added);
    expect(more.added.map((frame) => frame.format)).toEqual(['png', 'png']);
  });

  it('says when the captures were thinned out to fit one run', async () => {
    const h = setup({ readFrameTiming: at30 });
    await h.load('long.mp4', 400);
    expect(h.text('plan-summary')).toContain('capped from 400');
    // One frame of the plan is enough here: stop straight away.
    const run = h.api.extract();
    await tick();
    h.click('cancel-btn');
    expect(await run).toMatchObject({ requested: 400, truncated: true, cancelled: true });
  });

  it('refuses to change settings under a run', async () => {
    const h = setup({ readFrameTiming: at30 });
    await h.load();
    h.api.setSettings({ mode: 'count', count: 2 });
    const run = h.api.extract();
    await tick();
    expect(() => h.api.setSettings({ format: 'png' })).toThrow('during a run');
    await run;
    expect(h.api.setSettings({ format: 'png' }).format).toBe('png');
  });

  it('rejects when there is nothing it can run', async () => {
    const h = setup({ readFrameTiming: at30 });
    await expect(h.api.extract()).rejects.toThrow('No video loaded');
    await h.load();
    h.app.settings.rangeStart = 5;
    h.app.settings.rangeEnd = 4;
    await expect(h.api.extract()).rejects.toThrow('Start must be before end');
    h.app.settings.rangeStart = 0;
    h.app.settings.rangeEnd = 0;
    vi.spyOn(h.app.store, 'isFull', 'get').mockReturnValue(true);
    await expect(h.api.extract()).rejects.toThrow('Frame limit reached');
    vi.restoreAllMocks();
    vi.spyOn(h.app.store, 'addMany').mockImplementation(() => {
      throw new Error('out of memory');
    });
    await expect(h.api.extract()).rejects.toThrow('out of memory');
    vi.restoreAllMocks();
  });
});

describe('contactSheet', () => {
  /** The app with a clip loaded, and the canvases made since. */
  async function loaded(deps: Partial<UiDeps> = {}): Promise<Harness & { canvases: FakeCanvas[] }> {
    const canvases: FakeCanvas[] = [];
    const h = setup({
      readFrameTiming: at30,
      createCanvas: () => {
        canvases.push(new FakeCanvas());
        return canvases.at(-1)!;
      },
      ...deps,
    });
    await h.load();
    canvases.length = 0;
    return { ...h, canvases };
  }

  it('draws frames from all over the clip, labelled, and touches nothing else', async () => {
    const { api, app, canvases, media, video, text } = await loaded();
    video.currentTime = 3;
    const settings = api.getSettings();
    media.seeks.length = 0;
    const sheet = await api.contactSheet();

    expect(sheet).toMatchObject({ mime: 'image/jpeg', failed: [] });
    expect(sheet.frames).toHaveLength(24);
    expect(sheet.frames.slice(0, 2)).toEqual([
      { frameIndex: 0, frameNumber: 1, startTime: 0 },
      { frameIndex: 12, frameNumber: 13, startTime: 0.4 },
    ]);
    expect(atob(sheet.base64)).toHaveLength(8);
    const [canvas] = canvases;
    expect(canvases).toHaveLength(1);
    expect(canvas!.context.draws).toHaveLength(24);
    expect(canvas!.context.texts.slice(0, 4)).toEqual(['#1', '0:00.000', '#13', '0:00.400']);
    expect(canvas).toMatchObject({ lastType: 'image/jpeg', lastQuality: 0.85, width: 0, height: 0 });
    expect(canvas!.sizes[0]).toEqual({ width: sheet.width, height: sheet.height });

    expect(app.store.count).toBe(0);
    expect(api.getSettings()).toEqual(settings);
    expect(media.seeks).toHaveLength(25);
    expect(video.currentTime).toBe(3);
    expect(document.getElementById('progress-overlay')!.hidden).toBe(true);
    expect(text('last-run')).toBe('');
  });

  it('takes a range, a number of frames and a size', async () => {
    const { api } = await loaded();
    const sheet = await api.contactSheet({ count: 3, start: 1, end: 2, maxEdge: 600 });
    expect(sheet.frames.map(({ frameNumber }) => frameNumber)).toEqual([31, 41, 51]);
    expect(Math.max(sheet.width, sheet.height)).toBeLessThanOrEqual(600);
  });

  it('leaves the place of a frame it could not get empty', async () => {
    const { api, video } = await loaded({ timers: { setTimeout: (run) => setTimeout(run, 5), clearTimeout: (id) => clearTimeout(id as never) } });
    const time = Object.getOwnPropertyDescriptor(video, 'currentTime')!;
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: time.get,
      // Going to the second of the three never ends.
      set: (value: number) => {
        if (value < 3 || value > 4) time.set!.call(video, value);
      },
    });
    const { frames, failed } = await api.contactSheet({ count: 3 });
    expect(frames).toHaveLength(3);
    expect(failed).toEqual([{ ...frames[1], message: expect.stringMatching(/^Timed out/) }]);
  });

  it('rejects with the reason when there is no sheet to give', async () => {
    const { api, click } = await loaded({ yieldToUi: () => new Promise((done) => setTimeout(done, 0)) });
    await expect(api.contactSheet({ count: 0, maxEdge: 10, frames: '1' } as never)).rejects.toThrow(
      'Invalid options: count must be a whole number from 1 to 100, not 0; maxEdge must be a whole number from 200 to 4096, not 10; ' +
        'frames is not an option; the options are count, start, end, maxEdge',
    );
    await expect(api.contactSheet({ start: 99 })).rejects.toThrow(/start must be within the clip/);
    await expect(api.contactSheet({ start: 5, end: 1 })).rejects.toThrow('start must be before end');
    const stopped = api.contactSheet();
    await vi.waitFor(() => expect(document.getElementById('progress-overlay')!.hidden).toBe(false));
    click('cancel-btn');
    await expect(stopped).rejects.toThrow('The contact sheet was cancelled');

    open!.destroy();
    for (const [options, message] of [[{ nullBlob: true }, 'Could not encode the sheet'], [{ noContext: true }, 'Canvas 2D context unavailable']] as const) {
      const broken = await loaded({ createCanvas: () => new FakeCanvas(options) });
      await expect(broken.api.contactSheet()).rejects.toThrow(message);
    }
  });
});

describe('the manifest in a ZIP', () => {
  it('describes every file and each clip they came from', async () => {
    const h = setup({ readFrameTiming: at30 });
    h.api.setSettings({ mode: 'count', count: 2, quality: 85 });
    await h.load('Beach Day.mov');
    await h.api.extract();
    // Settings changed since don't rewrite what a frame was captured with.
    h.api.setSettings({ format: 'png' });
    await h.load('Dog.mp4', 4);
    await h.api.extract();
    h.click('download-zip');
    await h.app.whenIdle();

    const entries = await readZip(h.downloads[0]!);
    const manifest = JSON.parse(new TextDecoder().decode(entries.at(-1)!.data));
    expect(manifest).toMatchObject({ generator: 'GitFrame', version: 2 });
    expect(manifest.clips).toEqual([
      expect.objectContaining({ id: '4:Beach Day.mov', name: 'Beach Day.mov', duration: 10, fps: 30, frameCount: 300 }),
      expect.objectContaining({ id: '4:Dog.mp4', name: 'Dog.mp4', duration: 4, fps: 30, frameCount: 120 }),
    ]);
    const frames = h.api.getFrames().map(({ id, ...facts }) => ({ id, facts }));
    expect(manifest.files).toEqual(
      frames.map(({ facts }, index) => ({ file: entries[index]!.name, ...facts })),
    );
    expect(manifest.files.map((file: { format: string; quality: number | null }) => [file.format, file.quality])).toEqual([
      ['jpeg', 85], ['jpeg', 85], ['png', null], ['png', null],
    ]);
  });
});
