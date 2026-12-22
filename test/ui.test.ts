// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// These tests drive the real capture and sharpness code over full-size frames
// under jsdom. A CI runner sharing its cores with the other test files runs
// them several times slower than a workstation (a test taking 1.1 s locally
// took 5.07 s on CI), so the 5 s default is too tight.
vi.setConfig({ testTimeout: 20_000 });

import type { TimerLike } from '../src/app/extractor.js';
import { createApp, type AppHandle, type ShareCandidate, type ShareOutcome, type UiDeps } from '../src/app/ui.js';
import { FakeCanvas } from './helpers/fakes.js';
import type { Frame } from '../src/lib/store.js';
import { mountMarkup, patchVideo, setFiles, tick, type FakeMedia } from './helpers/dom.js';

/**
 * Timers the test drives by hand, so a window that lapses on its own can be
 * made to lapse on demand. Only the app's own timers are faked; the async
 * plumbing around them keeps running on the real clock.
 */
class ManualTimers implements TimerLike {
  private nextId = 1;
  private readonly pending = new Map<number, { handler: () => void; dueAt: number }>();
  private now = 0;

  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.pending.set(id, { handler, dueAt: this.now + ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** Let `ms` elapse, firing everything that comes due. */
  advance(ms: number): void {
    this.now += ms;
    for (const [id, entry] of [...this.pending]) {
      if (entry.dueAt > this.now) continue;
      this.pending.delete(id);
      entry.handler();
    }
  }
}

interface Harness {
  app: AppHandle;
  media: FakeMedia;
  downloads: Array<{ blob: Blob; filename: string }>;
  revoked: string[];
  canvas: FakeCanvas;
  shareCalls: Array<readonly ShareCandidate[]>;
  timers?: ManualTimers;
  el: <T extends HTMLElement>(id: string) => T;
  click: (id: string) => void;
  loadVideo: (name?: string) => Promise<void>;
  /** Pick several videos at once; the first one loads. */
  loadVideos: (names: readonly string[]) => Promise<void>;
  /** Let the video that is loading report its metadata. */
  metadataArrives: () => Promise<void>;
}

function setup(
  options: {
    duration?: number;
    stall?: boolean;
    shareFiles?: (files: readonly ShareCandidate[]) => Promise<ShareOutcome>;
    timers?: ManualTimers;
    readFrameTiming?: UiDeps['readFrameTiming'];
    keepAwake?: UiDeps['keepAwake'];
    now?: UiDeps['now'];
    yieldToUi?: UiDeps['yieldToUi'];
    canShareFiles?: UiDeps['canShareFiles'];
    maxShareBytes?: number;
  } = {},
): Harness {
  mountMarkup(document);

  const downloads: Array<{ blob: Blob; filename: string }> = [];
  const revoked: string[] = [];
  const shareCalls: Array<readonly ShareCandidate[]> = [];
  const canvas = new FakeCanvas();
  let urlCounter = 0;

  const video = document.getElementById('video') as HTMLVideoElement;
  // Duration stays NaN until a file is "loaded", exactly as in a browser.
  const media = patchVideo(video, options.stall ? { stall: true } : {});

  const deps: UiDeps = {
    document,
    createObjectURL: () => `blob:${(urlCounter += 1)}`,
    revokeObjectURL: (url) => revoked.push(url),
    triggerDownload: (blob, filename) => downloads.push({ blob, filename }),
    createCanvas: () => canvas,
    yieldToUi: options.yieldToUi ?? (() => Promise.resolve()),
    // A clock that stands still unless a test moves it, so run times read 0.0 s.
    now: options.now ?? (() => 0),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.readFrameTiming ? { readFrameTiming: options.readFrameTiming } : {}),
    ...(options.keepAwake ? { keepAwake: options.keepAwake } : {}),
    ...(options.canShareFiles ? { canShareFiles: options.canShareFiles } : {}),
    ...(options.maxShareBytes ? { maxShareBytes: options.maxShareBytes } : {}),
    ...(options.shareFiles
      ? {
          shareFiles: (files: readonly ShareCandidate[]) => {
            shareCalls.push(files);
            return options.shareFiles!(files);
          },
        }
      : {}),
  };

  const app = createApp(deps);
  const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const click = (id: string): void => {
    el<HTMLButtonElement>(id).click();
  };

  return {
    app,
    media,
    downloads,
    revoked,
    canvas,
    shareCalls,
    ...(options.timers ? { timers: options.timers } : {}),
    el,
    click,
    async loadVideo(name = 'My Clip.mp4') {
      await this.loadVideos([name]);
    },
    async loadVideos(names) {
      const input = el<HTMLInputElement>('file-input');
      setFiles(input, names.map((name) => new File(['data'], name, { type: 'video/mp4' })));
      input.dispatchEvent(new Event('change'));
      await this.metadataArrives();
    },
    async metadataArrives() {
      // The decoder only reports a duration once metadata arrives.
      media.setDuration(options.duration ?? 10);
      media.emitMetadata();
      await tick();
    },
  };
}

describe('initial state', () => {
  let h: Harness;
  beforeEach(() => {
    h = setup();
  });

  it('shows only the picker', () => {
    expect(h.el('empty-state').hidden).toBe(false);
    expect(h.el('workspace').hidden).toBe(true);
    expect(h.el('gallery-section').hidden).toBe(true);
    expect(h.el('progress-overlay').hidden).toBe(true);
  });

  it('builds the format and size choosers from the shared definitions', () => {
    const formats = h.el('format-group').querySelectorAll('button');
    expect(formats).toHaveLength(3);
    expect([...formats].map((b) => b.textContent)).toEqual(['PNG', 'JPG', 'WebP']);
    // Exactly one is active, and it matches the default.
    expect(h.el('format-group').querySelectorAll('.is-active')).toHaveLength(1);
    expect(h.el('size-group').querySelectorAll('button').length).toBeGreaterThan(1);
  });

  it('cannot extract before a video is loaded', () => {
    expect(h.el<HTMLButtonElement>('auto-btn').disabled).toBe(true);
    expect(h.el('plan-summary').textContent).toBe('Load a video first');
  });

  it('throws a clear error when the markup is missing an element', () => {
    document.getElementById('grab-btn')?.remove();
    expect(() =>
      createApp({
        document,
        createObjectURL: () => 'blob:x',
        revokeObjectURL: () => {},
        triggerDownload: () => {},
      }),
    ).toThrow(/Missing required element #grab-btn/);
  });
});

/**
 * Move the playhead a whole second, onto the middle of the frame there (at the
 * default 30 fps), by way of the scrubber. Positions tests on distinct frames.
 */
function stepSecond(h: Harness, direction: 1 | -1 = 1): void {
  const video = h.el<HTMLVideoElement>('video');
  const second = Math.max(0, Math.floor(video.currentTime + 1e-6) + direction);
  const scrub = h.el<HTMLInputElement>('scrub');
  scrub.value = String(second + 0.5 / 30);
  scrub.dispatchEvent(new Event('input'));
  scrub.dispatchEvent(new Event('change'));
}

describe('loading a video', () => {
  it('reveals the workspace and reports the clip', async () => {
    const h = setup({ duration: 65 });
    h.click('pick-btn');
    await h.loadVideo();

    expect(h.el('empty-state').hidden).toBe(true);
    expect(h.el('workspace').hidden).toBe(false);
    expect(h.el('time-total').textContent).toBe('1:05.000');
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 1:05');
    expect(h.el<HTMLInputElement>('scrub').max).toBe('65');
    expect(h.el<HTMLButtonElement>('auto-btn').disabled).toBe(false);
  });

  it('opens the file picker from both entry points', async () => {
    const h = setup();
    const input = h.el<HTMLInputElement>('file-input');
    const spy = vi.spyOn(input, 'click').mockImplementation(() => {});

    h.click('pick-btn');
    await h.loadVideo();
    h.click('change-video');

    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('ignores a change event with no file', () => {
    const h = setup();
    const input = h.el<HTMLInputElement>('file-input');
    setFiles(input, []);
    input.dispatchEvent(new Event('change'));
    expect(h.el('workspace').hidden).toBe(true);
  });

  it('releases the previous object URL when swapping videos', async () => {
    const h = setup();
    await h.loadVideo('one.mp4');
    await h.loadVideo('two.mp4');
    expect(h.revoked).toContain('blob:1');
  });

  it('surfaces an undecodable file and returns to the picker', async () => {
    const h = setup();
    await h.loadVideo();
    h.media.emitError();

    expect(h.el('load-error').hidden).toBe(false);
    expect(h.el('load-error').textContent).toMatch(/couldn't be decoded/);
    expect(h.el('workspace').hidden).toBe(true);
    expect(h.el('empty-state').hidden).toBe(false);
  });

  it('shows the plan summary with output dimensions', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    expect(h.el('plan-summary').textContent).toBe('10 frames · 1920×1080');
  });
});

describe('transport controls', () => {
  let h: Harness;
  beforeEach(async () => {
    h = setup({ duration: 10 });
    await h.loadVideo();
  });

  it('skips 6 frames by default, onto the middle of the frame reached, without leaving the clip', () => {
    const video = h.el<HTMLVideoElement>('video');
    expect(h.el('back-skip-label').textContent).toBe('−6f');
    expect(h.el('fwd-skip-label').textContent).toBe('+6f');
    expect(h.el('fwd-skip').getAttribute('aria-label')).toBe('Forward 6 frames');
    expect(h.el('skip-6').getAttribute('aria-checked')).toBe('true');
    h.click('fwd-skip');
    expect(video.currentTime).toBeCloseTo(6.5 / 30, 6);
    h.click('back-skip');
    expect(video.currentTime).toBeCloseTo(0.5 / 30, 6);
    // Already at the first frame — cannot go negative.
    h.click('back-skip');
    expect(video.currentTime).toBeCloseTo(0.5 / 30, 6);
  });

  it('steps by single frames at the configured rate', () => {
    h.click('fwd-frame');
    const video = h.el<HTMLVideoElement>('video');
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 5);
    h.click('back-frame');
    expect(video.currentTime).toBeCloseTo(0.5 / 30, 5);
  });

  it('shows when the frame on screen starts, and which frame it is', () => {
    expect(h.el('time-current').textContent).toBe('0:00.000');
    expect(h.el('frame-count').textContent).toBe('frame 1 / 300');
    h.click('fwd-frame');
    // The playhead sits mid-frame at 0.05 s; frame 2 itself starts at 1/30 s.
    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(1.5 / 30, 6);
    expect(h.el('time-current').textContent).toBe('0:00.033');
    expect(h.el('frame-count').textContent).toBe('frame 2 / 300');
    expect(h.el('frame-count').hidden).toBe(false);
  });

  it('reaches the last frame, and stays put rather than seeking again', () => {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = '9.99';
    scrub.dispatchEvent(new Event('input'));
    scrub.dispatchEvent(new Event('change'));
    expect(h.el('frame-count').textContent).toBe('frame 300 / 300');
    h.click('fwd-frame');
    expect(h.el('time-current').textContent).toBe('0:09.967');
    // Browsers read the playhead back rounded to the microsecond.
    const video = h.el<HTMLVideoElement>('video');
    video.currentTime = Math.round(video.currentTime * 1e6) / 1e6;
    const seeks = h.media.seeks.length;
    h.click('fwd-frame');
    h.click('fwd-skip');
    expect(h.media.seeks).toHaveLength(seeks);
    expect(h.el('frame-count').textContent).toBe('frame 300 / 300');
  });

  it('marks the frame on screen when it is in the gallery', async () => {
    const mark = h.el('in-gallery');
    expect(mark.classList.contains('is-on')).toBe(false);
    expect(mark.getAttribute('aria-hidden')).toBe('true');
    h.click('fwd-frame');
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(mark.classList.contains('is-on')).toBe(true);
    expect(mark.getAttribute('aria-hidden')).toBe('false');
    h.click('fwd-frame');
    expect(mark.classList.contains('is-on')).toBe(false);
    h.click('back-frame');
    expect(mark.classList.contains('is-on')).toBe(true);
    // At other output settings it is still the same frame in the gallery.
    const sizes = h.el('size-group').querySelectorAll('button');
    (sizes[sizes.length - 1] as HTMLButtonElement).click();
    expect(mark.classList.contains('is-on')).toBe(true);
    h.click('clear-all');
    expect(mark.classList.contains('is-on')).toBe(false);
  });

  it('does not mark a frame grabbed from a different video', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.el('in-gallery').classList.contains('is-on')).toBe(true);
    await h.loadVideo('another.mp4');
    expect(h.el('in-gallery').classList.contains('is-on')).toBe(false);
  });

  it('shows the frame number of the frame on show in the viewer', async () => {
    for (let i = 0; i < 53; i += 1) h.click('fwd-frame');
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.all[0]).toMatchObject({ frameIndex: 53, frameCount: 300 });
    h.el('gallery').querySelector<HTMLElement>('.tile__view')!.click();
    expect(h.el('viewer-title').textContent).toBe('0:01.767 · frame 54 / 300');
  });

  it('labels a grab with when its frame starts', async () => {
    h.click('fwd-frame');
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.el('toast').textContent).toBe('Grabbed 0:00.033');
    expect(h.app.store.all[0]!.frameTime).toBeCloseTo(1 / 30, 9);
    expect(h.app.store.all[0]!.time).toBeCloseTo(1.5 / 30, 9);
  });

  it('switches the outer buttons to 3-frame steps and back', () => {
    const video = h.el<HTMLVideoElement>('video');
    h.click('skip-3');
    expect(h.el('back-skip-label').textContent).toBe('−3f');
    expect(h.el('fwd-skip-label').textContent).toBe('+3f');
    expect(h.el('back-skip').getAttribute('aria-label')).toBe('Back 3 frames');
    expect(h.el('skip-3').getAttribute('aria-checked')).toBe('true');
    expect(h.el('skip-6').getAttribute('aria-checked')).toBe('false');
    h.click('fwd-skip');
    expect(video.currentTime).toBeCloseTo(3.5 / 30, 6);
    h.click('skip-6');
    expect(h.el('fwd-skip-label').textContent).toBe('+6f');
    h.click('fwd-skip');
    expect(video.currentTime).toBeCloseTo(9.5 / 30, 6);
  });

  it('follows the frame rate when skipping frames', () => {
    const video = h.el<HTMLVideoElement>('video');
    const fps = h.el<HTMLInputElement>('fps-input');
    fps.value = '60';
    fps.dispatchEvent(new Event('change'));
    h.click('fwd-skip');
    expect(video.currentTime).toBeCloseTo(6.5 / 60, 6);
  });

  it('keeps the chosen skip when another video is loaded', async () => {
    h.click('skip-3');
    await h.loadVideo('another.mp4');
    expect(h.el('fwd-skip-label').textContent).toBe('+3f');
    expect(h.el('skip-3').getAttribute('aria-checked')).toBe('true');
    h.click('fwd-skip');
    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(3.5 / 30, 6);
  });


  it('updates the read-out while scrubbing and stops fighting timeupdate', () => {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = '4.5';
    scrub.dispatchEvent(new Event('input'));

    expect(h.el('time-current').textContent).toBe('0:04.500');
    expect(h.el<HTMLVideoElement>('video').currentTime).toBe(4.5);

    scrub.dispatchEvent(new Event('change'));
    h.el<HTMLVideoElement>('video').dispatchEvent(new Event('timeupdate'));
    expect(h.el('time-current').textContent).toBe('0:04.500');
  });

  it('holds drag positions back while a seek is still decoding, then takes the latest', () => {
    const video = h.el<HTMLVideoElement>('video');
    const scrub = h.el<HTMLInputElement>('scrub');
    let seeking = false;
    Object.defineProperty(video, 'seeking', { configurable: true, get: () => seeking });

    scrub.value = '2';
    scrub.dispatchEvent(new Event('input'));
    seeking = true;
    for (const value of ['3', '4', '5']) {
      scrub.value = value;
      scrub.dispatchEvent(new Event('input'));
    }
    // One seek issued; the read-out still follows the thumb.
    expect(h.media.seeks).toEqual([2]);
    expect(h.el('time-current').textContent).toBe('0:05.000');

    seeking = false;
    video.dispatchEvent(new Event('seeked'));
    expect(h.media.seeks).toEqual([2, 5]);

    // Nothing is left queued to fire on a later, unrelated seek.
    video.dispatchEvent(new Event('seeked'));
    expect(h.media.seeks).toEqual([2, 5]);
  });

  it('seeks to where the thumb is released even mid-seek, dropping what was queued', () => {
    const video = h.el<HTMLVideoElement>('video');
    const scrub = h.el<HTMLInputElement>('scrub');
    Object.defineProperty(video, 'seeking', { configurable: true, get: () => true });

    scrub.value = '3';
    scrub.dispatchEvent(new Event('input'));
    scrub.value = '6';
    scrub.dispatchEvent(new Event('change'));
    video.dispatchEvent(new Event('seeked'));
    expect(h.media.seeks).toEqual([6]);
  });

