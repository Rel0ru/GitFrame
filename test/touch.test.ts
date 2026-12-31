// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';

import { createApp, type AppHandle } from '../src/app/ui.ts';
import { DOUBLE_TAP_MS } from '../src/lib/taps.ts';
import { FakeCanvas } from './helpers/fakes.ts';
import { mountMarkup, patchVideo, setFiles, tick, type FakeMedia } from './helpers/dom.ts';

// Its own file, so the document holds no listeners from apps other tests left running.

let app: AppHandle | null = null;
let clock = 0;

afterEach(() => {
  app?.destroy();
  app = null;
});

function start(): { app: AppHandle; media: FakeMedia; video: HTMLVideoElement } {
  mountMarkup(document);
  clock = 0;
  const video = document.getElementById('video') as HTMLVideoElement;
  const media = patchVideo(video);
  app = createApp({
    document,
    createObjectURL: () => 'blob:x',
    revokeObjectURL: () => {},
    triggerDownload: () => {},
    createCanvas: () => new FakeCanvas(),
    yieldToUi: () => Promise.resolve(),
    now: () => clock,
  });
  return { app, media, video };
}

async function loadVideo(media: FakeMedia): Promise<void> {
  const input = byId<HTMLInputElement>('file-input');
  setFiles(input, [new File(['data'], 'clip.mp4', { type: 'video/mp4' })]);
  input.dispatchEvent(new Event('change'));
  media.setDuration(10);
  media.emitMetadata();
  await tick();
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

type Point = { x: number; y: number };

function touchEvent(type: string, touches: Point[], changed: Point[] = touches): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const list = (points: Point[]) => points.map((p) => ({ clientX: p.x, clientY: p.y }));
  Object.defineProperty(event, 'touches', { value: list(touches) });
  Object.defineProperty(event, 'changedTouches', { value: list(changed) });
  return event;
}

/**
 * One finger tapping `target` as a phone sends it: pointer events first when
 * asked, then the touches, then the click, which the browser sends only if
 * the touchend wasn't cancelled. Returns whether it was.
 */
function tap(target: Element, point: Point = { x: 100, y: 100 }, pointer = false): boolean {
  if (pointer) target.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  target.dispatchEvent(touchEvent('touchstart', [point]));
  clock += 60;
  if (pointer) target.dispatchEvent(new Event('pointerup', { bubbles: true }));
  const end = touchEvent('touchend', [], [point]);
  target.dispatchEvent(end);
  if (!end.defaultPrevented) target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  clock += 100;
  return end.defaultPrevented;
}

/** Counts the clicks that reach the document while `run` runs. */
function clicksDuring(run: () => void): number {
  let clicks = 0;
  const count = (): void => {
    clicks += 1;
  };
  document.addEventListener('click', count, true);
  try {
    run();
  } finally {
    document.removeEventListener('click', count, true);
  }
  return clicks;
}

describe('double taps', () => {
  it('cancels the second of two quick taps in one place, not the first, nor a slow one', () => {
    start();
    const meta = byId('video-meta');
    expect(tap(meta)).toBe(false);
    expect(tap(meta)).toBe(true);
    clock += DOUBLE_TAP_MS + 1;
    expect(tap(meta)).toBe(false);
  });

  it('still clicks for a tap it cancels, so quick taps on a button all count', () => {
    const { app } = start();
    expect(app.settings.fps).toBe(30);
    tap(byId('fps-plus'));
    expect(tap(byId('fps-plus'))).toBe(true);
    expect(app.settings.fps).toBe(32);
  });

  it('steps twice, not three times, for a quick double tap on a step button', async () => {
    const { media, video } = start();
    await loadVideo(media);
    tap(byId('fwd-frame'), undefined, true);
    expect(tap(byId('fwd-frame'), undefined, true)).toBe(true);
    expect(video.currentTime).toBeCloseTo(2.5 / 30, 9);
  });

  it('leaves text fields alone, where cancelling would stop the keyboard coming up', () => {
    start();
    expect(tap(byId('fps-input'))).toBe(false);
    expect(tap(byId('fps-input'))).toBe(false);
  });

  it('sends no click to a disabled button', () => {
    start();
    const button = byId<HTMLButtonElement>('auto-btn');
    button.disabled = true;
    const clicks = clicksDuring(() => {
      tap(button);
      expect(tap(button)).toBe(true);
    });
    // The one from the first tap, which the browser sent.
    expect(clicks).toBe(1);
  });

  it('leaves a touchend that something else already cancelled', () => {
    start();
    const meta = byId('video-meta');
    meta.addEventListener('touchend', (event) => event.preventDefault());
    const clicks = clicksDuring(() => {
      tap(meta);
      tap(meta);
    });
    expect(clicks).toBe(0);
  });

  it('pays no attention to a touch with two fingers', () => {
    start();
    const meta = byId('video-meta');
    tap(meta);
    meta.dispatchEvent(touchEvent('touchstart', [{ x: 100, y: 100 }, { x: 200, y: 100 }]));
    const end = touchEvent('touchend', [], [{ x: 100, y: 100 }]);
    meta.dispatchEvent(end);
    expect(end.defaultPrevented).toBe(false);
    // And the next quick tap is a first tap again.
    expect(tap(meta)).toBe(false);
  });
});

