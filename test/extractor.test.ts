import { describe, expect, it, vi } from 'vitest';

import {
  type FrameRenderer,
  CancelledError,
  ExtractionError,
  createCanvasRenderer,
  ensureMetadata,
  extractFrames,
  seekTo,
  supportsWideColour,
  waitForEvent,
  PRESENT_TIMEOUT_MS,
  waitForPresentedFrame,
} from '../src/app/extractor.js';
import type { RGBAImage } from '../src/lib/sharpness.js';
import { formatById } from '../src/lib/format.js';
import { SHARPNESS_MAX_EDGE } from '../src/lib/sharpness.js';
import { FakeCanvas, FakeVideo, flush, inertTimers, instantTimers } from './helpers/fakes.js';

const noYield = (): Promise<void> => Promise.resolve();

/** The renderer's first canvas is the output; any later one is for scoring sharpness. */
function canvasPair(output = new FakeCanvas(), analysis = new FakeCanvas()) {
  const factory = vi.fn((): FakeCanvas => (factory.mock.calls.length === 1 ? output : analysis));
  return { output, analysis, factory };
}

function makeRenderer(canvas = new FakeCanvas(), maxEdge = 0) {
  return createCanvasRenderer({
    format: formatById('jpeg'),
    quality: 0.8,
    maxEdge,
    createCanvas: canvasPair(canvas).factory,
  });
}

/** Vertical stripes one pixel wide: as sharp as an image gets along x. */
function stripes(width: number, height: number): RGBAImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = Math.floor(x / 2) % 2 === 0 ? 20 : 235;
      const o = (y * width + x) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