  it('clamps a seek beyond the end of the clip', () => {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = '999';
    scrub.dispatchEvent(new Event('input'));
    expect(h.el<HTMLVideoElement>('video').currentTime).toBe(10);
  });

  it('toggles playback and swaps the button label', () => {
    h.click('play-toggle');
    expect(h.media.playing()).toBe(true);
    expect(h.el('play-icon').textContent).toBe('❚❚');
    expect(h.el('play-toggle').getAttribute('aria-label')).toBe('Pause');

    h.click('play-toggle');
    expect(h.media.playing()).toBe(false);
    expect(h.el('play-icon').textContent).toBe('▶');
  });

  it('recovers when the browser refuses to play', async () => {
    const video = h.el<HTMLVideoElement>('video');
    video.play = () => Promise.reject(new Error('gesture required'));
    h.click('play-toggle');
    await tick();
    expect(h.el('toast').hidden).toBe(false);
  });

  it('recovers when play throws outright', () => {
    const video = h.el<HTMLVideoElement>('video');
    video.play = () => {
      throw new Error('no media stack');
    };
    h.click('play-toggle');
    expect(h.el('toast').textContent).toMatch(/Playback unavailable/);
  });
});

describe('settings', () => {
  let h: Harness;
  beforeEach(async () => {
    h = setup({ duration: 10 });
    await h.loadVideo();
  });

  it('switches format and hides quality for lossless output', () => {
    const png = [...h.el('format-group').querySelectorAll('button')].find(
      (b) => b.textContent === 'PNG',
    )!;
    png.click();

    expect(h.app.settings.formatId).toBe('png');
    expect(h.el('quality-field').hidden).toBe(true);
    expect(png.getAttribute('aria-checked')).toBe('true');

    const jpg = [...h.el('format-group').querySelectorAll('button')].find(
      (b) => b.textContent === 'JPG',
    )!;
    jpg.click();
    expect(h.el('quality-field').hidden).toBe(false);
  });

  it('switches output size and reflects it in the plan summary', () => {
    const preset = [...h.el('size-group').querySelectorAll('button')].find(
      (b) => b.textContent === '720',
    )!;
    preset.click();

    expect(h.app.settings.maxEdge).toBe(720);
    expect(h.el('plan-summary').textContent).toContain('720×405');
  });

  it('moves the quality slider', () => {
    const quality = h.el<HTMLInputElement>('quality');
    quality.value = '55';
    quality.dispatchEvent(new Event('input'));
    expect(h.app.settings.quality).toBeCloseTo(0.55);
    expect(h.el('quality-value').textContent).toBe('55%');
  });

  it('switches between interval and count modes', () => {
    h.click('mode-count');
    expect(h.app.settings.mode).toBe('count');
    expect(h.el('count-field').hidden).toBe(false);
    expect(h.el('interval-field').hidden).toBe(true);
    expect(h.el('mode-count').getAttribute('aria-checked')).toBe('true');

    h.click('mode-interval');
    expect(h.el('interval-field').hidden).toBe(false);
  });

  it('steps the interval in sensible increments', () => {
    h.click('interval-minus');
    expect(h.app.settings.intervalSeconds).toBeCloseTo(0.9);
    h.click('interval-plus');
    expect(h.app.settings.intervalSeconds).toBeCloseTo(1);
    h.click('interval-plus');
    expect(h.app.settings.intervalSeconds).toBeCloseTo(2);
  });

  it('steps the frame count faster once it is large', () => {
    h.click('mode-count');
    h.click('count-plus');
    expect(h.app.settings.frameCount).toBe(34);
    h.click('count-minus');
    expect(h.app.settings.frameCount).toBe(24);
  });

  it('steps and clamps the frame rate', () => {
    h.click('fps-plus');
    expect(h.app.settings.fps).toBe(31);
    h.click('fps-minus');
    expect(h.app.settings.fps).toBe(30);
  });

  it('accepts typed values and rejects nonsense', () => {
    const input = h.el<HTMLInputElement>('interval-input');
    input.value = '2.5';
    input.dispatchEvent(new Event('change'));
    expect(h.app.settings.intervalSeconds).toBe(2.5);

    input.value = 'banana';
    input.dispatchEvent(new Event('change'));
    expect(h.app.settings.intervalSeconds).toBe(2.5);
    // The field is repainted with the value actually in force.
    expect(input.value).toBe('2.5');

    input.dispatchEvent(new Event('blur'));
    expect(input.value).toBe('2.5');
  });

  it('recomputes the plan when settings change', () => {
    expect(h.el('plan-summary').textContent).toContain('10 frames');
    h.click('interval-plus');
    expect(h.el('plan-summary').textContent).toContain('5 frames');
  });
});

describe('layout', () => {
  it('orders the workspace video, playback, grab, frame stepping, output settings, batch extraction', () => {
    setup();
    const ids = [...document.querySelectorAll('#workspace > *')].map((n) => n.id || n.className);
    const at = (id: string) => ids.indexOf(id);
    expect(at('grab-btn')).toBeLessThan(at('stepping-panel'));
    expect(at('stepping-panel')).toBeLessThan(at('settings-panel'));
    expect(at('settings-panel')).toBeLessThan(at('auto-panel'));
    // Choose videos and Next video sit right under Grab, not inside the settings.
    expect(at('video-switch')).toBe(at('grab-btn') + 1);
    const settingsPanel = document.getElementById('settings-panel')!;
    expect(settingsPanel.contains(document.getElementById('change-video'))).toBe(false);
    expect(settingsPanel.contains(document.getElementById('next-video'))).toBe(false);
    // The skip size and frame rate move the step buttons; they are not output.
    const steppingPanel = document.getElementById('stepping-panel')!;
    for (const id of ['skip-3', 'skip-6', 'fps-input', 'fps-plus']) {
      expect(steppingPanel.contains(document.getElementById(id))).toBe(true);
      expect(settingsPanel.contains(document.getElementById(id))).toBe(false);
    }
    expect((steppingPanel as HTMLDetailsElement).open).toBe(true);
    expect((document.getElementById('settings-panel') as HTMLDetailsElement).open).toBe(true);
    expect((document.getElementById('auto-panel') as HTMLDetailsElement).open).toBe(false);
  });

  it('puts the view lock under the video, above the playback controls', () => {
    setup();
    const lock = document.getElementById('view-lock')!;
    const transport = document.querySelector('.transport')!;
    expect(lock.compareDocumentPosition(transport) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.getElementById('video')!.compareDocumentPosition(lock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Outside the status line, so a message there never covers it.
    expect(document.getElementById('status-line')!.contains(lock)).toBe(false);
  });

  it('keeps Delete and Download in the gallery instead of pinned over the controls', () => {
    setup();
    const gallery = document.getElementById('gallery-section')!;
    const bar = document.getElementById('gallery-bar')!;
    // The bar is held at the bottom of the screen only while the gallery is
    // on it (sticky inside the section), so it can never cover Grab or Extract.
    expect(bar.parentElement).toBe(gallery);
    expect(bar.contains(document.getElementById('download-zip'))).toBe(true);
    expect(bar.contains(document.getElementById('delete-selected'))).toBe(true);
    expect(bar.contains(document.getElementById('clear-all'))).toBe(false);
    // The select buttons come before the frames, the bar after them.
    const list = document.getElementById('gallery')!;
    const selectRow = document.getElementById('select-all')!.parentElement!;
    expect(selectRow.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.getElementById('dock')).toBeNull();
  });
});

describe('messages', () => {
  function stageAt(top: number, bottom: number): void {
    const stage = document.getElementById('video')!.parentElement!;
    stage.getBoundingClientRect = () =>
      ({ top, bottom, height: bottom - top, left: 0, right: 390, width: 390, x: 0, y: top }) as DOMRect;
  }

  it('sits in the status line under the video while the video is on screen', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    stageAt(80, 400);
    h.click('grab-btn');
    await h.app.whenIdle();
    const toast = h.el('toast');
    expect(toast.dataset.anchor).toBe('video');
    // In the line below the video, not over it, so it scrolls with the video
    // and covers nothing.
    expect(toast.parentElement).toBe(h.el('status-line'));
    expect(h.el('video').parentElement!.contains(toast)).toBe(false);
    expect(h.el('video').parentElement!.contains(h.el('video-meta'))).toBe(false);
    expect(toast.classList.contains('toast--inline')).toBe(true);
  });

  it('falls back to the bottom of the screen when the video is scrolled away', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    stageAt(-900, -500);
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.el('toast').dataset.anchor).toBe('screen');
    expect(h.el('toast').parentElement).toBe(document.body);
    expect(h.el('toast').classList.contains('toast--inline')).toBe(false);
  });
});

describe('holding and swiping to step', () => {
  const touch = (type: string, points: Array<{ x: number; y: number }>): Event => {
    const event = new Event(type, { bubbles: true });
    const list = points.map((p) => ({ clientX: p.x, clientY: p.y }));
    Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : list });
    Object.defineProperty(event, 'changedTouches', { value: list });
    return event;
  };
  const press = (h: Harness, id: string): void => {
    h.el(id).dispatchEvent(new Event('pointerdown', { bubbles: true }));
  };
  const release = (h: Harness, id: string): void => {
    h.el(id).dispatchEvent(new Event('pointerup', { bubbles: true }));
    // The click a real tap ends with.
    h.el(id).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  };

  async function loaded(): Promise<{ h: Harness; timers: ManualTimers; video: HTMLVideoElement }> {
    const timers = new ManualTimers();
    const h = setup({ duration: 10, timers });
    await h.loadVideo();
    return { h, timers, video: h.el<HTMLVideoElement>('video') };
  }

  it('steps once for a tap: on touch-down, not again on the click', async () => {
    const { h, video } = await loaded();
    press(h, 'fwd-frame');
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 9);
    release(h, 'fwd-frame');
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 9);
  });

  it('keeps stepping while held, and stops when let go', async () => {
    const { h, timers, video } = await loaded();
    press(h, 'fwd-frame');
    timers.advance(399);
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 9);
    timers.advance(1); // held long enough: repeating starts
    expect(video.currentTime).toBeCloseTo(2.5 / 30, 9);
    for (let i = 0; i < 3; i += 1) timers.advance(90);
    expect(video.currentTime).toBeCloseTo(5.5 / 30, 9);
    release(h, 'fwd-frame');
    timers.advance(1000);
    expect(video.currentTime).toBeCloseTo(5.5 / 30, 9);
  });

  it('holds the skip buttons too, and stops if the finger slides off', async () => {
    const { h, timers, video } = await loaded();
    press(h, 'fwd-skip');
    timers.advance(400);
    expect(video.currentTime).toBeCloseTo(12.5 / 30, 9);
    h.el('fwd-skip').dispatchEvent(new Event('pointerleave', { bubbles: true }));
    timers.advance(1000);
    expect(video.currentTime).toBeCloseTo(12.5 / 30, 9);
    press(h, 'back-frame');
    expect(video.currentTime).toBeCloseTo(11.5 / 30, 9);
  });

  it('still steps for a click with no touch before it', async () => {
    const { h, video } = await loaded();
    press(h, 'fwd-frame');
    h.el('fwd-frame').dispatchEvent(new Event('pointercancel', { bubbles: true }));
    // A keyboard press is a click with no touch: it steps.
    h.click('fwd-frame');
    expect(video.currentTime).toBeCloseTo(2.5 / 30, 9);
  });

  it('ignores a press with a secondary button', async () => {
    const { h, video } = await loaded();
    const event = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(event, 'button', { value: 2 });
    h.el('fwd-frame').dispatchEvent(event);
    expect(video.currentTime).toBe(0);
  });

  it('steps a frame for a sideways swipe on the video: left for the next, right for the one before', async () => {
    const { h, video } = await loaded();
    const stage = h.el<HTMLVideoElement>('video').parentElement!;
    stage.dispatchEvent(touch('touchstart', [{ x: 300, y: 100 }]));
    stage.dispatchEvent(touch('touchend', [{ x: 200, y: 110 }]));
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 9);
    stage.dispatchEvent(touch('touchstart', [{ x: 300, y: 100 }]));
    stage.dispatchEvent(touch('touchend', [{ x: 200, y: 110 }]));
    stage.dispatchEvent(touch('touchstart', [{ x: 100, y: 100 }]));
    stage.dispatchEvent(touch('touchend', [{ x: 200, y: 100 }]));
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 9);
    // Too short, or more up-and-down than sideways: not a swipe.
    stage.dispatchEvent(touch('touchstart', [{ x: 100, y: 100 }]));
    stage.dispatchEvent(touch('touchend', [{ x: 130, y: 100 }]));
    stage.dispatchEvent(touch('touchstart', [{ x: 100, y: 100 }]));
    stage.dispatchEvent(touch('touchend', [{ x: 160, y: 200 }]));
    expect(video.currentTime).toBeCloseTo(1.5 / 30, 9);
  });
});

describe('undo, saved marks and going to a frame', () => {
  async function framesWith(count: number, options: Parameters<typeof setup>[0] = {}): Promise<Harness> {
    const h = setup({ duration: 10, ...options });
    await h.loadVideo();
    for (let i = 0; i < count; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    return h;
  }

  it('offers Clear all back for a few seconds, then lets the frames go', async () => {
    const timers = new ManualTimers();
    const h = await framesWith(3, { timers });
    const urls = h.app.store.all.map((frame) => frame.url);
    h.click('clear-all');
    h.click('clear-all');
    expect(h.app.store.count).toBe(0);
    expect(h.el('undo-text').textContent).toBe('Deleted 3 frames');
    timers.advance(5999);
    expect(h.el('undo-bar').hidden).toBe(false);
    for (const url of urls) expect(h.revoked).not.toContain(url);
    timers.advance(1);
    expect(h.el('undo-bar').hidden).toBe(true);
    for (const url of urls) expect(h.revoked).toContain(url);
    h.click('undo-btn'); // too late: nothing to put back
    expect(h.app.store.count).toBe(0);
  });

  it('puts every cleared frame back in order, still marked saved', async () => {
    const h = await framesWith(3);
    h.click('download-zip');
    await h.app.whenIdle();
    const before = h.app.store.all.map((frame) => frame.id);
    h.click('clear-all');
    h.click('clear-all');
    h.click('undo-btn');
    expect(h.app.store.all.map((frame) => frame.id)).toEqual(before);
    expect(h.app.store.unsavedCount).toBe(0);
    expect(h.el('toast').textContent).toBe('Put back 3 frames');
  });

  it('marks saved frames, and selects just the unsaved ones', async () => {
    const h = await framesWith(3);
    expect(h.el<HTMLButtonElement>('select-unsaved').disabled).toBe(false);
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    h.click('download-zip'); // the one selected frame, as a plain download
    await h.app.whenIdle();
    const marks = [...h.el('gallery').querySelectorAll('.tile__saved')].map((icon) => !icon.hasAttribute('hidden'));
    expect(marks).toEqual([true, false, false]);
    expect(h.el('gallery').querySelector('.tile')!.getAttribute('aria-label')).toMatch(/, saved$/);
    expect(h.el('gallery-hint').textContent).toContain('2 not saved yet');

    h.click('select-unsaved');
    expect(h.app.store.all.map((frame) => h.app.store.isSelected(frame.id))).toEqual([false, true, true]);
    h.click('download-zip');
    await h.app.whenIdle();
    expect(h.app.store.unsavedCount).toBe(0);
    expect(h.el<HTMLButtonElement>('select-unsaved').disabled).toBe(true);
  });

  it('selects just the saved frames, and takes that selection off again', async () => {
    const h = await framesWith(3);
    expect(h.el<HTMLButtonElement>('select-saved').disabled).toBe(true);
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    h.click('download-zip');
    await h.app.whenIdle();
    h.app.store.clearSelection();
    expect(h.el<HTMLButtonElement>('select-saved').disabled).toBe(false);

    h.click('select-saved');
    const selected = (): boolean[] => h.app.store.all.map((frame) => h.app.store.isSelected(frame.id));
    expect(selected()).toEqual([true, false, false]);
    expect(h.el('select-saved').textContent).toBe('Deselect saved');
    expect(h.el('select-unsaved').textContent).toBe('Select unsaved');
    h.click('select-saved');
    expect(selected()).toEqual([false, false, false]);
    expect(h.el('select-saved').textContent).toBe('Select saved');

    h.click('select-unsaved');
    expect(selected()).toEqual([false, true, true]);
    expect(h.el('select-unsaved').textContent).toBe('Deselect unsaved');
    h.click('select-unsaved');
    expect(selected()).toEqual([false, false, false]);
    expect(h.el('select-unsaved').textContent).toBe('Select unsaved');
  });

  it('marks frames saved only when the share sheet shares them', async () => {
    let outcome: ShareOutcome = 'cancelled';
    const h = await framesWith(2, { shareFiles: () => Promise.resolve(outcome) });
    h.click('download-zip');
    await h.app.whenIdle();
    expect(h.app.store.unsavedCount).toBe(2);
    outcome = 'shared';
    h.click('download-zip');
    await h.app.whenIdle();
    expect(h.app.store.unsavedCount).toBe(0);
  });

  it('says in the viewer when a frame has been saved', async () => {
    const h = await framesWith(1);
    h.click('download-zip');
    await h.app.whenIdle();
    h.el('gallery').querySelector<HTMLElement>('.tile__view')!.click();
    expect(h.el('viewer-meta').textContent).toMatch(/ · saved$/);
  });

  it('goes to the frame typed after a tap on the frame counter', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    const video = h.el<HTMLVideoElement>('video');
    const input = h.el<HTMLInputElement>('frame-jump-input');
    h.click('frame-count');
    expect(h.el('frame-jump').hidden).toBe(false);
    expect(h.el('frame-count').hidden).toBe(true);
    expect(input.value).toBe('1');
    expect(h.el('frame-jump-total').textContent).toBe('/ 300');
    expect(document.activeElement).toBe(input);
    input.value = '54';
    h.el('frame-jump').dispatchEvent(new Event('submit', { cancelable: true }));
    expect(video.currentTime).toBeCloseTo(53.5 / 30, 9);
    expect(h.el('frame-count').textContent).toBe('frame 54 / 300');
    expect(h.el('frame-jump').hidden).toBe(true);
    expect(h.el('frame-count').hidden).toBe(false);
  });

  it('goes there when the field loses focus, keeps to the clip, and stays put on Escape', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    const video = h.el<HTMLVideoElement>('video');
    const input = h.el<HTMLInputElement>('frame-jump-input');
    h.click('frame-count');
    input.value = '9999';
    input.dispatchEvent(new Event('blur'));
    expect(h.el('frame-count').textContent).toBe('frame 300 / 300');

    h.click('frame-count');
    input.value = '5';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(h.el('frame-count').textContent).toBe('frame 300 / 300');
    expect(h.el('frame-jump').hidden).toBe(true);

    h.click('frame-count');
    input.value = 'abc';
    input.dispatchEvent(new Event('blur'));
    expect(h.el('frame-count').textContent).toBe('frame 300 / 300');
    const seeks = h.media.seeks.length;
    // The frame already on screen: nothing to do.
    h.click('frame-count');
    input.value = '300';
    input.dispatchEvent(new Event('blur'));
    expect(h.media.seeks).toHaveLength(seeks);
    expect(video.currentTime).toBeCloseTo(299.5 / 30, 9);
  });

  it('does nothing on a tap of the counter before a video is loaded', () => {
    const h = setup({ duration: 10 });
    h.click('frame-count');
    expect(h.el('frame-jump').hidden).toBe(true);
  });
});