describe('view lock', () => {
  const html = document.documentElement;
  const cancelled = (target: EventTarget, event: Event): boolean => {
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const drag = (fingers: number): Event =>
    touchEvent('touchmove', Array.from({ length: fingers }, (_, i) => ({ x: 100 + 50 * i, y: 100 })));
  const gesture = (type: string): Event => new Event(type, { bubbles: true, cancelable: true });
  const wheel = (ctrlKey: boolean): Event => new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey });

  it('starts unlocked, and leaves scrolling and zooming alone', () => {
    start();
    expect(byId('view-lock').getAttribute('aria-pressed')).toBe('false');
    expect(html.classList.contains('is-view-locked')).toBe(false);
    expect(cancelled(byId('video-meta'), drag(1))).toBe(false);
    expect(cancelled(document, gesture('gesturestart'))).toBe(false);
    expect(cancelled(document, wheel(true))).toBe(false);
  });

  it('stops scrolling and zooming while on, except dragging a slider, and lets go when tapped again', () => {
    start();
    const lock = byId('view-lock');
    lock.click();
    expect(lock.getAttribute('aria-pressed')).toBe('true');
    expect(html.classList.contains('is-view-locked')).toBe(true);
    expect(byId('toast').textContent).toBe('View locked — no scrolling or zooming');

    expect(cancelled(byId('video-meta'), drag(1))).toBe(true);
    expect(cancelled(byId('video-meta'), drag(2))).toBe(true);
    expect(cancelled(document, gesture('gesturestart'))).toBe(true);
    expect(cancelled(document, gesture('gesturechange'))).toBe(true);
    expect(cancelled(document, wheel(true))).toBe(true);
    // A plain wheel is left to overflow: hidden, which stops it scrolling the page.
    expect(cancelled(document, wheel(false))).toBe(false);
    // The scrubber still drags; a pinch that starts on it doesn't zoom.
    expect(cancelled(byId('scrub'), drag(1))).toBe(false);
    expect(cancelled(byId('scrub'), drag(2))).toBe(true);
    expect(cancelled(byId('quality'), drag(1))).toBe(false);

    lock.click();
    expect(lock.getAttribute('aria-pressed')).toBe('false');
    expect(html.classList.contains('is-view-locked')).toBe(false);
    expect(byId('toast').textContent).toBe('View unlocked');
    expect(cancelled(byId('video-meta'), drag(1))).toBe(false);
    expect(cancelled(document, gesture('gesturestart'))).toBe(false);
    expect(cancelled(document, wheel(true))).toBe(false);
  });

  it('stays on when the frame viewer opens and closes', async () => {
    const { app, media } = start();
    await loadVideo(media);
    byId('grab-btn').click();
    await app.whenIdle();
    byId('view-lock').click();
    document.querySelector<HTMLButtonElement>('.tile__view')!.click();
    expect(byId('viewer').hidden).toBe(false);
    byId('viewer-close').click();
    expect(byId('viewer').hidden).toBe(true);
    expect(html.classList.contains('is-view-locked')).toBe(true);
    expect(cancelled(byId('video-meta'), drag(1))).toBe(true);
  });

  it('lets the page go when the app is torn down', () => {
    const started = start();
    byId('view-lock').click();
    started.app.destroy();
    app = null;
    expect(html.classList.contains('is-view-locked')).toBe(false);
    expect(cancelled(byId('video-meta'), drag(1))).toBe(false);
    expect(cancelled(document, gesture('gesturestart'))).toBe(false);
  });
});