describe('waitForEvent', () => {
  it('resolves on the awaited event and detaches its listeners', async () => {
    const video = new FakeVideo();
    const removeSpy = vi.spyOn(video, 'removeEventListener');

    const pending = waitForEvent(video, ['seeked'], {
      timeoutMs: 1000,
      timers: inertTimers,
      label: 'seek',
    });
    video.dispatchEvent(new Event('seeked'));
    await expect(pending).resolves.toBeUndefined();

    // The seek listener and the error listener both come off.
    expect(removeSpy).toHaveBeenCalledWith('seeked', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('rejects on a video error', async () => {
    const video = new FakeVideo();
    const pending = waitForEvent(video, ['seeked'], {
      timeoutMs: 1000,
      timers: inertTimers,
      label: 'seek',
    });
    video.dispatchEvent(new Event('error'));
    await expect(pending).rejects.toThrow(/Video error while waiting for seek/);
  });

  it('rejects when the deadline passes', async () => {
    const video = new FakeVideo();
    await expect(
      waitForEvent(video, ['seeked'], { timeoutMs: 1, timers: instantTimers, label: 'seek' }),
    ).rejects.toThrow(/Timed out waiting for seek/);
  });

  it('rejects when aborted', async () => {
    const video = new FakeVideo();
    const controller = new AbortController();
    const pending = waitForEvent(video, ['seeked'], {
      timeoutMs: 1000,
      timers: inertTimers,
      signal: controller.signal,
      label: 'seek',
    });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
  });

  it('settles only once when several signals race', async () => {
    const video = new FakeVideo();
    const pending = waitForEvent(video, ['seeked'], {
      timeoutMs: 1000,
      timers: inertTimers,
      label: 'seek',
    });
    video.dispatchEvent(new Event('seeked'));
    video.dispatchEvent(new Event('error'));
    await expect(pending).resolves.toBeUndefined();
  });
});

describe('ensureMetadata', () => {
  it('returns immediately when metadata is already loaded', async () => {
    const video = new FakeVideo({ readyState: 4 });
    await expect(ensureMetadata(video, { timers: inertTimers })).resolves.toBeUndefined();
  });

  it('waits for loadedmetadata when it is not', async () => {
    const video = new FakeVideo({ readyState: 0 });
    const pending = ensureMetadata(video, { timers: inertTimers });
    video.emitMetadata();
    await expect(pending).resolves.toBeUndefined();
  });

  it('times out on a file that never reports metadata', async () => {
    const video = new FakeVideo({ readyState: 0 });
    await expect(ensureMetadata(video, { timers: instantTimers, timeoutMs: 1 })).rejects.toThrow(
      /video metadata/,
    );
  });
});

describe('waitForPresentedFrame', () => {
  it('is a no-op when requestVideoFrameCallback is unavailable', async () => {
    const video = new FakeVideo();
    await expect(waitForPresentedFrame(video, { timers: inertTimers })).resolves.toBeUndefined();
  });

  it('waits for the callback when it exists', async () => {
    const video = new FakeVideo({ withFrameCallback: true });
    await expect(waitForPresentedFrame(video, { timers: inertTimers })).resolves.toBeUndefined();
  });

  it('gives up quickly when the callback never fires', async () => {
    const video = new FakeVideo();
    video.requestVideoFrameCallback = () => 1; // registers, never calls back
    await expect(waitForPresentedFrame(video, { timers: instantTimers })).resolves.toBeUndefined();
  });

  it('recovers when the callback throws', async () => {
    const video = new FakeVideo();
    video.requestVideoFrameCallback = () => {
      throw new Error('nope');
    };
    await expect(waitForPresentedFrame(video, { timers: inertTimers })).resolves.toBeUndefined();
  });
});

describe('seekTo', () => {
  it('moves the playhead and waits for the seek to land', async () => {
    const video = new FakeVideo();
    await seekTo(video, 4.5, { timers: inertTimers });
    expect(video.currentTime).toBe(4.5);
    expect(video.seeks).toEqual([4.5]);
  });

  it('skips the seek when already at the requested time', async () => {
    const video = new FakeVideo();
    await seekTo(video, 0, { timers: inertTimers });
    expect(video.seeks).toHaveLength(0);
  });

  it('still seeks when parked at the right time but without data', async () => {
    const video = new FakeVideo({ readyState: 1 });
    await seekTo(video, 0, { timers: inertTimers });
    expect(video.seeks).toEqual([0]);
  });

  it('rejects when the decoder never lands', async () => {
    const video = new FakeVideo({ stall: true });
    await expect(seekTo(video, 3, { timers: instantTimers, timeoutMs: 1 })).rejects.toThrow(
      /Timed out/,
    );
  });

  it('rejects immediately when already aborted', async () => {
    const video = new FakeVideo();
    const controller = new AbortController();
    controller.abort();
    await expect(
      seekTo(video, 3, { timers: inertTimers, signal: controller.signal }),
    ).rejects.toBeInstanceOf(CancelledError);
  });
});

describe('seekTo and the presented frame', () => {
  type FrameCallback = (now: number, metadata?: { readonly mediaTime?: number }) => void;

  /** A video whose frame callbacks the test fires by hand. */
  function manualVideo(): { video: FakeVideo; callbacks: FrameCallback[]; cancelled: number[] } {
    const video = new FakeVideo();
    const callbacks: FrameCallback[] = [];
    const cancelled: number[] = [];
    video.requestVideoFrameCallback = (callback) => {
      callbacks.push(callback);
      return callbacks.length;
    };
    (video as FakeVideo & { cancelVideoFrameCallback(handle: number): void }).cancelVideoFrameCallback = (
      handle,
    ) => {
      cancelled.push(handle);
    };
    return { video, callbacks, cancelled };
  }

  /** Only the presented-frame deadline ever fires; the seek's own deadline never does. */
  const deadlineOnly = {
    setTimeout: (handler: () => void, ms: number): unknown =>
      ms === PRESENT_TIMEOUT_MS ? setTimeout(handler, 0) : 0,
    clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  it('starts listening before the seek, so a frame presented ahead of `seeked` counts', async () => {
    const { video, callbacks } = manualVideo();
    let listeningAtSeek = 0;
    const original = Object.getOwnPropertyDescriptor(FakeVideo.prototype, 'currentTime')!;
    Object.defineProperty(video, 'currentTime', {
      get: () => original.get!.call(video),
      set: (value: number) => {
        listeningAtSeek = callbacks.length;
        original.set!.call(video, value);
        // The browser paints the frame, then dispatches `seeked`.
        callbacks[0]!(0, { mediaTime: value });
      },
    });

    // Inert timers: had the wait started after `seeked`, nothing would end it.
    await seekTo(video, 2, { timers: inertTimers });
    expect(listeningAtSeek).toBe(1);
  });

  it('waits past `seeked` for a frame that is presented afterwards', async () => {
    const { video, callbacks } = manualVideo();
    let done = false;
    const seeking = seekTo(video, 2, { timers: inertTimers }).then(() => {
      done = true;
    });
    await flush();
    await flush();
    expect(done).toBe(false);
    callbacks[0]!(0, { mediaTime: 2 });
    await seeking;
    expect(done).toBe(true);
  });

  it('does not take a frame from an earlier seek for this one', async () => {
    const { video, callbacks } = manualVideo();
    let done = false;
    const seeking = seekTo(video, 8, { timers: inertTimers }).then(() => {
      done = true;
    });
    await flush();
    callbacks[0]!(0, { mediaTime: 1 });
    await flush();
    expect(done).toBe(false);
    // It listened again for the right one.
    expect(callbacks).toHaveLength(2);
    callbacks[1]!(0, { mediaTime: 7.99 });
    await seeking;
  });

  it('gives up on a silent callback after the deadline and stops listening', async () => {
    const { video, cancelled } = manualVideo();
    await seekTo(video, 2, { timers: deadlineOnly });
    expect(cancelled).toEqual([1]);
  });

  it('stops listening when the seek itself fails, and ignores a late frame', async () => {
    const { video, callbacks, cancelled } = manualVideo();
    video.failSeek = true;
    await expect(seekTo(video, 2, { timers: inertTimers })).rejects.toThrow(/Video error/);
    expect(cancelled).toEqual([1]);
    expect(() => callbacks[0]!(0, { mediaTime: 2 })).not.toThrow();
  });

  it('copes with a browser that throws on cancel', async () => {
    const { video } = manualVideo();
    (video as FakeVideo & { cancelVideoFrameCallback(handle: number): void }).cancelVideoFrameCallback = () => {
      throw new Error('nope');
    };
    await expect(seekTo(video, 2, { timers: deadlineOnly })).resolves.toBeUndefined();
  });
});

describe('thumbnails', () => {
  /** Output, sharpness and thumbnail canvases, in the order the renderer asks for them. */
  function trio(thumbOptions: ConstructorParameters<typeof FakeCanvas>[0] = {}) {
    const canvases = [new FakeCanvas(), new FakeCanvas(), new FakeCanvas(thumbOptions)];
    let next = 0;
    return { canvases, factory: (): FakeCanvas => canvases[next++]! };
  }
  const render = (factory: () => FakeCanvas, video = new FakeVideo(), maxEdge = 0) =>
    createCanvasRenderer({
      format: formatById('png'),
      quality: 1,
      maxEdge,
      thumbEdge: 512,
      createCanvas: factory,
    }).render(video);

  it('makes a small JPEG from the frame already drawn', async () => {
    const { canvases, factory } = trio();
    const { thumb, blob } = await render(factory);
    expect(blob.type).toBe('image/png');
    expect(thumb!.type).toBe('image/jpeg');
    expect(canvases[2]!.width).toBe(512);
    expect(canvases[2]!.height).toBe(288);
    expect(canvases[2]!.context.draws).toEqual([{ dw: 512, dh: 288 }]);
    expect(canvases[2]!.context.imageSmoothingQuality).toBe('high');
  });

  it('reuses one thumbnail canvas across frames', async () => {
    const { factory } = trio();
    const made = vi.fn(factory);
    const renderer = createCanvasRenderer({
      format: formatById('jpeg'),
      quality: 1,
      maxEdge: 0,
      thumbEdge: 512,
      createCanvas: made,
    });
    await renderer.render(new FakeVideo());
    await renderer.render(new FakeVideo());
    expect(made).toHaveBeenCalledTimes(3);
  });

  it('makes none unless asked', async () => {
    const { thumb } = await makeRenderer().render(new FakeVideo());
    expect(thumb).toBeNull();
  });

  it('makes none for an output that is already about thumbnail size', async () => {
    const { factory } = trio();
    const { thumb } = await render(factory, new FakeVideo(), 720);
    expect(thumb).toBeNull();
  });

  it('keeps the frame when the thumbnail cannot be drawn or encoded', async () => {
    for (const broken of [{ noContext: true }, { nullBlob: true }]) {
      const { factory } = trio(broken);
      const result = await render(factory);
      expect(result.blob.size).toBeGreaterThan(0);
      expect(result.thumb).toBeNull();
    }
    const { canvases, factory } = trio();
    canvases[2]!.toBlob = () => {
      throw new Error('encoder gone');
    };
    const result = await render(factory);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(result.thumb).toBeNull();
  });
});

describe('createCanvasRenderer', () => {
  it('draws the frame at full size and encodes it', async () => {
    const canvas = new FakeCanvas();
    const video = new FakeVideo({ videoWidth: 1280, videoHeight: 720 });

    const { blob, size } = await makeRenderer(canvas).render(video);

    expect(size).toEqual({ width: 1280, height: 720 });
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);
    expect(canvas.context.draws).toEqual([{ dw: 1280, dh: 720 }]);
    expect(canvas.context.clears).toEqual([{ w: 1280, h: 720 }]);
    expect(canvas.lastType).toBe('image/jpeg');
    expect(canvas.lastQuality).toBe(0.8);
    expect(blob.size).toBeGreaterThan(0);
  });

  it('gives its canvases\' memory back when released, and still works after', async () => {
    const canvases: FakeCanvas[] = [];
    const renderer = createCanvasRenderer({
      format: formatById('jpeg'),
      quality: 0.8,
      maxEdge: 0,
      thumbEdge: 512,
      createCanvas: () => {
        const canvas = new FakeCanvas();
        canvases.push(canvas);
        return canvas;
      },
    });
    const video = new FakeVideo({ videoWidth: 3840, videoHeight: 2160 });
    await renderer.render(video);
    // The output, the sharpness analysis and the thumbnail.
    expect(canvases.map((canvas) => canvas.width > 0)).toEqual([true, true, true]);

    renderer.release!();
    expect(canvases.map((canvas) => [canvas.width, canvas.height])).toEqual([[0, 0], [0, 0], [0, 0]]);

    expect((await renderer.render(video)).size).toEqual({ width: 3840, height: 2160 });
  });

  it('scales down to the configured longest edge', async () => {
    const canvas = new FakeCanvas();
    const video = new FakeVideo({ videoWidth: 3840, videoHeight: 2160 });
    const { size } = await makeRenderer(canvas, 1280).render(video);
    expect(size).toEqual({ width: 1280, height: 720 });
  });

  it('resamples at high quality', async () => {
    const canvas = new FakeCanvas();
    await makeRenderer(canvas, 1280).render(new FakeVideo({ videoWidth: 3840, videoHeight: 2160 }));
    expect(canvas.context.imageSmoothingQuality).toBe('high');
  });

  it('omits quality for lossless formats', async () => {
    const canvas = new FakeCanvas();
    const renderer = createCanvasRenderer({
      format: formatById('png'),
      quality: 0.5,
      maxEdge: 0,
      createCanvas: () => canvas,
    });
    await renderer.render(new FakeVideo());
    expect(canvas.lastQuality).toBeUndefined();
    expect(canvas.lastType).toBe('image/png');
  });

  it('reuses its canvases across frames instead of allocating per frame', async () => {
    const { factory } = canvasPair();
    const renderer = createCanvasRenderer({
      format: formatById('jpeg'),
      quality: 0.9,
      maxEdge: 0,
      createCanvas: factory,
    });
    const video = new FakeVideo();
    await renderer.render(video);
    await renderer.render(video);
    await renderer.render(video);
    // One output canvas, one analysis canvas — no more however many frames.
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('scores sharpness at a fixed size, independent of the output size', async () => {
    const { analysis, factory } = canvasPair(new FakeCanvas(), new FakeCanvas({ imageData: (_x, _y, w, h) => stripes(w, h) }));
    const renderer = createCanvasRenderer({
      format: formatById('jpeg'),
      quality: 0.8,
      maxEdge: 720,
      createCanvas: factory,
    });

    const { size, sharpness } = await renderer.render(new FakeVideo({ videoWidth: 3840, videoHeight: 2160 }));

    expect(size).toEqual({ width: 720, height: 405 });
    expect(analysis.width).toBe(SHARPNESS_MAX_EDGE);
    expect(analysis.height).toBe(576);
    expect(analysis.context.draws).toEqual([{ dw: 1024, dh: 576 }]);
    expect(sharpness).toBeGreaterThan(50);
  });

  it('reports no score for a frame with no detail', async () => {
    // FakeCanvas hands back a uniform grey frame by default.
    const { sharpness } = await makeRenderer().render(new FakeVideo());
    expect(sharpness).toBeNull();
  });

  it('keeps the frame when pixels cannot be read back for scoring', async () => {
    const unreadable = new FakeCanvas({
      imageData: () => {
        throw new Error('SecurityError: tainted canvas');
      },
    });
    const { factory } = canvasPair(new FakeCanvas(), unreadable);
    const renderer = createCanvasRenderer({ format: formatById('jpeg'), quality: 0.8, maxEdge: 0, createCanvas: factory });
    const result = await renderer.render(new FakeVideo());
    expect(result.blob.size).toBeGreaterThan(0);
    expect(result.sharpness).toBeNull();
  });

  it('keeps the frame when the analysis canvas has no 2D context', async () => {
    const { factory } = canvasPair(new FakeCanvas(), new FakeCanvas({ noContext: true }));
    const renderer = createCanvasRenderer({ format: formatById('jpeg'), quality: 0.8, maxEdge: 0, createCanvas: factory });
    const result = await renderer.render(new FakeVideo());
    expect(result.blob.size).toBeGreaterThan(0);
    expect(result.sharpness).toBeNull();
  });

  it('fails clearly when dimensions are not known yet', async () => {
    const video = new FakeVideo({ videoWidth: 0, videoHeight: 0 });
    await expect(makeRenderer().render(video)).rejects.toThrow(/no readable dimensions/);
  });

  it('fails clearly when the 2D context is refused', async () => {
    const canvas = new FakeCanvas({ noContext: true });
    await expect(makeRenderer(canvas).render(new FakeVideo())).rejects.toThrow(
      /context unavailable/,
    );
  });

  it('fails clearly when encoding produces nothing', async () => {
    const canvas = new FakeCanvas({ nullBlob: true });
    await expect(makeRenderer(canvas).render(new FakeVideo())).rejects.toThrow(/Could not encode/);
  });

});

describe('wide colour', () => {
  it('is supported only where the canvas comes back in Display P3', () => {
    expect(supportsWideColour(() => new FakeCanvas({ wideColour: true }))).toBe(true);
    // A browser that ignores the option hands back sRGB.
    const ignores = new FakeCanvas();
    ignores.context.getContextAttributes = () => ({ colorSpace: 'srgb' });
    expect(supportsWideColour(() => ignores)).toBe(false);
    expect(supportsWideColour(() => new FakeCanvas({ noContext: true }))).toBe(false);
    expect(
      supportsWideColour(() => {
        throw new Error('no canvas');
      }),
    ).toBe(false);
  });

  it('falls back to asking the pixels when the context cannot describe itself', () => {
    const canvas = new FakeCanvas({ imageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h, colorSpace: 'display-p3' }) as never });
    expect(supportsWideColour(() => canvas)).toBe(true);
    expect(supportsWideColour(() => new FakeCanvas())).toBe(false);
  });

  it('draws the saved frame and its thumbnail in Display P3 when asked, and nothing special otherwise', async () => {
    const output = new FakeCanvas();
    const others = new FakeCanvas();
    let made = 0;
    const factory = () => (made++ === 0 ? output : others);
    await createCanvasRenderer({ format: formatById('jpeg'), quality: 0.9, maxEdge: 0, thumbEdge: 256, colourSpace: 'display-p3', createCanvas: factory }).render(new FakeVideo());
    expect(output.colourSpaces).toEqual(['display-p3']);
    // The scoring canvas stays standard; the thumbnail matches the frame.
    expect(others.colourSpaces).toEqual([undefined, 'display-p3']);
    // Only the scoring canvas is read back.
    expect(output.readOften).toEqual([false]);
    expect(others.readOften).toEqual([true, false]);

    const plain = new FakeCanvas();
    await createCanvasRenderer({ format: formatById('jpeg'), quality: 0.9, maxEdge: 0, createCanvas: () => plain }).render(new FakeVideo());
    expect(plain.colourSpaces.every((space) => space === undefined)).toBe(true);
  });
});

describe('extractFrames', () => {
  it('captures every requested timestamp in order', async () => {
    const video = new FakeVideo();
    const progress: number[] = [];

    const result = await extractFrames({
      video,
      times: [1, 2, 3],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: noYield,
      onProgress: (p) => progress.push(p.completed),
    });

    expect(result.frames.map((frame) => frame.time)).toEqual([1, 2, 3]);
    expect(result.failures).toHaveLength(0);
    expect(result.cancelled).toBe(false);
    expect(progress).toEqual([1, 2, 3]);
    expect(video.seeks).toEqual([1, 2, 3]);
  });

  it('streams frames out as they land', async () => {
    const seen: number[] = [];
    await extractFrames({
      video: new FakeVideo(),
      times: [1, 2],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: noYield,
      onFrame: (frame) => seen.push(frame.time),
    });
    expect(seen).toEqual([1, 2]);
  });

  it('waits at the gate before each frame', async () => {
    const order: string[] = [];
    const video = new FakeVideo();
    await extractFrames({
      video,
      times: [1, 2],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: noYield,
      gate: async () => {
        order.push('gate');
      },
      onFrame: (frame) => order.push(`frame ${frame.time}`),
    });
    expect(order).toEqual(['gate', 'frame 1', 'gate', 'frame 2']);
  });

  describe('with a renderer that can capture', () => {
    /** A renderer whose finishing work the test releases by hand. */
    function heldRenderer() {
      const pending: Array<() => void> = [];
      const captured: number[] = [];
      const renderer: FrameRenderer = {
        render: () => Promise.reject(new Error('render is not used when capture exists')),
        capture: (video) => {
          captured.push(video.currentTime);
          return () =>
            new Promise((resolve) => {
              pending.push(() => resolve({ blob: new Blob(['x']), size: { width: 1, height: 1 }, sharpness: null, thumb: null }));
            });
        },
      };
      return { renderer, pending, captured };
    }

    it('seeks to the next frame while the one before is still being finished', async () => {
      const video = new FakeVideo();
      const { renderer, pending, captured } = heldRenderer();
      const run = extractFrames({ video, times: [1, 2, 3], renderer, timers: inertTimers, yieldToUi: noYield });
      await flush();
      await flush();
      // Frame 1 is captured and still finishing, and the seek to 2 has started.
      expect(captured).toEqual([1]);
      expect(video.seeks).toEqual([1, 2]);
      pending.shift()!();
      await flush();
      await flush();
      expect(captured).toEqual([1, 2]);
      expect(video.seeks).toEqual([1, 2, 3]);
      pending.shift()!();
      await flush();
      await flush();
      pending.shift()!();
      const result = await run;
      expect(result.frames.map((frame) => frame.time)).toEqual([1, 2, 3]);
      // No seek beyond the last frame.
      expect(video.seeks).toEqual([1, 2, 3]);
    });

    it('makes a fresh seek when the one started early failed', async () => {
      const video = new FakeVideo();
      let failNext = false;
      const realSet = Object.getOwnPropertyDescriptor(FakeVideo.prototype, 'currentTime')!.set!;
      Object.defineProperty(video, 'currentTime', {
        get: () => video.seeks.at(-1) ?? 0,
        set: (value: number) => {
          if (failNext && value === 2) {
            failNext = false;
            video.seeks.push(value);
            setTimeout(() => video.dispatchEvent(new Event('error')), 0);
            return;
          }
          realSet.call(video, value);
        },
      });
      failNext = true;
      const result = await extractFrames({ video, times: [1, 2], renderer: makeRenderer(), timers: inertTimers, yieldToUi: noYield });
      expect(result.failures).toHaveLength(0);
      // The early seek's error never became a failure: a fresh seek to 2 was made.
      expect(result.frames.map((frame) => frame.time)).toEqual([1, 2]);
    });

    it('stops cleanly when cancelled with a seek running ahead', async () => {
      const video = new FakeVideo();
      const { renderer, pending } = heldRenderer();
      const controller = new AbortController();
      const run = extractFrames({ video, times: [1, 2, 3], renderer, signal: controller.signal, timers: inertTimers, yieldToUi: noYield });
      await flush();
      await flush();
      video.stall = true; // the seek to 2 never lands on its own
      controller.abort();
      pending.shift()!();
      const result = await run;
      expect(result.cancelled).toBe(true);
      expect(result.frames.map((frame) => frame.time)).toEqual([1]);
    });

    it('awaits the gate only when it holds, and starts no seek early while it does', async () => {
      const video = new FakeVideo();
      const order: string[] = [];
      let holding = false;
      const inner = makeRenderer();
      const renderer: FrameRenderer = {
        render: inner.render,
        capture: (v) => {
          // The page goes to the background just as frame 1 is captured.
          if (v.currentTime === 1) holding = true;
          return inner.capture!(v);
        },
      };
      const result = await extractFrames({
        video,
        times: [1, 2, 3],
        renderer,
        timers: inertTimers,
        yieldToUi: noYield,
        isHeld: () => holding,
        gate: async () => {
          order.push(`gate before ${video.seeks.length} seeks`);
          holding = false;
        },
        onFrame: (frame) => order.push(`frame ${frame.time}`),
      });
      expect(result.frames).toHaveLength(3);
      // No seek to 2 was started while held, and the gate ran first; otherwise it was never awaited.
      expect(order).toEqual(['frame 1', 'gate before 1 seeks', 'frame 2', 'frame 3']);
    });
  });

  it('tries a frame again, once, when it failed because the page was suspended', async () => {
    const video = new FakeVideo();
    let call = 0;
    let suspended = false;
    const renderer = {
      render: async () => {
        call += 1;
        if (call === 2) {
          suspended = true;
          throw new Error('seek stalled in the background');
        }
        return { blob: new Blob(['x']), size: { width: 10, height: 10 }, sharpness: null, thumb: null };
      },
    };
    const result = await extractFrames({
      video,
      times: [1, 2, 3],
      renderer,
      timers: inertTimers,
      yieldToUi: noYield,
      isSuspended: () => suspended,
      gate: async () => {
        suspended = false;
      },
    });
    expect(result.frames.map((frame) => frame.time)).toEqual([1, 2, 3]);
    expect(result.failures).toHaveLength(0);
  });

  it('skips a frame that fails a second time while suspended rather than looping on it', async () => {
    const video = new FakeVideo();
    const renderer = {
      render: async () => {
        throw new Error('still stalled');
      },
    };
    const result = await extractFrames({
      video,
      times: [1, 2],
      renderer,
      timers: inertTimers,
      yieldToUi: noYield,
      isSuspended: () => true,
    });
    expect(result.frames).toHaveLength(0);
    expect(result.failures.map((failure) => failure.time)).toEqual([1, 2]);
  });

  it('records a failure and keeps going', async () => {
    const video = new FakeVideo();
    let call = 0;
    const flaky = {
      render: async () => {
        call += 1;
        if (call === 2) throw new Error('decode blew up');
        return { blob: new Blob(['x']), size: { width: 10, height: 10 }, sharpness: call * 10, thumb: null };
      },
    };

    const result = await extractFrames({
      video,
      times: [1, 2, 3],
      renderer: flaky,
      timers: inertTimers,
      yieldToUi: noYield,
    });

    expect(result.frames).toHaveLength(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toBeInstanceOf(ExtractionError);
    expect(result.failures[0]!.time).toBe(2);
    expect(result.failures[0]!.message).toBe('decode blew up');
    expect(result.frames.map((frame) => frame.sharpness)).toEqual([10, 30]);
    expect(result.cancelled).toBe(false);
  });

  it('records non-Error throws too', async () => {
    const result = await extractFrames({
      video: new FakeVideo(),
      times: [1],
      renderer: {
        render: async () => {
          throw 'plain string';
        },
      },
      timers: inertTimers,
      yieldToUi: noYield,
    });
    expect(result.failures[0]!.message).toBe('plain string');
  });

  it('survives a clip where every seek times out', async () => {
    const result = await extractFrames({
      video: new FakeVideo({ stall: true }),
      times: [1, 2],
      renderer: makeRenderer(),
      timers: instantTimers,
      seekTimeoutMs: 1,
      yieldToUi: noYield,
    });
    expect(result.frames).toHaveLength(0);
    expect(result.failures).toHaveLength(2);
    expect(result.cancelled).toBe(false);
  });

  it('stops promptly when cancelled mid-run and keeps what it has', async () => {
    const controller = new AbortController();
    const result = await extractFrames({
      video: new FakeVideo(),
      times: [1, 2, 3, 4, 5],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: noYield,
      onProgress: (p) => {
        if (p.completed === 2) controller.abort();
      },
      signal: controller.signal,
    });

    expect(result.cancelled).toBe(true);
    expect(result.frames).toHaveLength(2);
  });

  it('reports cancellation even when it arrives during a seek', async () => {
    const video = new FakeVideo({ stall: true });
    const controller = new AbortController();
    const pending = extractFrames({
      video,
      times: [1, 2],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: noYield,
      signal: controller.signal,
    });
    await flush();
    controller.abort();

    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.frames).toHaveLength(0);
  });

  it('does nothing for an empty plan', async () => {
    const result = await extractFrames({
      video: new FakeVideo(),
      times: [],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: noYield,
    });
    expect(result.frames).toHaveLength(0);
    expect(result.cancelled).toBe(false);
  });

  it('yields to the event loop between frames', async () => {
    const yields = vi.fn(async () => {});
    await extractFrames({
      video: new FakeVideo(),
      times: [1, 2, 3],
      renderer: makeRenderer(),
      timers: inertTimers,
      yieldToUi: yields,
    });
    expect(yields).toHaveBeenCalledTimes(3);
  });

  it('uses a real macrotask yield when none is supplied', async () => {
    const result = await extractFrames({
      video: new FakeVideo(),
      times: [1],
      renderer: makeRenderer(),
      timers: inertTimers,
    });
    expect(result.frames).toHaveLength(1);
  });
});