describe('colour', () => {
  it('hides the colour choice where the browser cannot draw wide colour', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    expect(h.el('colour-field').hidden).toBe(true);
    // Frames there are standard colour, and the settings say so.
    expect(h.app.settings.colour).toBe('srgb');
    // Asking the canvas whether it can draw wide colour is not a capture.
    h.canvas.colourSpaces.length = 0;
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.canvas.colourSpaces.length).toBeGreaterThan(0);
    expect(h.canvas.colourSpaces.every((space) => space === undefined)).toBe(true);
  });

  it('starts on wide colour where supported, and standard does not make a second copy of a frame', async () => {
    mountMarkup(document);
    const canvas = new FakeCanvas({ wideColour: true });
    const video = document.getElementById('video') as HTMLVideoElement;
    const media = patchVideo(video);
    const app = createApp({
      document,
      createObjectURL: () => 'blob:x',
      revokeObjectURL: () => {},
      triggerDownload: () => {},
      createCanvas: () => canvas,
      yieldToUi: () => Promise.resolve(),
      now: () => 0,
    });
    const field = document.getElementById('colour-field')!;
    expect(field.hidden).toBe(false);
    const [standard, wide] = [...document.getElementById('colour-group')!.querySelectorAll('button')];
    expect(wide!.getAttribute('aria-checked')).toBe('true');
    expect(standard!.getAttribute('aria-checked')).toBe('false');
    expect(app.settings.colour).toBe('p3');
    const input = document.getElementById('file-input') as HTMLInputElement;
    setFiles(input, [new File(['data'], 'clip.mp4', { type: 'video/mp4' })]);
    input.dispatchEvent(new Event('change'));
    media.setDuration(10);
    media.emitMetadata();
    await tick();

    canvas.colourSpaces.length = 0;
    document.getElementById('grab-btn')!.click();
    await app.whenIdle();
    expect(canvas.colourSpaces).toContain('display-p3');

    standard!.click();
    expect(standard!.getAttribute('aria-checked')).toBe('true');
    expect(app.settings.colour).toBe('srgb');
    canvas.colourSpaces.length = 0;
    document.getElementById('grab-btn')!.click();
    await app.whenIdle();
    // The same frame at other settings is still the same frame: it moves on rather than grab again.
    expect(document.getElementById('toast')!.textContent).toBe('Already grabbed — on to frame 2');
    expect(app.store.count).toBe(1);
    expect(canvas.colourSpaces).toEqual([]);
    app.destroy();
  });

  it('captures in standard colour once standard is chosen', async () => {
    mountMarkup(document);
    const canvas = new FakeCanvas({ wideColour: true });
    const media = patchVideo(document.getElementById('video') as HTMLVideoElement);
    const app = createApp({
      document,
      createObjectURL: () => 'blob:x',
      revokeObjectURL: () => {},
      triggerDownload: () => {},
      createCanvas: () => canvas,
      yieldToUi: () => Promise.resolve(),
      now: () => 0,
    });
    const input = document.getElementById('file-input') as HTMLInputElement;
    setFiles(input, [new File(['data'], 'clip.mp4', { type: 'video/mp4' })]);
    input.dispatchEvent(new Event('change'));
    media.setDuration(10);
    media.emitMetadata();
    await tick();
    [...document.getElementById('colour-group')!.querySelectorAll('button')][0]!.click();
    canvas.colourSpaces.length = 0;
    document.getElementById('grab-btn')!.click();
    await app.whenIdle();
    expect(canvas.colourSpaces.length).toBeGreaterThan(0);
    expect(canvas.colourSpaces.every((space) => space === undefined)).toBe(true);
    expect(app.store.count).toBe(1);
    app.destroy();
  });
});

describe('picking several videos', () => {
  async function grabFrom(h: Harness): Promise<void> {
    h.click('grab-btn');
    await h.app.whenIdle();
  }

  it('loads the first, and moves through the rest with Next video, round to the first', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Dog.mp4', 'Cat.mp4']);
    expect(h.el('next-video').hidden).toBe(false);
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10 · video 1 of 3');
    await grabFrom(h);

    h.click('next-video');
    await h.metadataArrives();
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10 · video 2 of 3');
    await grabFrom(h);
    h.click('next-video');
    await h.metadataArrives();
    await grabFrom(h);
    h.click('next-video');
    await h.metadataArrives();
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10 · video 1 of 3');

    // The gallery kept every video's frame, each under its own video's name.
    expect(h.app.store.all.map((frame) => frame.source)).toEqual(['Beach', 'Dog', 'Cat']);
  });

  it('shows no Next video button, and no count, for a single video', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov']);
    expect(h.el('next-video').hidden).toBe(true);
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10');
  });

  it('starts each video at its own start, without the last one\'s range', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Dog.mp4']);
    stepSecond(h);
    h.click('range-start-btn');
    expect(h.app.settings.rangeStart).toBeGreaterThan(1);
    h.click('next-video');
    await h.metadataArrives();
    expect(h.app.settings.rangeStart).toBe(0);
  });

  it('skips a picked video that won\'t decode and loads the next', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Broken.mp4', 'Cat.mp4']);
    h.click('next-video');
    h.media.emitError();
    await h.metadataArrives();
    expect(h.el('toast').textContent).toBe("Skipped Broken.mp4: it couldn't be decoded");
    expect(h.el('workspace').hidden).toBe(false);
    expect(h.el('load-error').hidden).toBe(true);
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10 · video 2 of 2');
    await grabFrom(h);
    expect(h.app.store.all.map((frame) => frame.source)).toEqual(['Cat']);
  });

  it('wraps to the first when the last picked video won\'t decode, and errors as before when none is left', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Broken.mp4']);
    h.click('next-video');
    h.media.emitError();
    await h.metadataArrives();
    expect(h.el('next-video').hidden).toBe(true);
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10');
    h.media.emitError();
    expect(h.el('workspace').hidden).toBe(true);
    expect(h.el('load-error').hidden).toBe(false);
  });

  it('replaces the set with a new pick', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Dog.mp4', 'Cat.mp4']);
    await h.loadVideos(['Bird.mov', 'Fish.mov']);
    expect(h.el('video-meta').textContent).toBe('1920×1080 · 0:10 · video 1 of 2');
    h.click('next-video');
    await h.metadataArrives();
    await grabFrom(h);
    expect(h.app.store.all.map((frame) => frame.source)).toEqual(['Fish']);
  });
});

describe('frame rate from the file', () => {
  const timing = (fps: number, constant = true) => () => Promise.resolve({ fps, constant, frames: 100 });

  it('fills the frame rate in from the video file', async () => {
    const h = setup({ duration: 10, readFrameTiming: timing(30000 / 1001) });
    await h.loadVideo();
    await tick();
    expect(h.app.settings.fps).toBeCloseTo(29.97003, 5);
    expect(h.el<HTMLInputElement>('fps-input').value).toBe('29.97');
    expect(h.el('fps-hint').textContent).toBe('read from the video file');
  });

  it('steps exactly one frame at the rate it read', async () => {
    const h = setup({ duration: 10, readFrameTiming: timing(60) });
    await h.loadVideo();
    await tick();
    h.click('fwd-frame');
    h.click('fwd-frame');
    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(2.5 / 60, 6);
  });

  it('says so when the file stores no frame rate, and keeps the field for the user', async () => {
    const h = setup({ duration: 10, readFrameTiming: () => Promise.resolve(null) });
    await h.loadVideo();
    await tick();
    expect(h.app.settings.fps).toBe(30);
    expect(h.el('fps-hint').textContent).toBe('not stored in this file; set it to match the video');
  });

  it('treats a failed read like a file with no rate', async () => {
    const h = setup({ duration: 10, readFrameTiming: () => Promise.reject(new Error('boom')) });
    await h.loadVideo();
    await tick();
    expect(h.el('fps-hint').textContent).toBe('not stored in this file; set it to match the video');
  });

  it('ignores a slow read that finishes after another video was picked', async () => {
    let finishFirst: (value: { fps: number; constant: boolean; frames: number }) => void = () => {};
    const reads = [
      new Promise<{ fps: number; constant: boolean; frames: number }>((resolve) => {
        finishFirst = resolve;
      }),
      Promise.resolve({ fps: 24, constant: true, frames: 10 }),
    ];
    let call = 0;
    const h = setup({ duration: 10, readFrameTiming: () => reads[call++]! });
    await h.loadVideo('first.mov');
    await h.loadVideo('second.mov');
    await tick();
    finishFirst({ fps: 120, constant: true, frames: 10 });
    await tick();
    expect(h.app.settings.fps).toBe(24);
  });

  it('marks a stepped rate as the user\'s; the first step from a fractional rate lands on the whole number', async () => {
    const h = setup({ duration: 10, readFrameTiming: timing(30000 / 1001) });
    await h.loadVideo();
    await tick();
    h.click('fps-plus');
    expect(h.app.settings.fps).toBe(30);
    expect(h.el('fps-hint').textContent).toBe('set by you');
    h.click('fps-plus');
    expect(h.app.settings.fps).toBe(31);
  });

  it('steps down from a fractional rate to the whole number below', async () => {
    const h = setup({ duration: 10, readFrameTiming: timing(60000 / 1001) });
    await h.loadVideo();
    await tick();
    h.click('fps-minus');
    expect(h.app.settings.fps).toBe(59);
  });

  it('jumps between standard rates with the outer buttons', async () => {
    const h = setup({ duration: 10, readFrameTiming: timing(30000 / 1001) });
    await h.loadVideo();
    await tick();
    h.click('fps-next-std');
    expect(h.el<HTMLInputElement>('fps-input').value).toBe('30');
    h.click('fps-next-std');
    expect(h.el<HTMLInputElement>('fps-input').value).toBe('50');
    h.click('fps-prev-std');
    h.click('fps-prev-std');
    h.click('fps-prev-std');
    expect(h.el<HTMLInputElement>('fps-input').value).toBe('25');
    expect(h.el('fps-hint').textContent).toBe('set by you');
  });
});

it('keeps the frame counter hidden until a video is loaded', () => {
  const h = setup({ duration: 10 });
  expect(h.el('frame-count').hidden).toBe(true);
});

describe('frame times from the file', () => {
  // A screen recording: three quick frames, a half-second hold, then two more.
  const starts = Float64Array.from([0, 0.02, 0.04, 0.54, 0.56]);
  const table = () => () => Promise.resolve({ fps: 40, constant: false, frames: 5, starts, end: 0.58 });

  /** Give the video presented-frame callbacks; the returned function paints a frame at `mediaTime(currentTime)`. */
  function presentFrames(h: Harness, mediaTime: (currentTime: number) => number | undefined): () => void {
    const video = h.el<HTMLVideoElement>('video');
    const callbacks: VideoFrameRequestCallback[] = [];
    video.requestVideoFrameCallback = (callback) => callbacks.push(callback);
    return () => {
      for (const callback of callbacks.splice(0)) {
        callback(0, { mediaTime: mediaTime(video.currentTime) } as VideoFrameCallbackMetadata);
      }
    };
  }

  async function load(h: Harness): Promise<HTMLVideoElement> {
    await h.loadVideo();
    await tick();
    return h.el<HTMLVideoElement>('video');
  }

  it('reads the clock from the file\'s frame times, and counts the frames it lists', async () => {
    const late = Float64Array.from([0.05, 0.0833, 0.1167]);
    const h = setup({ duration: 0.15, readFrameTiming: () => Promise.resolve({ fps: 30, constant: true, frames: 3, starts: late, end: 0.15 }) });
    await load(h);
    // Before its first frame starts, the video shows that frame.
    expect(h.el('time-current').textContent).toBe('0:00.050');
    expect(h.el('frame-count').textContent).toBe('frame 1 / 3');
    h.click('fwd-frame');
    expect(h.el('time-current').textContent).toBe('0:00.083');
  });

  it('steps through the frames the file lists, so a hold is one frame', async () => {
    const h = setup({ duration: 0.58, readFrameTiming: table() });
    const video = await load(h);
    for (let i = 0; i < 3; i += 1) h.click('fwd-frame');
    expect(video.currentTime).toBeCloseTo(0.55, 9);
    h.click('back-frame');
    expect(video.currentTime).toBeCloseTo(0.29, 9);
    expect(h.el('fps-hint').textContent).toBe('average of a varying rate, read from the video file');
  });

  it('captures each listed frame once in every-frame mode', async () => {
    const h = setup({ duration: 0.58, readFrameTiming: table() });
    await load(h);
    h.click('mode-every');
    expect(h.el('plan-summary').textContent).toMatch(/^5 frames/);
    expect(h.el('every-frame-note').textContent).toContain('so how long that is varies too');
  });

  describe('for a clip whose edit list starts part-way into a frame', () => {
    // As the file says (Safari): a cut first frame, then every 1/30 s from 15 ms.
    const file = Float64Array.from([-0.0183, 0.015, 0.0483, 0.0817, 0.115]);
    // As Chromium plays it: the cut frame dropped, the rest moved 15 ms earlier.
    const trimmed = Float64Array.from([0, 0.0333, 0.0667, 0.1]);
    const timing = () => () =>
      Promise.resolve({ fps: 30, constant: true, frames: 5, starts: file, end: 0.1483, trimmed: { starts: trimmed, end: 0.1333 } });
    const startAt = (starts: Float64Array) => (time: number) => {
      let i = 0;
      while (i + 1 < starts.length && starts[i + 1]! <= time + 1e-9) i += 1;
      return starts[i];
    };

    it('keeps the file\'s layout for a browser that shows the cut frame', async () => {
      const h = setup({ duration: 0.15, readFrameTiming: timing() });
      const paint = presentFrames(h, startAt(file));
      const video = await load(h);
      h.click('fwd-frame');
      await tick();
      paint();
      h.click('fwd-frame');
      expect(video.currentTime).toBeCloseTo((0.0483 + 0.0817) / 2, 9);
      expect(h.el('time-current').textContent).toBe('0:00.048');
    });

    it('switches to Chromium\'s layout once the browser shows a frame exactly where that layout puts it', async () => {
      const h = setup({ duration: 0.15, readFrameTiming: timing() });
      const paint = presentFrames(h, startAt(trimmed));
      const video = await load(h);
      paint(); // the cut frame on screen: no evidence either way
      expect(h.el('time-current').textContent).toBe('0:00.000');
      h.click('fwd-frame');
      expect(h.el('time-current').textContent).toBe('0:00.015');
      await tick();
      paint();
      // The playhead is where it was; the browser showed Chromium's first frame there.
      expect(h.el('time-current').textContent).toBe('0:00.000');
      expect(h.el('frame-count').textContent).toBe('frame 1 / 4');
      h.click('fwd-frame');
      expect(video.currentTime).toBeCloseTo((0.0333 + 0.0667) / 2, 9);
    });

    it('keeps the file\'s layout when the browser reports a time that fits neither', async () => {
      const h = setup({ duration: 0.15, readFrameTiming: timing() });
      const paint = presentFrames(h, (time) => time);
      const video = await load(h);
      for (let i = 0; i < 3; i += 1) {
        h.click('fwd-frame');
        await tick();
        paint();
      }
      expect(video.currentTime).toBeCloseTo((0.0817 + 0.115) / 2, 9);
      expect(h.el('frame-count').textContent).toBe('frame 4 / 5');
    });

    it('only judges a still picture with a frame time', async () => {
      const h = setup({ duration: 0.15, readFrameTiming: timing() });
      const painted: { mediaTime?: number } = {};
      const paint = presentFrames(h, () => painted.mediaTime);
      const video = await load(h);
      h.click('fwd-frame');
      await tick();
      paint(); // no frame time given
      h.click('play-toggle');
      painted.mediaTime = 0;
      video.dispatchEvent(new Event('loadeddata'));
      paint(); // playing: the playhead runs ahead of the painted frame
      h.click('play-toggle');
      expect(h.el('time-current').textContent).toBe('0:00.015');
    });

    it('keeps the file\'s layout when presented-frame callbacks are unavailable', async () => {
      const h = setup({ duration: 0.15, readFrameTiming: timing() });
      h.el<HTMLVideoElement>('video').requestVideoFrameCallback = () => {
        throw new Error('not supported');
      };
      const video = await load(h);
      h.click('fwd-frame');
      expect(video.currentTime).toBeCloseTo((0.015 + 0.0483) / 2, 9);
    });
  });

  it('steps on an even grid at a rate the user sets', async () => {
    const h = setup({ duration: 0.58, readFrameTiming: table() });
    const video = await load(h);
    const fps = h.el<HTMLInputElement>('fps-input');
    fps.value = '60';
    fps.dispatchEvent(new Event('change'));
    h.click('fwd-frame');
    expect(video.currentTime).toBeCloseTo(1.5 / 60, 9);
  });

  it('forgets one clip\'s frame times when another is loaded', async () => {
    let call = 0;
    const h = setup({
      duration: 0.58,
      readFrameTiming: () => (call++ === 0 ? table()() : Promise.resolve(null)),
    });
    const video = await load(h);
    await h.loadVideo('second.mov');
    await tick();
    h.click('fwd-frame');
    expect(video.currentTime).toBeCloseTo(1.5 / 40, 9);
  });
});

describe('every-frame mode', () => {
  function scrubTo(h: Harness, seconds: number): void {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = String(seconds);
    scrub.dispatchEvent(new Event('input'));
    scrub.dispatchEvent(new Event('change'));
  }

  async function everyFrame(duration: number, fps = 30, constant = true): Promise<Harness> {
    const h = setup({ duration, readFrameTiming: () => Promise.resolve({ fps, constant, frames: 1 }) });
    await h.loadVideo();
    await tick();
    // These runs capture hundreds of frames; scoring each full-size test
    // image for sharpness would dominate the run time and isn't under test.
    h.canvas.context.imageData = () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
    h.click('mode-every');
    return h;
  }

  it('is offered alongside the other two modes', async () => {
    const h = await everyFrame(5);
    expect(h.el('mode-every').getAttribute('aria-checked')).toBe('true');
    expect(h.el('mode-interval').getAttribute('aria-checked')).toBe('false');
    expect(h.el('interval-field').hidden).toBe(true);
    expect(h.el('count-field').hidden).toBe(true);
    // A 5 s clip at 30 fps fits in one run: every frame, nothing capped.
    expect(h.el('plan-summary').textContent).toMatch(/^150 frames/);
  });

  it('states how much one run can cover at the clip\'s frame rate', async () => {
    const h = await everyFrame(20, 60);
    const note = h.el('every-frame-note');
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('At 60 fps, one run covers up to 5.00 s (300 frames).');
  });

  it('locks a range that is too long to the longest one that fits, instead of thinning it', async () => {
    const h = await everyFrame(20, 30);
    expect(h.app.settings.rangeEnd).toBeCloseTo(10, 6);
    expect(h.el('toast').textContent).toBe('Every frame: range limited to 10.00 s at 30 fps');
    expect(h.el('plan-summary').textContent).toMatch(/^300 frames/);
    expect(h.el('plan-summary').textContent).not.toContain('capped');
  });

  it('moves the end with the start', async () => {
    const h = await everyFrame(20, 30);
    scrubTo(h, 4);
    h.click('range-start-btn');
    // The frame on show at 4 s, by its middle; the end follows 300 frames on.
    expect(h.app.settings.rangeStart).toBeCloseTo(4 + 0.5 / 30, 6);
    expect(h.el('range-start-time').textContent).toBe('0:04.000');
    expect(h.app.settings.rangeEnd).toBeCloseTo(14, 6);
    expect(h.el('range-end-time').textContent).toBe('0:13.967');

    // Near the end of the clip, the range simply runs to the end.
    scrubTo(h, 15);
    h.click('range-start-btn');
    expect(h.app.settings.rangeEnd).toBe(0);
    expect(h.el('range-end-time').textContent).toBe('End of clip');
  });

  it('pulls an end set too far back in, and says so', async () => {
    const h = await everyFrame(20, 30);
    scrubTo(h, 2);
    h.click('range-start-btn');
    scrubTo(h, 18);
    h.click('range-end-btn');
    expect(h.app.settings.rangeEnd).toBeCloseTo(12, 6);
    expect(h.el('toast').textContent).toBe('Every frame: range limited to 10.00 s at 30 fps');
  });

  it('keeps a shorter end the user chose', async () => {
    const h = await everyFrame(20, 30);
    scrubTo(h, 3);
    h.click('range-end-btn');
    expect(h.app.settings.rangeEnd).toBeCloseTo(3 + 0.5 / 30, 6);
    expect(h.el('range-end-time').textContent).toBe('0:03.000');
  });

  it('limits "use whole clip" too', async () => {
    const h = await everyFrame(20, 30);
    scrubTo(h, 5);
    h.click('range-start-btn');
    h.click('range-reset');
    expect(h.app.settings.rangeStart).toBe(0);
    expect(h.app.settings.rangeEnd).toBeCloseTo(10, 6);
  });

  it('re-limits when the frame rate changes', async () => {
    const h = await everyFrame(20, 24);
    expect(h.app.settings.rangeEnd).toBeCloseTo(12.5, 6);
    const fps = h.el<HTMLInputElement>('fps-input');
    fps.value = '60';
    fps.dispatchEvent(new Event('change'));
    expect(h.app.settings.rangeEnd).toBeCloseTo(5, 6);
  });

  it('captures every frame in the range, one frame apart', async () => {
    const h = await everyFrame(3, 30);
    h.click('auto-btn');
    await h.app.whenIdle();
    const times = h.app.store.all.map((f) => f.time);
    expect(times).toHaveLength(90);
    // Plan times are rounded to 0.1 ms, well inside a frame even at 240 fps.
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeCloseTo(1 / 30, 3);
  });

  it('shrinks the range as the gallery fills, so a run is never thinned', async () => {
    const h = await everyFrame(40, 30);
    h.click('auto-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(300);
    // 200 slots left in the 500-frame gallery: 200 frames at 30 fps.
    expect(h.app.settings.rangeEnd).toBeCloseTo(200 / 30, 6);
    expect(h.el('plan-summary').textContent).toMatch(/^200 frames/);
  });

  it('warns that some captures may repeat when the frame rate varies', async () => {
    const h = await everyFrame(5, 60, false);
    expect(h.el('every-frame-note').textContent).toContain('The frame rate varies in this clip');
  });

  it('hides its note in the other modes', async () => {
    const h = await everyFrame(5);
    h.click('mode-interval');
    expect(h.el('every-frame-note').hidden).toBe(true);
  });
});

describe('clip range', () => {
  let h: Harness;
  beforeEach(async () => {
    h = setup({ duration: 10 });
    await h.loadVideo();
  });

  function scrubTo(seconds: number): void {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = String(seconds);
    scrub.dispatchEvent(new Event('input'));
    scrub.dispatchEvent(new Event('change'));
  }

  it('defaults to the whole clip', () => {
    expect(h.app.settings.rangeStart).toBe(0);
    expect(h.app.settings.rangeEnd).toBe(0);
    expect(h.el('range-start-time').textContent).toBe('0:00.000');
    expect(h.el('range-end-time').textContent).toBe('End of clip');
    expect(h.el<HTMLButtonElement>('range-reset').hidden).toBe(true);
  });

  it('sets the start from wherever the scrubber currently is', () => {
    scrubTo(3);
    h.click('range-start-btn');

    expect(h.app.settings.rangeStart).toBeCloseTo(3 + 0.5 / 30, 6);
    expect(h.el('range-start-time').textContent).toBe('0:03.000');
    expect(h.el<HTMLButtonElement>('range-reset').hidden).toBe(false);
  });

  it('sets the end from wherever the scrubber currently is', () => {
    scrubTo(7);
    h.click('range-end-btn');

    // A playhead exactly where frame 210 starts shows frame 210, so the range takes it in.
    expect(h.app.settings.rangeEnd).toBeCloseTo(7 + 0.5 / 30, 6);
    expect(h.el('range-end-time').textContent).toBe('0:07.000');
  });

  it('shrinks the plan to the chosen span', () => {
    scrubTo(2);
    h.click('range-start-btn');
    scrubTo(5);
    h.click('range-end-btn');

    // 1s interval over a 3s span -> 3 frames, not the 10 the full clip gives.
    expect(h.el('plan-summary').textContent).toContain('3 frames');
  });

  it('flags an inverted range instead of silently discarding a side', () => {
    scrubTo(5);
    h.click('range-end-btn');
    scrubTo(7);
    h.click('range-start-btn');

    // Both taps are honoured — nothing gets quietly reset behind the user's back.
    expect(h.app.settings.rangeStart).toBeCloseTo(7 + 0.5 / 30, 6);
    expect(h.app.settings.rangeEnd).toBeCloseTo(5 + 0.5 / 30, 6);
    expect(h.el('plan-summary').textContent).toBe('Start must be before end');
    expect(h.el<HTMLButtonElement>('auto-btn').disabled).toBe(true);
    expect(h.el('range-end-btn').classList.contains('is-invalid')).toBe(true);
  });

  it('resets to the whole clip', () => {
    scrubTo(2);
    h.click('range-start-btn');
    scrubTo(8);
    h.click('range-end-btn');

    h.click('range-reset');

    expect(h.app.settings.rangeStart).toBe(0);
    expect(h.app.settings.rangeEnd).toBe(0);
    expect(h.el('range-start-time').textContent).toBe('0:00.000');
    expect(h.el('range-end-time').textContent).toBe('End of clip');
    expect(h.el<HTMLButtonElement>('range-reset').hidden).toBe(true);
  });

  it('confines a batch extraction to the chosen span', async () => {
    scrubTo(2);
    h.click('range-start-btn');
    scrubTo(5);
    h.click('range-end-btn');

    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.app.store.count).toBe(3);
    for (const frame of h.app.store.all) {
      expect(frame.time).toBeGreaterThanOrEqual(2);
      expect(frame.time).toBeLessThan(5);
    }
  });

  it('clears a previously set range when a different video is loaded', async () => {
    scrubTo(3);
    h.click('range-start-btn');
    expect(h.app.settings.rangeStart).toBeGreaterThan(3);

    await h.loadVideo('another.mp4');

    expect(h.app.settings.rangeStart).toBe(0);
    expect(h.app.settings.rangeEnd).toBe(0);
  });
});

describe('duplicates are the same frame, wherever the playhead sits in it', () => {
  function scrubTo(h: Harness, seconds: number): void {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = String(seconds);
    scrub.dispatchEvent(new Event('input'));
    scrub.dispatchEvent(new Event('change'));
  }

  it('knows a scrubbed playhead is on a frame already grabbed by stepping', async () => {
    const h = setup({ duration: 10, timers: new ManualTimers() });
    await h.loadVideo();
    stepSecond(h); // the middle of frame 30
    h.click('grab-btn');
    await h.app.whenIdle();
    scrubTo(h, 1.004); // still frame 30, 13 ms from where the first grab was
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(1);
    expect(h.el('toast').textContent).toBe('Already grabbed — on to frame 32');
  });

  it('leaves out of a batch the frames grabbed by hand from a scrubbed playhead', async () => {
    const h = setup({ duration: 3 });
    await h.loadVideo();
    for (const seconds of [0.004, 1.03, 2.001]) {
      scrubTo(h, seconds);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    h.click('auto-btn'); // every 1 s: frames 0, 30 and 60
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(3);
    expect(h.el('toast').textContent).toBe('All 3 frames are already grabbed');
  });
});

describe('coming back from the background', () => {
  let visibility = 'visible';
  const setVisibility = (state: string): void => {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  beforeEach(() => {
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  });
  afterEach(() => {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  });

  /** Record each play() with whether the video was muted; `refuse` makes the next ones fail, like Safari without a tap. */
  function watchPlays(h: Harness): { plays: boolean[]; refuse: (count: number) => void; hold: () => () => void } {
    const video = h.el<HTMLVideoElement>('video');
    const realPlay = video.play.bind(video);
    const plays: boolean[] = [];
    let refusals = 0;
    let held: (() => void) | null = null;
    let holding = false;
    video.play = () => {
      plays.push(video.muted);
      if (refusals > 0) {
        refusals -= 1;
        return Promise.reject(new DOMException('Not allowed', 'NotAllowedError'));
      }
      if (holding) {
        holding = false;
        return new Promise<void>((resolve) => {
          held = () => {
            void realPlay().then(resolve);
          };
        });
      }
      return realPlay();
    };
    return {
      plays,
      refuse: (count) => {
        refusals = count;
      },
      hold: () => {
        holding = true;
        return () => held?.();
      },
    };
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) await tick();
  }

  it('unfreezes the picture with a muted play and pause, and puts the playhead back', async () => {
    const h = setup({ duration: 10 });
    const { plays } = watchPlays(h);
    await h.loadVideo();
    h.click('fwd-frame');
    await tick();
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    const video = h.el<HTMLVideoElement>('video');
    expect(plays).toEqual([true]);
    expect(video.paused).toBe(true);
    expect(video.muted).toBe(false);
    expect(h.media.seeks.at(-1)).toBeCloseTo(1.5 / 30, 9);
    // The play button never showed pause.
    expect(h.el('play-icon').textContent).toBe('▶');
    expect(h.el('play-toggle').getAttribute('aria-label')).toBe('Play');
  });

  it('leaves the page alone when no video is loaded', async () => {
    const h = setup({ duration: 10 });
    const { plays } = watchPlays(h);
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    expect(plays).toEqual([]);
  });

  it('wakes on the next tap when Safari won\'t play on its own, then steps from where it was', async () => {
    const h = setup({ duration: 10 });
    const { plays, refuse } = watchPlays(h);
    await h.loadVideo();
    h.click('fwd-frame');
    await tick();
    refuse(1);
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    expect(plays).toHaveLength(1);
    expect(h.el<HTMLVideoElement>('video').muted).toBe(false);
    h.click('fwd-frame');
    await settle();
    expect(plays).toHaveLength(2);
    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(2.5 / 30, 9);
    // Awake now: the next step needs no wake-up.
    h.click('fwd-frame');
    expect(plays).toHaveLength(2);
    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(3.5 / 30, 9);
  });

  it('wakes before grabbing, so the capture isn\'t black', async () => {
    const h = setup({ duration: 10 });
    const { plays, refuse } = watchPlays(h);
    await h.loadVideo();
    refuse(1);
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(plays).toHaveLength(2);
    expect(h.app.store.count).toBe(1);
  });

  it('takes the playhead to where the scrubber was dragged while waking', async () => {
    const h = setup({ duration: 10 });
    const { hold } = watchPlays(h);
    await h.loadVideo();
    const release = hold();
    setVisibility('hidden');
    setVisibility('visible');
    const seeks = h.media.seeks.length;
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = '5';
    scrub.dispatchEvent(new Event('input'));
    scrub.dispatchEvent(new Event('change'));
    expect(h.media.seeks).toHaveLength(seeks);
    expect(h.el('time-current').textContent).toBe('0:05.000');
    release();
    await settle();
    expect(h.media.seeks.at(-1)).toBe(5);
  });

  it('counts real playback as waking it', async () => {
    const h = setup({ duration: 10 });
    const { plays, refuse } = watchPlays(h);
    await h.loadVideo();
    refuse(1);
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    h.click('play-toggle');
    h.click('play-toggle');
    h.click('fwd-frame');
    expect(plays).toHaveLength(2);
    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(1.5 / 30, 9);
  });

  it('holds a batch run for a tap when Safari won\'t wake the picture on its own', async () => {
    const h = setup({ duration: 10 });
    const { plays, refuse } = watchPlays(h);
    await h.loadVideo();
    // The run starts, and the page goes to the background before its first frame.
    visibility = 'hidden';
    h.click('auto-btn');
    await settle();
    setVisibility('hidden');
    expect(h.app.store.count).toBe(0);
    // Back in front, every attempt that doesn't come from a tap is refused.
    refuse(2);
    setVisibility('visible');
    await settle();
    expect(h.el('progress-label').textContent).toBe('Tap to carry on');
    expect(h.app.store.count).toBe(0);
    h.el('progress-overlay').click();
    await h.app.whenIdle();
    expect(plays).toEqual([true, true, true]);
    expect(h.app.store.count).toBe(10);
  });

  it('can still be stopped while it waits for that tap', async () => {
    const h = setup({ duration: 10 });
    const { refuse } = watchPlays(h);
    await h.loadVideo();
    visibility = 'hidden';
    h.click('auto-btn');
    await settle();
    setVisibility('hidden');
    refuse(5);
    setVisibility('visible');
    await settle();
    h.click('cancel-btn');
    await h.app.whenIdle();
    expect(h.el('progress-overlay').hidden).toBe(true);
    expect(h.app.store.count).toBe(0);
  });
});

describe('grabbing a single frame', () => {
  let h: Harness;
  beforeEach(async () => {
    h = setup({ duration: 10 });
    await h.loadVideo();
  });

  it('captures the current frame into the gallery', async () => {
    stepSecond(h);
    h.click('grab-btn');
    await h.app.whenIdle();

    expect(h.app.store.count).toBe(1);
    expect(h.el('gallery-section').hidden).toBe(false);
    expect(h.el('gallery-count').textContent).toBe('1');
    expect(h.el('gallery').querySelectorAll('.tile')).toHaveLength(1);
    expect(h.el('toast').textContent).toBe('Grabbed 0:01.000');
  });

  it('records the encoding each frame was captured with', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.all[0]!.ext).toBe('jpg');
  });

  it('honours the chosen format and quality', async () => {
    const quality = h.el<HTMLInputElement>('quality');
    quality.value = '50';
    quality.dispatchEvent(new Event('input'));

    h.click('grab-btn');
    await h.app.whenIdle();

    // The frame itself is the first encode; its thumbnail follows.
    expect(h.canvas.blobCalls[0]!.type).toBe('image/jpeg');
    expect(h.canvas.blobCalls[0]!.quality).toBeCloseTo(0.5);
  });

  it('reports an encoder failure without losing the app', async () => {
    const failing = setup({ duration: 10 });
    await failing.loadVideo();
    const video = failing.el<HTMLVideoElement>('video');
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => 0 });

    failing.click('grab-btn');
    await failing.app.whenIdle();

    expect(failing.app.store.count).toBe(0);
    expect(failing.el('toast').textContent).toMatch(/no readable dimensions/);
    expect(failing.el<HTMLButtonElement>('grab-btn').disabled).toBe(false);
  });
});

describe('grabbing a frame already in the gallery', () => {
  let h: Harness;
  beforeEach(async () => {
    h = setup({ duration: 10 });
    await h.loadVideo();
  });

  const video = (): HTMLVideoElement => h.el<HTMLVideoElement>('video');

  it('grabs a new frame, then moves on to the next frame on the next tap', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(1);
    expect(h.el('toast').textContent).toBe('Grabbed 0:00.000');

    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(1);
    expect(video().currentTime).toBeCloseTo(1.5 / 30, 9);
    expect(h.el('frame-count').textContent).toBe('frame 2 / 300');
    expect(h.el('toast').textContent).toBe('Already grabbed — on to frame 2');

    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(2);
    expect(h.el('toast').textContent).toBe('Grabbed 0:00.033');
  });

  it('never makes a second copy, however fast the taps come', async () => {
    for (let i = 0; i < 6; i += 1) h.click('grab-btn');
    await h.app.whenIdle();
    // Grab, move, grab, move, grab, move: three frames, each once.
    expect(h.app.store.all.map((frame) => frame.frameIndex)).toEqual([0, 1, 2]);
    expect(h.el('frame-count').textContent).toBe('frame 4 / 300');
  });

  it('goes back to the first frame from a last frame already grabbed', async () => {
    const scrub = h.el<HTMLInputElement>('scrub');
    scrub.value = '9.99';
    scrub.dispatchEvent(new Event('input'));
    scrub.dispatchEvent(new Event('change'));
    h.click('grab-btn');
    await h.app.whenIdle();
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(video().currentTime).toBeCloseTo(0.5 / 30, 9);
    expect(h.el('frame-count').textContent).toBe('frame 1 / 300');
    expect(h.el('toast').textContent).toBe('Already grabbed — back to frame 1');
    expect(h.app.store.count).toBe(1);
  });

  it('counts a frame grabbed at other output settings as grabbed', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    const formats = h.el('format-group').querySelectorAll('button');
    (formats[0] as HTMLButtonElement).click(); // PNG
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(1);
    expect(h.el('frame-count').textContent).toBe('frame 2 / 300');
  });

  it('treats the same moment in a different video as a new frame', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    await h.loadVideo('Another Clip.mp4');
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(2);
  });

  it('grabs a frame again once its copy has been deleted', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    h.click('clear-all');
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(1);
    expect(h.el('toast').textContent).toBe('Grabbed 0:00.000');
  });

  it('moves on from a grabbed frame even when the gallery is full', async () => {
    h.click('grab-btn');
    await h.app.whenIdle();
    // Fill the rest of the gallery with copies taken out of the store's view.
    const filler = h.app.store.all[0]!;
    for (let i = 1; i < 500; i += 1) {
      h.app.store.add({ ...filler, id: h.app.store.nextId(), frameTime: 5 + i * 0.01, time: 5 + i * 0.01 });
    }
    expect(h.app.store.isFull).toBe(true);
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.el('frame-count').textContent).toBe('frame 2 / 300');
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.el('toast').textContent).toBe('Frame limit reached (500). Export or clear first.');
  });

  it('waits for a seek to land before grabbing, so it draws the frame it names', async () => {
    // Seeks that land only when the test says so.
    h = setup({ duration: 10, stall: true });
    await h.loadVideo();
    let seeking = false;
    Object.defineProperty(video(), 'seeking', { configurable: true, get: () => seeking });
    h.click('fwd-frame');
    seeking = true;
    h.click('grab-btn');
    await tick();
    expect(h.app.store.count).toBe(0);
    seeking = false;
    video().dispatchEvent(new Event('seeked'));
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(1);
    expect(h.app.store.all[0]!.frameIndex).toBe(1);
  });
});

describe('batch extraction', () => {
  it('extracts the whole plan and reports it', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('interval-plus'); // 2s apart -> 5 frames

    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.app.store.count).toBe(5);
    expect(h.el('toast').textContent).toBe('Extracted 5 frames in 0.0 s');
    expect(h.el('progress-overlay').hidden).toBe(true);
    expect(h.el<HTMLButtonElement>('auto-btn').disabled).toBe(false);
  });

  it('opens the progress overlay while it runs', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();

    h.click('auto-btn');
    await tick();
    expect(h.el('progress-overlay').hidden).toBe(false);
    expect(h.el('progress-label').textContent).toBe('Extracting frames…');

    await h.app.whenIdle();
    expect(h.el('progress-bar').style.width).toBe('100%');
  });

  it('records each batch frame\'s number in the clip', async () => {
    const h = setup({ duration: 3 });
    await h.loadVideo();
    h.click('auto-btn'); // every 1 s: frames 0, 30 and 60 of 90
    await h.app.whenIdle();
    expect(h.app.store.all.map((frame) => [frame.frameIndex, frame.frameCount])).toEqual([
      [0, 90],
      [30, 90],
      [60, 90],
    ]);
  });

  it('times the run, and keeps the last run\'s time under the button', async () => {
    let clock = 0;
    const h = setup({
      duration: 10,
      now: () => clock,
      // The extractor hands control back once per frame; each frame takes 100 ms here.
      yieldToUi: () => {
        clock += 100;
        return Promise.resolve();
      },
    });
    await h.loadVideo();
    expect(h.el('last-run').hidden).toBe(true);
    h.click('interval-plus'); // every 2 s: 5 frames
    h.click('auto-btn');
    await h.app.whenIdle();
    expect(h.el('toast').textContent).toBe('Extracted 5 frames in 0.5 s');
    expect(h.el('last-run').hidden).toBe(false);
    expect(h.el('last-run').textContent).toBe('Last run: 5 frames in 0.5 s · 100\u00a0ms per frame');
  });

  it('shows the time so far while it runs, and says when a run was stopped', async () => {
    let clock = 0;
    const h = setup({ duration: 60, stall: false, now: () => clock });
    await h.loadVideo();
    const detail = h.el('progress-detail');
    const seen: string[] = [];
    new MutationObserver(() => seen.push(detail.textContent ?? '')).observe(detail, { childList: true, characterData: true, subtree: true });
    h.el<HTMLVideoElement>('video').addEventListener('seeked', () => {
      clock += 250;
      if (h.app.store.count === 0 && seen.length >= 3) h.click('cancel-btn');
    });
    h.click('auto-btn');
    await h.app.whenIdle();
    await tick();
    expect(seen.some((text) => /^\d+ of \d+ · \d+\.\d s$/.test(text))).toBe(true);
    expect(h.el('last-run').textContent).toMatch(/^Last run: stopped after \d+ frames, \d+\.\d s · \d+\u00a0ms per frame$/);
  });

  it('restores the playhead afterwards', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    stepSecond(h);
    const before = h.el<HTMLVideoElement>('video').currentTime;

    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.el<HTMLVideoElement>('video').currentTime).toBeCloseTo(before, 5);
  });

  it('stops when the user taps Stop and keeps what it captured', async () => {
    const h = setup({ duration: 60 });
    await h.loadVideo();

    h.click('auto-btn');
    await tick();
    h.click('cancel-btn');
    await h.app.whenIdle();

    expect(h.el('toast').textContent).toMatch(/^Stopped — kept \d+ frames$/);
    expect(h.app.store.count).toBeLessThan(60);
    expect(h.el('progress-overlay').hidden).toBe(true);
  });

  it('keeps going when individual frames fail', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('interval-plus');

    let calls = 0;
    const original = h.canvas.toBlob.bind(h.canvas);
    h.canvas.toBlob = (cb, type, quality) => {
      calls += 1;
      // Each frame encodes twice, image then thumbnail; the third is frame two's image.
      if (calls === 3) {
        cb(null);
        return;
      }
      original(cb, type, quality);
    };

    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.el('toast').textContent).toBe('Got 4, skipped 1 in 0.0 s');
    expect(h.app.store.count).toBe(4);
  });

  it('pauses playback before a run', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('play-toggle');
    expect(h.media.playing()).toBe(true);
    h.click('auto-btn');
    await h.app.whenIdle();
    expect(h.media.playing()).toBe(false);
  });

  it('keeps the screen awake for the length of a run and lets go afterwards', async () => {
    let held = 0;
    let released = 0;
    const h = setup({
      duration: 10,
      keepAwake: () => {
        held += 1;
        return Promise.resolve(() => {
          released += 1;
        });
      },
    });
    await h.loadVideo();
    h.click('auto-btn');
    await h.app.whenIdle();
    expect(held).toBe(1);
    expect(released).toBe(1);
    expect(h.app.store.count).toBe(10);
  });

  it('runs without a wake lock when asking for one fails', async () => {
    const h = setup({ duration: 10, keepAwake: () => Promise.reject(new Error('denied')) });
    await h.loadVideo();
    h.click('auto-btn');
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(10);
  });

  describe('while the page is in the background', () => {
    let visibility = 'visible';
    const setVisibility = (state: string): void => {
      visibility = state;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    beforeEach(() => {
      visibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    });
    afterEach(() => {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    });

    it('holds the run until the page is back, then takes the wake lock again', async () => {
      let held = 0;
      const h = setup({
        duration: 10,
        keepAwake: () => {
          held += 1;
          return Promise.resolve(() => {});
        },
      });
      await h.loadVideo();
      visibility = 'hidden';
      h.click('auto-btn');
      for (let i = 0; i < 5; i += 1) await tick();
      expect(h.app.store.count).toBe(0);
      expect(h.media.seeks.filter((t) => t > 0)).toHaveLength(0);

      // A change that leaves the page hidden is not the signal to go on.
      setVisibility('hidden');
      await tick();
      expect(h.media.seeks.filter((t) => t > 0)).toHaveLength(0);

      setVisibility('visible');
      await h.app.whenIdle();
      expect(h.app.store.count).toBe(10);
      expect(held).toBe(2);
    });

    it('can still be stopped while held', async () => {
      const h = setup({ duration: 10 });
      await h.loadVideo();
      visibility = 'hidden';
      h.click('auto-btn');
      await tick();
      h.click('cancel-btn');
      await h.app.whenIdle();
      expect(h.app.store.count).toBe(0);
      expect(h.el('progress-overlay').hidden).toBe(true);
    });
  });

  it('refuses to run an empty plan', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.media.setDuration(0);
    h.el<HTMLVideoElement>('video').dispatchEvent(new Event('loadedmetadata'));

    h.el<HTMLButtonElement>('auto-btn').disabled = false;
    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.el('toast').textContent).toBe('Nothing to extract');
    expect(h.app.store.count).toBe(0);
  });

  it('caps a plan against the remaining gallery capacity', async () => {
    const h = setup({ duration: 100000 });
    await h.loadVideo();
    expect(h.el('plan-summary').textContent).toContain('capped');
  });

  it('skips planned times already in the gallery and says how many', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('interval-plus'); // 2s apart -> 5 frames
    h.click('auto-btn');
    await h.app.whenIdle();

    // Halving the interval re-plans the same five times plus five new ones.
    h.click('interval-minus');
    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.app.store.count).toBe(10);
    expect(h.el('toast').textContent).toBe('Extracted 5 frames in 0.0 s · 5 already grabbed');
  });

  it('runs nothing when every planned time is already grabbed', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('interval-plus');
    h.click('auto-btn');
    await h.app.whenIdle();

    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.app.store.count).toBe(5);
    expect(h.el('toast').textContent).toBe('All 5 frames are already grabbed');
    expect(h.el('progress-overlay').hidden).toBe(true);
  });

  it('leaves out frames already grabbed at other output settings too', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('interval-plus');
    h.click('auto-btn');
    await h.app.whenIdle();

    const formats = h.el('format-group').querySelectorAll('button');
    (formats[0] as HTMLButtonElement).click(); // PNG
    h.click('auto-btn');
    await h.app.whenIdle();

    expect(h.app.store.count).toBe(5);
    expect(h.el('toast').textContent).toBe('All 5 frames are already grabbed');
  });
});

describe('gallery', () => {
  async function withFrames(count: number): Promise<Harness> {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    for (let i = 0; i < count; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    return h;
  }

  it('selects and deselects by tapping a tile', async () => {
    const h = await withFrames(2);
    const tile = h.el('gallery').querySelector<HTMLElement>('.tile')!;

    tile.click();
    expect(h.app.store.selectedCount).toBe(1);
    expect(h.el('gallery').querySelector('.tile')!.classList.contains('is-selected')).toBe(true);
    expect(h.el('gallery-hint').textContent).toMatch(/^1 selected · /);
    expect(h.el('download-label').textContent).toBe('Download 1 selected');

    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    expect(h.app.store.selectedCount).toBe(0);
    expect(h.el('download-label').textContent).toBe('Download all 2');
  });

  it('registers a tap on the tile artwork, not just its border', async () => {
    const h = await withFrames(1);
    h.el('gallery').querySelector<HTMLElement>('.tile__img')!.click();
    expect(h.app.store.selectedCount).toBe(1);
  });

  it('ignores taps on the empty gutter', async () => {
    const h = await withFrames(1);
    h.el('gallery').click();
    expect(h.app.store.selectedCount).toBe(0);
  });

  it('toggles select-all, and says so on the button', async () => {
    const h = await withFrames(3);
    expect(h.el('select-all').textContent).toBe('Select all');
    h.click('select-all');
    expect(h.app.store.selectedCount).toBe(3);
    expect(h.el('select-all').textContent).toBe('Deselect all');
    h.click('select-all');
    expect(h.app.store.selectedCount).toBe(0);
    expect(h.el('select-all').textContent).toBe('Select all');
    // Some but not all selected: it selects the rest.
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    expect(h.el('select-all').textContent).toBe('Select all');
    h.click('select-all');
    expect(h.app.store.selectedCount).toBe(3);
  });

  it('offers to deselect from the bar beside Delete while anything is selected', async () => {
    const h = await withFrames(3);
    expect(h.el('clear-selection').hidden).toBe(true);
    h.el('gallery').querySelectorAll<HTMLElement>('.tile')[1]!.click();
    expect(h.el('clear-selection').hidden).toBe(false);
    expect(h.el('delete-selected').textContent).toBe('Delete');
    h.click('clear-selection');
    expect(h.app.store.selectedCount).toBe(0);
    expect(h.el('clear-selection').hidden).toBe(true);
  });

  it('deletes the selection, and releases its URLs once it can no longer be undone', async () => {
    const h = await withFrames(3);
    const first = h.app.store.all[0]!;
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    h.click('delete-selected');

    expect(h.app.store.count).toBe(2);
    expect(h.el('undo-bar').hidden).toBe(false);
    expect(h.el('undo-text').textContent).toBe('Deleted 0:01.000');
    expect(h.revoked).not.toContain(first.url);
    // A second delete ends the chance to undo the first.
    h.click('select-all');
    h.click('delete-selected');
    expect(h.el('undo-text').textContent).toBe('Deleted 2 frames');
    expect(h.revoked).toContain(first.url);
  });

  it('disables delete when nothing is selected', async () => {
    const h = await withFrames(1);
    expect(h.el<HTMLButtonElement>('delete-selected').disabled).toBe(true);
  });

  it('clears everything on a confirming second tap and hides the gallery again', async () => {
    const h = await withFrames(2);
    expect(h.el('clear-all').textContent).toBe('Delete all frames');
    h.click('clear-all');
    expect(h.app.store.count).toBe(2);
    expect(h.el('clear-all').textContent).toBe('Tap again to delete all 2');

    h.click('clear-all');
    expect(h.app.store.count).toBe(0);
    expect(h.el('gallery-section').hidden).toBe(true);
    expect(h.el('clear-all').textContent).toBe('Delete all frames');
  });

  it('clears a single frame without asking', async () => {
    const h = await withFrames(1);
    h.click('clear-all');
    expect(h.app.store.count).toBe(0);
  });

  it('lets the offer to clear lapse', async () => {
    const timers = new ManualTimers();
    const h = setup({ duration: 10, timers });
    await h.loadVideo();
    for (const t of [1, 2]) {
      h.el<HTMLVideoElement>('video').currentTime = t;
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    h.click('clear-all');
    timers.advance(4000);
    expect(h.el('clear-all').textContent).toBe('Delete all frames');
    h.click('clear-all');
    expect(h.app.store.count).toBe(2);
    expect(h.el('clear-all').textContent).toBe('Tap again to delete all 2');
  });

  it('withdraws the offer to clear when the gallery changes', async () => {
    const h = await withFrames(3);
    h.click('clear-all');
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    expect(h.el('clear-all').textContent).toBe('Delete all frames');
    h.click('clear-all');
    expect(h.app.store.count).toBe(3);
  });

  it('keeps a tile and its image in place when another frame is selected', async () => {
    const h = await withFrames(3);
    const before = [...h.el('gallery').querySelectorAll('.tile__img')];
    h.el('gallery').querySelectorAll<HTMLElement>('.tile')[1]!.click();
    const after = [...h.el('gallery').querySelectorAll('.tile__img')];
    expect(after).toHaveLength(3);
    after.forEach((img, index) => expect(img).toBe(before[index]));
    expect(h.el('gallery').querySelectorAll('.tile.is-selected')).toHaveLength(1);
  });

  it('re-orders existing tiles rather than rebuilding them', async () => {
    const h = await withFrames(3);
    const before = new Set(h.el('gallery').querySelectorAll('.tile__img'));
    h.click('sort-sharp');
    h.click('sort-time');
    for (const img of h.el('gallery').querySelectorAll('.tile__img')) expect(before.has(img)).toBe(true);
  });

  it('shows a thumbnail in the tile, not the full-size image', async () => {
    const h = await withFrames(1);
    // Encodes: the 1920-wide frame, then its 512-wide thumbnail.
    expect(h.canvas.blobCalls.map((call) => call.type)).toEqual(['image/jpeg', 'image/jpeg']);
    expect(h.canvas.blobCalls[1]!.quality).toBeCloseTo(0.8);
    expect(h.canvas.sizes.at(-1)).toEqual({ width: 512, height: 288 });
    // One object URL per frame: the tile's. The full image gets one only in the viewer.
    expect(h.el('gallery').querySelector<HTMLImageElement>('.tile__img')!.src).toBe('blob:2');
  });

  it('labels each tile with its timecode', async () => {
    const h = await withFrames(2);
    const times = [...h.el('gallery').querySelectorAll('.tile__time')].map((n) => n.textContent);
    expect(times).toEqual(['0:01.000', '0:02.000']);
    // One video: no video names over the frames.
    expect(h.el('gallery').querySelector('.gallery__group')).toBeNull();
  });
});

describe('gallery with frames from several videos', () => {
  /** Files whose modification time reads differently every time, as Safari can report it. */
  function restlessFiles(names: readonly string[]): File[] {
    let clock = 1_700_000_000_000;
    return names.map((name) => {
      const file = new File(['data'], name, { type: 'video/mp4' });
      Object.defineProperty(file, 'lastModified', { get: () => (clock += 1) });
      return file;
    });
  }

  async function pick(h: Harness, files: readonly File[]): Promise<void> {
    const input = h.el<HTMLInputElement>('file-input');
    setFiles(input, [...files]);
    input.dispatchEvent(new Event('change'));
    await h.metadataArrives();
  }

  async function grabAt(h: Harness, seconds: number): Promise<void> {
    h.el<HTMLVideoElement>('video').currentTime = seconds;
    h.click('grab-btn');
    await h.app.whenIdle();
  }

  async function nextVideo(h: Harness): Promise<void> {
    h.click('next-video');
    await h.metadataArrives();
  }

  /** What the gallery shows, top to bottom: video names and tile times. */
  function shown(h: Harness): string[] {
    return [...h.el('gallery').children].map((item) =>
      item.classList.contains('gallery__group')
        ? `${item.querySelector('.gallery__group-name')!.textContent} (${item.querySelector('.gallery__group-count')!.textContent})`
        : item.querySelector('.tile__time')!.textContent!,
    );
  }

  it('keeps one video\'s frames together when its modification time changes on every read', async () => {
    const h = setup({ duration: 10 });
    await pick(h, restlessFiles(['Beach.mov', 'Dog.mp4', 'Cat.mp4']));
    await grabAt(h, 5.5);
    await nextVideo(h);
    await grabAt(h, 2.5);
    await nextVideo(h);
    await nextVideo(h); // round to Beach again
    await grabAt(h, 1.5);
    expect(shown(h)).toEqual(['Beach (2 frames)', '0:01.500', '0:05.500', 'Dog (1 frame)', '0:02.500']);
    // Still the same video, so a frame already grabbed from it is recognised.
    await grabAt(h, 5.5);
    expect(h.app.store.count).toBe(3);
    expect(h.el('toast').textContent).toMatch(/^Already grabbed/);
  });

  it('shows the videos in the order they were picked, whichever was grabbed from first', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Dog.mp4']);
    await nextVideo(h);
    await grabAt(h, 3.5);
    await nextVideo(h);
    await grabAt(h, 7.5);
    expect(shown(h)).toEqual(['Beach (1 frame)', '0:07.500', 'Dog (1 frame)', '0:03.500']);
    // A later pick goes after them.
    await h.loadVideos(['Bird.mov']);
    await grabAt(h, 0.5);
    expect(shown(h).filter((item) => item.includes('('))).toEqual(['Beach (1 frame)', 'Dog (1 frame)', 'Bird (1 frame)']);
  });

  it('sorts sharpest first within each video, never mixing videos', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Dog.mp4']);
    const frame = (id: string, videoKey: string, source: string, time: number, sharpness: number | null): Frame => ({
      id,
      time,
      frameTime: time,
      frameIndex: 0,
      frameCount: 1,
      blob: new Blob(['x']),
      url: `blob:${id}`,
      width: 10,
      height: 10,
      ext: 'jpg',
      videoKey,
      source,
      signature: 'sig',
      sharpness,
    });
    // The picked files hold 4 bytes each: their keys are size and name.
    const beach = '4:Beach.mov';
    h.app.store.addMany([
      frame('a', beach, 'Beach', 1, 20),
      frame('b', beach, 'Beach', 2, 90),
      frame('c', '4:Dog.mp4', 'Dog', 1, 95),
      frame('d', '4:Dog.mp4', 'Dog', 2, null),
      frame('e', '4:Dog.mp4', 'Dog', 3, 50),
    ]);
    expect(shown(h)).toEqual(['Beach (2 frames)', '0:01.000', '0:02.000', 'Dog (3 frames)', '0:01.000', '0:02.000', '0:03.000']);
    h.click('sort-sharp');
    expect(shown(h)).toEqual(['Beach (2 frames)', '0:02.000', '0:01.000', 'Dog (3 frames)', '0:01.000', '0:03.000', '0:02.000']);
  });

  it('keeps the video names in place when a frame is selected, and drops one when its video is emptied', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideos(['Beach.mov', 'Dog.mp4']);
    await grabAt(h, 1.5);
    await nextVideo(h);
    await grabAt(h, 2.5);
    const before = [...h.el('gallery').children];
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    const after = [...h.el('gallery').children];
    expect(after).toHaveLength(before.length);
    after.forEach((item, index) => expect(item).toBe(before[index]));

    h.click('delete-selected');
    // One video left: no names at all.
    expect(shown(h)).toEqual(['0:02.500']);
    h.click('undo-btn');
    expect(shown(h)).toEqual(['Beach (1 frame)', '0:01.500', 'Dog (1 frame)', '0:02.500']);
  });
});

describe('frame viewer', () => {
  async function withFrames(
    count: number,
    options: Parameters<typeof setup>[0] = {},
  ): Promise<Harness> {
    const h = setup({ duration: 10, ...options });
    await h.loadVideo();
    for (let i = 0; i < count; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    return h;
  }

  const open = (h: Harness, index: number): void => {
    h.el('gallery').querySelectorAll<HTMLElement>('.tile__view')[index]!.click();
  };

  it('opens on the frame whose corner was tapped, without selecting it', async () => {
    const h = await withFrames(3);
    open(h, 1);

    expect(h.el('viewer').hidden).toBe(false);
    expect(h.app.store.selectedCount).toBe(0);
    expect(h.el('viewer-title').textContent).toBe('0:02.000 · frame 61 / 300');
    expect(h.el('viewer-meta').textContent).toBe('2 of 3 in the gallery · 1920×1080 · JPG · 8 B');
    expect(document.body.classList.contains('is-locked')).toBe(true);
    expect(document.activeElement).toBe(h.el('viewer-close'));
  });

  it('opens from a tap on the icon inside the corner button', async () => {
    const h = await withFrames(1);
    h.el('gallery').querySelector<SVGElement>('.tile__view-icon')!.dispatchEvent(
      new Event('click', { bubbles: true }),
    );
    expect(h.el('viewer').hidden).toBe(false);
  });

  it('shows the full-size image, and releases it when closed', async () => {
    const h = await withFrames(2);
    open(h, 0);
    const src = h.el<HTMLImageElement>('viewer-img').src;
    expect(src).not.toBe(h.el('gallery').querySelector<HTMLImageElement>('.tile__img')!.src);

    h.click('viewer-close');
    expect(h.el('viewer').hidden).toBe(true);
    expect(h.revoked).toContain(src);
    expect(h.el<HTMLImageElement>('viewer-img').hasAttribute('src')).toBe(false);
    expect(document.body.classList.contains('is-locked')).toBe(false);
    expect(document.activeElement).toBe(h.el('gallery').querySelector('.tile__view'));
  });

  it('pages through the gallery and stops at either end', async () => {
    const h = await withFrames(3);
    open(h, 0);
    expect(h.el<HTMLButtonElement>('viewer-prev').disabled).toBe(true);
    const first = h.el<HTMLImageElement>('viewer-img').src;
    const firstImg = h.el<HTMLImageElement>('viewer-img');

    h.click('viewer-next');
    expect(h.el('viewer-title').textContent).toBe('0:02.000 · frame 61 / 300');
    expect(h.el('viewer-meta').textContent).toMatch(/^2 of 3 in the gallery · /);
    expect(h.el('viewer-img')).not.toBe(firstImg);
    // One step away it is kept for stepping back; two steps away it is let go.
    expect(h.revoked).not.toContain(first);
    h.click('viewer-next');
    expect(h.revoked).toContain(first);
    expect(h.el('viewer-title').textContent).toBe('0:03.000 · frame 91 / 300');
    expect(h.el<HTMLButtonElement>('viewer-next').disabled).toBe(true);
    h.click('viewer-prev');
    expect(h.el('viewer-title').textContent).toBe('0:02.000 · frame 61 / 300');
  });

  it('follows the gallery order when sorted by sharpness', async () => {
    const h = await withFrames(2);
    h.click('sort-sharp');
    const order = [...h.el('gallery').querySelectorAll('.tile__time')].map((n) => n.textContent);
    open(h, 0);
    expect(h.el('viewer-title').textContent).toMatch(new RegExp(`^${order[0]} · frame \\d+ / 300$`));
    expect(h.el('viewer-meta').textContent).toMatch(/^1 of 2 in the gallery/);
    h.click('viewer-next');
    expect(h.el('viewer-title').textContent).toMatch(new RegExp(`^${order[1]} · frame \\d+ / 300$`));
    expect(h.el('viewer-meta').textContent).toMatch(/^2 of 2 in the gallery/);
  });

  it('pages with the arrow keys and closes on Escape', async () => {
    const h = await withFrames(2);
    const key = (name: string): void => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: name }));
    };
    // Keys do nothing while the viewer is closed.
    key('ArrowRight');
    expect(h.el('viewer').hidden).toBe(true);

    open(h, 0);
    key('ArrowRight');
    expect(h.el('viewer-title').textContent).toBe('0:02.000 · frame 61 / 300');
    key('ArrowLeft');
    expect(h.el('viewer-title').textContent).toBe('0:01.000 · frame 31 / 300');
    key('a');
    expect(h.el('viewer').hidden).toBe(false);
    key('Escape');
    expect(h.el('viewer').hidden).toBe(true);
  });

  describe('swiping', () => {
    const touch = (type: string, points: Array<{ x: number; y: number }>): Event => {
      const event = new Event(type, { bubbles: true });
      const list = points.map((p) => ({ clientX: p.x, clientY: p.y }));
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : list });
      Object.defineProperty(event, 'changedTouches', { value: list });
      return event;
    };
    const swipe = (h: Harness, from: { x: number; y: number }, to: { x: number; y: number }): void => {
      h.el('viewer-stage').dispatchEvent(touch('touchstart', [from]));
      h.el('viewer-stage').dispatchEvent(touch('touchend', [to]));
    };

    it('turns the page on a horizontal swipe', async () => {
      const h = await withFrames(3);
      open(h, 0);
      swipe(h, { x: 300, y: 200 }, { x: 100, y: 210 });
      expect(h.el('viewer-title').textContent).toBe('0:02.000 · frame 61 / 300');
      swipe(h, { x: 100, y: 200 }, { x: 300, y: 190 });
      expect(h.el('viewer-title').textContent).toBe('0:01.000 · frame 31 / 300');
    });

    it('ignores short, vertical and multi-finger drags', async () => {
      const h = await withFrames(3);
      open(h, 0);
      swipe(h, { x: 300, y: 200 }, { x: 280, y: 200 });
      swipe(h, { x: 300, y: 200 }, { x: 200, y: 400 });
      h.el('viewer-stage').dispatchEvent(
        touch('touchstart', [
          { x: 300, y: 200 },
          { x: 320, y: 220 },
        ]),
      );
      h.el('viewer-stage').dispatchEvent(touch('touchend', [{ x: 100, y: 200 }]));
      // A lift with nothing reported is ignored too.
      h.el('viewer-stage').dispatchEvent(touch('touchstart', [{ x: 300, y: 200 }]));
      h.el('viewer-stage').dispatchEvent(touch('touchend', []));
      expect(h.el('viewer-title').textContent).toBe('0:01.000 · frame 31 / 300');
    });

    it('leaves a drag alone while the page is pinch-zoomed', async () => {
      const h = await withFrames(3);
      open(h, 0);
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: { scale: 2.5 } });
      swipe(h, { x: 300, y: 200 }, { x: 100, y: 200 });
      delete (window as unknown as Record<string, unknown>).visualViewport;
      expect(h.el('viewer-title').textContent).toBe('0:01.000 · frame 31 / 300');
    });
  });

  it('selects and deselects the frame on show', async () => {
    const h = await withFrames(2);
    open(h, 1);
    h.click('viewer-select');
    expect(h.app.store.isSelected(h.app.store.all[1]!.id)).toBe(true);
    expect(h.el('viewer-select').getAttribute('aria-pressed')).toBe('true');
    expect(h.el('viewer-select').textContent).toBe('Selected ✓');
    expect(h.el('gallery').querySelectorAll('.tile')[1]!.classList.contains('is-selected')).toBe(true);

    h.click('viewer-select');
    expect(h.app.store.selectedCount).toBe(0);
    expect(h.el('viewer-select').textContent).toBe('Select');
  });

  it('deletes the frame on show and moves to its neighbour', async () => {
    const h = await withFrames(3);
    open(h, 1);
    h.click('viewer-delete');
    expect(h.app.store.count).toBe(2);
    expect(h.el('viewer-title').textContent).toBe('0:03.000 · frame 91 / 300');

    h.click('viewer-delete');
    expect(h.el('viewer-title').textContent).toBe('0:01.000 · frame 31 / 300');

    h.click('viewer-delete');
    expect(h.app.store.count).toBe(0);
    expect(h.el('viewer').hidden).toBe(true);
    expect(h.el('undo-text').textContent).toBe('Deleted 0:01.000');
  });

  it('puts a frame deleted in the viewer back with Undo', async () => {
    const h = await withFrames(2);
    const shown = h.app.store.all[1]!;
    open(h, 1);
    h.click('viewer-delete');
    expect(h.app.store.count).toBe(1);
    h.click('undo-btn');
    expect(h.app.store.all.map((frame) => frame.id)).toEqual([h.app.store.all[0]!.id, shown.id]);
    expect(h.el('undo-bar').hidden).toBe(true);
    expect(h.el('toast').textContent).toBe('Put back 1 frame');
    expect(h.revoked).not.toContain(shown.url);
  });

  it('closes when its frame is removed from underneath it', async () => {
    const h = await withFrames(2);
    open(h, 0);
    h.app.store.clear();
    expect(h.el('viewer').hidden).toBe(true);
  });

  it('puts messages at the bottom of the screen while open, not under the hidden video', async () => {
    const h = await withFrames(2);
    const stage = h.el('video').parentElement!;
    stage.getBoundingClientRect = () => ({ top: 80, bottom: 320, height: 240 }) as DOMRect;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    open(h, 0);
    h.click('viewer-delete');
    expect(h.el('toast').dataset.anchor).toBe('screen');
  });

  it('returns the playhead to the moment a frame came from', async () => {
    const h = await withFrames(3);
    const video = h.el<HTMLVideoElement>('video');
    const scrolled: unknown[] = [];
    video.scrollIntoView = (arg?: unknown) => {
      scrolled.push(arg);
    };
    h.click('play-toggle');
    open(h, 0);
    h.click('viewer-goto');

    expect(h.el('viewer').hidden).toBe(true);
    expect(video.currentTime).toBeCloseTo(30.5 / 30, 6);
    expect(h.media.playing()).toBe(false);
    expect(scrolled).toEqual([{ block: 'center' }]);
  });

  it('will not jump to a moment on a different video', async () => {
    const h = await withFrames(1);
    await h.loadVideo('Other.mp4');
    open(h, 0);
    expect(h.el<HTMLButtonElement>('viewer-goto').disabled).toBe(true);
  });

  it('saves just the frame on show, through the share sheet when there is one', async () => {
    const h = await withFrames(3, { shareFiles: () => Promise.resolve('shared') });
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    open(h, 2);
    h.click('viewer-save');
    await h.app.whenIdle();

    expect(h.shareCalls).toHaveLength(1);
    expect(h.shareCalls[0]).toEqual([
      { blob: h.app.store.all[2]!.blob, filename: 'My-Clip_001_00h00m03s000.jpg' },
    ]);
  });

  it('saves the frame on show as a plain download otherwise', async () => {
    const h = await withFrames(2);
    open(h, 1);
    h.click('viewer-save');
    await h.app.whenIdle();
    expect(h.downloads.map((d) => d.filename)).toEqual(['My-Clip_001_00h00m02s000.jpg']);
  });

  it('ignores its buttons once closed', async () => {
    const h = await withFrames(2);
    open(h, 0);
    h.click('viewer-close');
    for (const id of ['viewer-select', 'viewer-delete', 'viewer-goto', 'viewer-save', 'viewer-next']) {
      h.click(id);
    }
    await h.app.whenIdle();
    expect(h.app.store.count).toBe(2);
    expect(h.app.store.selectedCount).toBe(0);
    expect(h.downloads).toHaveLength(0);
  });

  describe('full-size pictures that take time to decode', () => {
    /** Decodes under way, by image source, finished when the test says so. */
    let decoding: Map<string, { finish: () => void; fail: () => void }>;

    beforeEach(() => {
      decoding = new Map();
      Object.defineProperty(HTMLImageElement.prototype, 'decode', {
        configurable: true,
        value(this: HTMLImageElement) {
          return new Promise<void>((resolve, reject) => {
            decoding.set(this.src, { finish: resolve, fail: () => reject(new Error('cannot decode')) });
          });
        },
      });
    });
    afterEach(() => {
      delete (HTMLImageElement.prototype as unknown as { decode?: unknown }).decode;
    });

    const shownId = (h: Harness): string | undefined => h.el('viewer-img').dataset.id;
    const idAt = (h: Harness, index: number): string => h.app.store.all[index]!.id;
    async function finishAll(): Promise<void> {
      for (const each of decoding.values()) each.finish();
      decoding.clear();
      await tick();
    }

    it('keeps the last picture up until the next one can be painted, so nothing flashes', async () => {
      const h = await withFrames(4);
      open(h, 0);
      await finishAll();
      expect(shownId(h)).toBe(idAt(h, 0));

      // Two steps at once: the second lands on a picture that isn't ready.
      h.click('viewer-next');
      h.click('viewer-next');
      expect(h.el('viewer-meta').textContent).toMatch(/^3 of 4 in the gallery/);
      expect(h.el<HTMLImageElement>('viewer-img').hasAttribute('src')).toBe(true);
      expect(shownId(h)).not.toBe(idAt(h, 2));

      await finishAll();
      expect(shownId(h)).toBe(idAt(h, 2));
      expect(document.querySelectorAll('.viewer__img')).toHaveLength(1);
    });

    it('gets the frames either side ready, so a step shows at once', async () => {
      const h = await withFrames(3);
      open(h, 1);
      // The frame asked for comes first, then its neighbours.
      expect(decoding.size).toBe(1);
      await finishAll();
      expect(decoding.size).toBe(2);
      await finishAll();

      h.click('viewer-next');
      expect(shownId(h)).toBe(idAt(h, 2));
      h.click('viewer-prev');
      h.click('viewer-prev');
      expect(shownId(h)).toBe(idAt(h, 1));
    });

    it('decodes very large frames only when they are asked for', async () => {
      const h = setup({ duration: 10 });
      await h.loadVideo();
      h.media.setSize(7680, 4320);
      for (let i = 0; i < 2; i += 1) {
        stepSecond(h);
        h.click('grab-btn');
        await h.app.whenIdle();
      }
      open(h, 0);
      await finishAll();
      expect(shownId(h)).toBe(idAt(h, 0));
      expect(decoding.size).toBe(0);
    });

    it('shows a picture that fails to decode rather than leaving the last frame up', async () => {
      const h = await withFrames(2);
      open(h, 0);
      for (const each of decoding.values()) each.fail();
      await tick();
      expect(shownId(h)).toBe(idAt(h, 0));
    });

    it('lets go of everything when closed part-way through a decode', async () => {
      const h = await withFrames(3);
      open(h, 0);
      await finishAll();
      const under = [...decoding.keys()];
      expect(under).toHaveLength(1);
      h.click('viewer-close');
      expect(h.revoked).toEqual(expect.arrayContaining(under));
      await finishAll();
      expect(h.el<HTMLImageElement>('viewer-img').hasAttribute('src')).toBe(false);
    });
  });

  it('releases the image on teardown', async () => {
    const h = await withFrames(1);
    open(h, 0);
    const src = h.el<HTMLImageElement>('viewer-img').src;
    h.app.destroy();
    expect(h.revoked).toContain(src);
  });
});

/** A sine grating: a short period is crisp detail, a long one is soft. */
function grating(width: number, height: number, period: number): { data: Uint8ClampedArray; width: number; height: number } {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = Math.round(127.5 + 127.5 * Math.sin((2 * Math.PI * (x + y)) / period));
      const o = (y * width + x) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

describe('sharpness in the gallery', () => {
  /** Three grabs at 0:01, 0:02, 0:03: soft, crisp, in between. */
  async function withScoredFrames(): Promise<Harness> {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    const periods = [48, 3, 12];
    let call = 0;
    h.canvas.context.imageData = (_x, _y, w, hgt) => grating(w, hgt, periods[call++]!);
    for (let i = 0; i < periods.length; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    return h;
  }

  const tileTimes = (h: Harness): string[] =>
    [...h.el('gallery').querySelectorAll('.tile__time')].map((n) => n.textContent ?? '');
  const badges = (h: Harness): number[] =>
    [...h.el('gallery').querySelectorAll('.tile__sharp')].map((n) => Number(n.textContent));

  it('shows the score in the viewer', async () => {
    const h = await withScoredFrames();
    h.el('gallery').querySelectorAll<HTMLElement>('.tile__view')[1]!.click();
    expect(h.el('viewer-meta').textContent).toMatch(/^\d of \d in the gallery · 1920×1080 · JPG · 8 B · sharpness \d+$/);
  });

  it('scores every captured frame and shows it on the tile', async () => {
    const h = await withScoredFrames();
    const scores = h.app.store.all.map((f) => f.sharpness!);
    expect(scores.every((s) => Number.isInteger(s) && s >= 0 && s <= 100)).toBe(true);
    expect(badges(h)).toEqual(scores);
    // Crisp beats in-between beats soft.
    expect(scores[1]!).toBeGreaterThan(scores[2]!);
    expect(scores[2]!).toBeGreaterThan(scores[0]!);
    const label = h.el('gallery').querySelectorAll('.tile')[1]!.getAttribute('aria-label');
    expect(label).toBe(`Frame at 0:02.000, sharpness ${scores[1]} of 100`);
  });

  it('shows no badge when a frame could not be scored', async () => {
    // The fake canvas hands back a flat grey frame by default: nothing to judge.
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(h.app.store.all[0]!.sharpness).toBeNull();
    expect(h.el('gallery').querySelector('.tile__sharp')).toBeNull();
    expect(h.el('gallery').querySelector('.tile')!.getAttribute('aria-label')).toBe('Frame at 0:00.000');
  });

  it('starts in time order', async () => {
    const h = await withScoredFrames();
    expect(tileTimes(h)).toEqual(['0:01.000', '0:02.000', '0:03.000']);
    expect(h.el('sort-time').getAttribute('aria-checked')).toBe('true');
    expect(h.el('sort-sharp').getAttribute('aria-checked')).toBe('false');
  });

  it('reorders the view sharpest first, and back', async () => {
    const h = await withScoredFrames();

    h.click('sort-sharp');
    expect(tileTimes(h)).toEqual(['0:02.000', '0:03.000', '0:01.000']);
    const shown = badges(h);
    expect([...shown].sort((a, b) => b - a)).toEqual(shown);
    expect(h.el('sort-sharp').classList.contains('is-active')).toBe(true);
    expect(h.el('sort-sharp').getAttribute('aria-checked')).toBe('true');
    expect(h.el('sort-time').getAttribute('aria-checked')).toBe('false');

    h.click('sort-time');
    expect(tileTimes(h)).toEqual(['0:01.000', '0:02.000', '0:03.000']);
    expect(h.el('sort-time').classList.contains('is-active')).toBe(true);
  });

  it('keeps sorting sharpest first as more frames arrive', async () => {
    const h = await withScoredFrames();
    h.click('sort-sharp');
    // Softer than anything already grabbed, so it belongs at the end.
    h.canvas.context.imageData = (_x, _y, w, hgt) => grating(w, hgt, 96);
    stepSecond(h);
    h.click('grab-btn');
    await h.app.whenIdle();
    expect(tileTimes(h)).toEqual(['0:02.000', '0:03.000', '0:01.000', '0:04.000']);
  });

  it('leaves the store, and so export numbering, in time order', async () => {
    const h = await withScoredFrames();
    h.click('sort-sharp');
    expect(h.app.store.all.map((f) => Math.round(f.time * 30 - 0.5))).toEqual([30, 60, 90]);

    h.click('download-zip');
    await h.app.whenIdle();
    const names = await readZipNames(h.downloads[0]!.blob);
    expect(names.map((n) => n.replace(/^.*_(\d+)_.*$/, '$1'))).toEqual(['001', '002', '003']);
  });

  it('selects the tile that was tapped, whatever the order on screen', async () => {
    const h = await withScoredFrames();
    h.click('sort-sharp');
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    expect(h.app.store.all.filter((f) => h.app.store.isSelected(f.id)).map((f) => Math.round(f.time * 30 - 0.5))).toEqual([60]);
  });
});

/** Pull the entry names out of a store-only archive by walking its local headers. */
async function readZipNames(blob: Blob): Promise<string[]> {
  const data = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const names: string[] = [];
  let cursor = 0;
  while (cursor + 30 <= data.length && view.getUint32(cursor, true) === 0x04034b50) {
    const size = view.getUint32(cursor + 18, true);
    const nameLength = view.getUint16(cursor + 26, true);
    const extraLength = view.getUint16(cursor + 28, true);
    names.push(new TextDecoder().decode(data.slice(cursor + 30, cursor + 30 + nameLength)));
    cursor += 30 + nameLength + extraLength + size;
  }
  return names;
}

describe('export', () => {
  async function withFrames(
    count: number,
    shareFiles?: (files: readonly ShareCandidate[]) => Promise<ShareOutcome>,
  ): Promise<Harness> {
    const h = setup({ duration: 10, ...(shareFiles ? { shareFiles } : {}) });
    await h.loadVideo();
    for (let i = 0; i < count; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    return h;
  }

  it('saves a lone frame as a plain image, not an archive', async () => {
    const h = await withFrames(1);
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads).toHaveLength(1);
    expect(h.downloads[0]!.filename).toBe('My-Clip_001_00h00m01s000.jpg');
    expect(h.el('toast').textContent).toBe('Saved 1 frame');
  });

  it('bundles several frames into a zip named after the video', async () => {
    const h = await withFrames(3);
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads).toHaveLength(1);
    expect(h.downloads[0]!.filename).toBe('My-Clip_frames.zip');
    expect(h.downloads[0]!.blob.type).toBe('application/zip');
    expect(h.downloads[0]!.blob.size).toBeGreaterThan(22);
    expect(h.el('toast').textContent).toMatch(/^Saved 3 frames · /);
  });

  it('names each saved frame after the video it came from', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo('Beach Day.mov');
    stepSecond(h);
    h.click('grab-btn');
    await h.app.whenIdle();
    await h.loadVideo('Dog.mp4');
    // The test video keeps its playhead across loads; a real one starts again at 0.
    stepSecond(h, -1);
    h.click('grab-btn');
    await h.app.whenIdle();
    stepSecond(h);
    stepSecond(h);
    h.click('grab-btn');
    await h.app.whenIdle();

    // The gallery keeps the beach frame first, though the dog's first frame is earlier in its clip.
    expect([...h.el('gallery').querySelectorAll('.tile__time')].map((n) => n.textContent)).toEqual([
      '0:01.000',
      '0:00.000',
      '0:02.000',
    ]);
    h.click('download-zip');
    await h.app.whenIdle();
    expect(await readZipNames(h.downloads[0]!.blob)).toEqual([
      'Beach-Day_001_00h00m01s000.jpg',
      'Dog_002_00h00m00s000.jpg',
      'Dog_003_00h00m02s000.jpg',
    ]);
    expect(h.downloads[0]!.filename).toBe('GitFrame_frames.zip');
  });

  it('numbers archived frames sequentially in time order', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('interval-plus'); // 2s apart -> 5 frames
    h.click('auto-btn');
    await h.app.whenIdle();

    h.click('download-zip');
    await h.app.whenIdle();

    const names = await readZipNames(h.downloads[0]!.blob);
    expect(names).toEqual([
      'My-Clip_001_00h00m00s000.jpg',
      'My-Clip_002_00h00m02s000.jpg',
      'My-Clip_003_00h00m04s000.jpg',
      'My-Clip_004_00h00m06s000.jpg',
      'My-Clip_005_00h00m08s000.jpg',
    ]);
  });

  it('numbers a mixed batch and single grab without repeating a sequence', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('grab-btn');
    await h.app.whenIdle();
    h.click('interval-plus');
    h.click('auto-btn');
    await h.app.whenIdle();

    h.click('download-zip');
    await h.app.whenIdle();

    const names = await readZipNames(h.downloads[0]!.blob);
    const sequences = names.map((name) => name.split('_')[1]);
    expect(new Set(sequences).size).toBe(names.length);
    expect(sequences).toEqual([...sequences].sort());
  });

  it('exports only the selection when one exists', async () => {
    const h = await withFrames(3);
    h.el('gallery').querySelector<HTMLElement>('.tile')!.click();
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads[0]!.filename).toBe('My-Clip_001_00h00m01s000.jpg');
  });

  it('can be cancelled mid-package', async () => {
    const h = await withFrames(3);
    h.click('download-zip');
    await tick();
    h.click('cancel-btn');
    await h.app.whenIdle();

    expect(h.el('progress-overlay').hidden).toBe(true);
    expect(h.el<HTMLButtonElement>('download-zip').disabled).toBe(false);
  });

  it('says so when there is nothing to save', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('download-zip');
    await h.app.whenIdle();
    expect(h.el('toast').textContent).toBe('No frames to download');
  });

  it('reports a packaging failure instead of hanging', async () => {
    const h = await withFrames(2);
    const first = h.app.store.all[0]!;
    Object.defineProperty(first.blob, 'arrayBuffer', {
      configurable: true,
      value: () => Promise.reject(new Error('read failed')),
    });

    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.el('toast').textContent).toBe('read failed');
    expect(h.el('progress-overlay').hidden).toBe(true);
  });
});

describe('export via the share sheet', () => {
  async function withFrames(
    count: number,
    shareFiles: (files: readonly ShareCandidate[]) => Promise<ShareOutcome>,
  ): Promise<Harness> {
    const h = setup({ duration: 10, shareFiles });
    await h.loadVideo();
    for (let i = 0; i < count; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    return h;
  }

  it('offers a single frame to the share sheet instead of downloading it', async () => {
    const h = await withFrames(1, () => Promise.resolve('shared'));
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads).toHaveLength(0);
    expect(h.shareCalls).toHaveLength(1);
    expect(h.shareCalls[0]).toEqual([{ blob: h.app.store.all[0]!.blob, filename: 'My-Clip_001_00h00m01s000.jpg' }]);
    expect(h.el('toast').textContent).toBe('Shared 1 frame');
  });

  it('offers a whole batch as raw images rather than zipping them first', async () => {
    const h = await withFrames(3, () => Promise.resolve('shared'));
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads).toHaveLength(0);
    expect(h.shareCalls).toHaveLength(1);
    const shared = h.shareCalls[0]!;
    expect(shared).toHaveLength(3);
    expect(shared.map((f) => f.filename)).toEqual([
      'My-Clip_001_00h00m01s000.jpg',
      'My-Clip_002_00h00m02s000.jpg',
      'My-Clip_003_00h00m03s000.jpg',
    ]);
    // Every frame goes over as its own image — nothing gets zipped first.
    for (const file of shared) expect(file.blob.type).toBe('image/jpeg');
    expect(h.el('toast').textContent).toBe('Shared 3 frames');
  });

  it('falls back to a plain download when the share sheet is unsupported', async () => {
    const h = await withFrames(1, () => Promise.resolve('unsupported'));
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.shareCalls).toHaveLength(1);
    expect(h.downloads).toHaveLength(1);
    expect(h.downloads[0]!.filename).toBe('My-Clip_001_00h00m01s000.jpg');
    expect(h.el('toast').textContent).toBe('Saved 1 frame');
  });

  it('falls back to zipping a batch when the share sheet is unsupported', async () => {
    const h = await withFrames(3, () => Promise.resolve('unsupported'));
    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads).toHaveLength(1);
    expect(h.downloads[0]!.filename).toBe('My-Clip_frames.zip');
    expect(h.el('toast').textContent).toMatch(/^Saved 3 frames · /);
  });

  it('does nothing further when the user backs out of the share sheet', async () => {
    const h = await withFrames(2, () => Promise.resolve('cancelled'));
    const before = h.el('toast').textContent;

    h.click('download-zip');
    await h.app.whenIdle();

    expect(h.downloads).toHaveLength(0);
    expect(h.el('progress-overlay').hidden).toBe(true);
    // Backing out of the OS sheet is not an error — nothing should announce it.
    expect(h.el('toast').textContent).toBe(before);
  });

  it('never opens the packaging overlay while the share sheet is up', async () => {
    let resolveShare!: (outcome: ShareOutcome) => void;
    const pending = new Promise<ShareOutcome>((resolve) => {
      resolveShare = resolve;
    });
    const h = await withFrames(3, () => pending);

    h.click('download-zip');
    await tick();
    expect(h.el('progress-overlay').hidden).toBe(true);

    resolveShare('shared');
    await h.app.whenIdle();
    expect(h.el('progress-overlay').hidden).toBe(true);
  });
});

describe('an export too big for one share sheet', () => {
  /** Five 8-byte frames, two to a share sheet: three parts. */
  async function withParts(
    shareFiles: (files: readonly ShareCandidate[]) => Promise<ShareOutcome>,
    options: Parameters<typeof setup>[0] = {},
  ): Promise<Harness> {
    const h = setup({ duration: 10, shareFiles, maxShareBytes: 16, ...options });
    await h.loadVideo();
    for (let i = 0; i < 5; i += 1) {
      stepSecond(h);
      h.click('grab-btn');
      await h.app.whenIdle();
    }
    h.click('download-zip');
    await h.app.whenIdle();
    return h;
  }

  async function tap(h: Harness, id: string): Promise<void> {
    h.click(id);
    await h.app.whenIdle();
  }

  it('offers the export in parts instead of handing it all over at once', async () => {
    const h = await withParts(() => Promise.resolve('shared'));
    expect(h.shareCalls).toHaveLength(0);
    expect(h.el('save-sheet').hidden).toBe(false);
    expect(h.el('save-title').textContent).toBe('Save 5\u00a0frames');
    expect(h.el('save-wait').hidden).toBe(true);
    expect(h.el('save-detail').textContent).toBe(
      '40 B is too much to share at once. For Photos, save it in 3 parts, one tap each. For Files, one ZIP is quicker.',
    );
    expect(h.el('save-part').textContent).toBe('Save part 1 of 3 · 2\u00a0frames');
    expect(h.el('save-zip').textContent).toBe('Save as one ZIP file');
    expect(document.activeElement).toBe(h.el('save-part'));
    // The last message would otherwise cover the sheet's buttons.
    expect(h.el('toast').hidden).toBe(true);
  });

  it('shares a part for each tap, marking frames saved as it goes', async () => {
    const h = await withParts(() => Promise.resolve('shared'));
    await tap(h, 'save-part');
    expect(h.app.store.savedCount).toBe(2);
    expect(h.el('save-detail').textContent).toBe('1 of 3 parts saved · 3\u00a0frames to go');
    expect(h.el('save-part').textContent).toBe('Save part 2 of 3 · 2\u00a0frames');
    expect(h.el('save-bar').style.width).toBe('33%');

    await tap(h, 'save-part');
    expect(h.el('save-detail').textContent).toBe('2 of 3 parts saved · 1\u00a0frame to go');
    expect(h.el('save-part').textContent).toBe('Save part 3 of 3 · 1\u00a0frame');
    // One frame left is an image, not something to zip.
    expect(h.el('save-zip').textContent).toBe('Download it instead');

    await tap(h, 'save-part');
    expect(h.el('save-sheet').hidden).toBe(true);
    expect(h.el('toast').textContent).toBe('Shared 5 frames');
    expect(h.app.store.unsavedCount).toBe(0);
    expect(h.downloads).toHaveLength(0);
    // Numbered across the whole export, not from 1 in each part.
    expect(h.shareCalls.map((files) => files.map((file) => file.filename.split('_')[1]))).toEqual([
      ['001', '002'],
      ['003', '004'],
      ['005'],
    ]);
  });

  it('keeps the same part on offer when the user backs out of the share sheet', async () => {
    const outcomes: ShareOutcome[] = ['cancelled', 'shared'];
    const h = await withParts(() => Promise.resolve(outcomes.shift()!));
    await tap(h, 'save-part');
    expect(h.app.store.savedCount).toBe(0);
    expect(h.el('save-part').textContent).toBe('Save part 1 of 3 · 2\u00a0frames');
    expect(h.el<HTMLButtonElement>('save-part').disabled).toBe(false);
    await tap(h, 'save-part');
    expect(h.app.store.savedCount).toBe(2);
  });

  it('zips what is left when the share sheet stops taking files', async () => {
    const outcomes: ShareOutcome[] = ['shared', 'unsupported'];
    const h = await withParts(() => Promise.resolve(outcomes.shift()!));
    await tap(h, 'save-part');
    await tap(h, 'save-part');
    expect(h.el('save-sheet').hidden).toBe(true);
    expect(h.downloads).toHaveLength(1);
    expect((await readZipNames(h.downloads[0]!.blob)).map((name) => name.split('_')[1])).toEqual([
      '003',
      '004',
      '005',
    ]);
    expect(h.app.store.unsavedCount).toBe(0);
  });

  it('saves one ZIP instead when asked to', async () => {
    const h = await withParts(() => Promise.resolve('shared'));
    await tap(h, 'save-zip');
    expect(h.shareCalls).toHaveLength(0);
    expect(h.el('save-sheet').hidden).toBe(true);
    expect(await readZipNames(h.downloads[0]!.blob)).toHaveLength(5);
  });

  it('closes on Close and on Escape, keeping what was saved', async () => {
    const h = await withParts(() => Promise.resolve('shared'));
    await tap(h, 'save-part');
    h.click('save-close');
    expect(h.el('save-sheet').hidden).toBe(true);
    expect(h.app.store.savedCount).toBe(2);

    await tap(h, 'download-zip');
    expect(h.el('save-sheet').hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(h.el('save-sheet').hidden).toBe(true);
    // Nothing is left for a stray tap on a button of the closed sheet.
    await tap(h, 'save-part');
    await tap(h, 'save-zip');
    expect(h.shareCalls).toHaveLength(1);
    expect(h.downloads).toHaveLength(0);
  });

  describe('while the phone is still saving the last share', () => {
    /** A share that finishes when the test says so. */
    function pendingShare(): { shareFiles: () => Promise<ShareOutcome>; finish: (outcome: ShareOutcome) => Promise<void> } {
      let resolve!: (outcome: ShareOutcome) => void;
      return {
        shareFiles: () =>
          new Promise<ShareOutcome>((settle) => {
            resolve = settle;
          }),
        finish: async (outcome) => {
          resolve(outcome);
          await tick();
        },
      };
    }

    it('says it is waiting, and counts up, instead of looking frozen', async () => {
      const share = pendingShare();
      const timers = new ManualTimers();
      let clock = 0;
      const h = await withParts(share.shareFiles, { timers, now: () => clock });
      h.click('save-part');
      expect(h.el<HTMLButtonElement>('save-part').disabled).toBe(true);
      expect(h.el('save-track').classList.contains('is-waiting')).toBe(true);
      expect(h.el('save-detail').textContent).toBe(
        'Saving part 1 of 3. Files can take a few minutes; one ZIP is quicker there.',
      );
      expect(h.el('save-wait').textContent).toBe('Waiting 0:00');
      clock = 75_000;
      timers.advance(1000);
      expect(h.el('save-wait').textContent).toBe('Waiting 1:15');

      // A second tap asks for nothing: the browser would refuse it.
      h.click('save-part');
      expect(h.shareCalls).toHaveLength(1);

      await share.finish('shared');
      expect(h.el('save-wait').hidden).toBe(true);
      expect(h.el('save-track').classList.contains('is-waiting')).toBe(false);
      expect(h.el<HTMLButtonElement>('save-part').disabled).toBe(false);
      expect(h.el('save-detail').textContent).toBe('1 of 3 parts saved · 3\u00a0frames to go');
    });

    it('leaves the rest of the app working', async () => {
      const share = pendingShare();
      const h = await withParts(share.shareFiles);
      h.click('save-part');
      h.click('save-close');
      stepSecond(h);
      h.click('grab-btn');
      await tick();
      await tick();
      expect(h.app.store.count).toBe(6);

      // The part still counts as saved once the phone is done with it.
      expect(h.app.store.savedCount).toBe(0);
      await share.finish('shared');
      expect(h.app.store.savedCount).toBe(2);
      expect(h.el('save-sheet').hidden).toBe(true);
    });

    it('can still save everything left as a ZIP, even if the share never finishes', async () => {
      const share = pendingShare();
      const h = await withParts(share.shareFiles);
      h.click('save-part');
      h.click('save-zip');
      await vi.waitFor(() => expect(h.downloads).toHaveLength(1));
      expect(await readZipNames(h.downloads[0]!.blob)).toHaveLength(5);
      await share.finish('unsupported');
      expect(h.downloads).toHaveLength(1);
    });

    it('offers the next export once the last is done, or as a download now', async () => {
      const share = pendingShare();
      const h = await withParts(share.shareFiles);
      h.click('save-close');
      const tiles = h.el('gallery').querySelectorAll<HTMLElement>('.tile');
      tiles[0]!.click();
      h.click('download-zip');
      await tick();
      expect(h.shareCalls).toHaveLength(1);
      expect(h.el('save-sheet').hidden).toBe(true);

      h.click('download-zip');
      await tick();
      expect(h.el('save-sheet').hidden).toBe(false);
      expect(h.el('save-detail').textContent).toBe(
        'Your phone is still saving the last frames. These can go next, or download them now.',
      );
      expect(h.el('save-part').textContent).toBe('Save 1\u00a0frame');
      expect(document.activeElement).toBe(h.el('save-close'));

      await share.finish('shared');
      expect(h.el('save-detail').textContent).toBe('Ready to save.');
      h.click('save-part');
      expect(h.shareCalls).toHaveLength(2);
      await share.finish('shared');
      expect(h.el('save-sheet').hidden).toBe(true);
      expect(h.el('toast').textContent).toBe('Shared 1 frame');
    });

    it('closes only itself on Escape when it is over the viewer', async () => {
      const share = pendingShare();
      const h = await withParts(share.shareFiles);
      h.click('save-close');
      h.el('gallery').querySelector<HTMLElement>('.tile__view')!.click();
      h.click('viewer-save');
      await tick();
      h.click('viewer-save');
      await tick();
      expect(h.el('save-sheet').hidden).toBe(false);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(h.el('save-sheet').hidden).toBe(true);
      expect(h.el('viewer').hidden).toBe(false);
      expect(document.activeElement).toBe(h.el('viewer-save'));
    });

    it('goes on to a download when sharing fails outright', async () => {
      const h = await withParts(() => Promise.reject(new Error('boom')));
      await tap(h, 'save-part');
      expect(h.el('save-sheet').hidden).toBe(true);
      expect(await readZipNames(h.downloads[0]!.blob)).toHaveLength(5);
    });
  });

  it('goes straight to a ZIP where the browser cannot share files', async () => {
    const h = await withParts(() => Promise.resolve('shared'), { canShareFiles: () => false });
    expect(h.el('save-sheet').hidden).toBe(true);
    expect(h.shareCalls).toHaveLength(0);
    expect(await readZipNames(h.downloads[0]!.blob)).toHaveLength(5);
  });

  it('says so up front when the frames are too big for one ZIP', async () => {
    const h = await withParts(() => Promise.resolve('shared'));
    h.click('save-close');
    const arrayBuffer = vi.fn();
    for (const frame of h.app.store.all) {
      Object.defineProperties(frame.blob, {
        size: { configurable: true, value: 1_000_000_000 },
        arrayBuffer: { configurable: true, value: arrayBuffer },
      });
    }
    await tap(h, 'download-zip');
    expect(h.el('save-zip').hidden).toBe(true);
    // Asked for all the same, it is refused before a single frame is read.
    h.click('save-zip');
    await h.app.whenIdle();
    expect(h.el('toast').textContent).toBe('Too big for one ZIP file (4 GB at most). Select fewer frames.');
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(h.downloads).toHaveLength(0);
  });
});

describe('teardown', () => {
  it('aborts work, releases URLs and detaches listeners', async () => {
    const h = setup({ duration: 10 });
    await h.loadVideo();
    h.click('grab-btn');
    await h.app.whenIdle();

    h.app.destroy();

    expect(h.app.store.count).toBe(0);
    // The source URL plus every frame URL comes back.
    expect(h.revoked.length).toBeGreaterThanOrEqual(2);

    // Listeners are gone: a click no longer moves the playhead.
    const before = h.el<HTMLVideoElement>('video').currentTime;
    stepSecond(h);
    expect(h.el<HTMLVideoElement>('video').currentTime).toBe(before);
  });
});
