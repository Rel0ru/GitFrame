/**
 * Seek-and-capture engine.
 *
 * Every browser API here is behind a narrow interface so the whole pipeline can
 * be exercised without a real decoder. Three rules keep the UI responsive:
 *
 *  1. Nothing spins — every wait is an event plus a timeout, never a busy loop.
 *  2. Every seek has a deadline, so one undecodable frame can't wedge the run.
 *  3. Control returns to the event loop between frames, so taps and the cancel
 *     button stay live while a few hundred frames are pulled.
 */

import type { ImageFormat } from '../lib/format.js';
import { qualityFor } from '../lib/format.js';
import { fitToMaxEdge, type Size } from '../lib/scale.js';
import { type RGBAImage, SHARPNESS_MAX_EDGE, sharpnessScore } from '../lib/sharpness.js';

/** The slice of HTMLVideoElement this module needs. */
export interface VideoLike {
  currentTime: number;
  readonly duration: number;
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  requestVideoFrameCallback?(
    callback: (now: number, metadata?: { readonly mediaTime?: number }) => void,
  ): number;
  cancelVideoFrameCallback?(handle: number): void;
}

export interface TimerLike {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const HAVE_METADATA = 1;
export const HAVE_CURRENT_DATA = 2;

/** Seeks land within a few ms; anything closer than this is already there. */
export const SEEK_EPSILON = 0.001;
export const DEFAULT_SEEK_TIMEOUT_MS = 8000;
/** A presented-frame callback that never fires shouldn't cost more than a beat. */
export const PRESENT_TIMEOUT_MS = 250;

export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly time: number,
  ) {
    super(message);
    this.name = 'ExtractionError';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Extraction cancelled');
    this.name = 'CancelledError';
  }
}

const defaultTimers: TimerLike = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

/**
 * Wait for one of `events` on `target`, rejecting on timeout, `error`, or abort.
 * Always tears its listeners down, including on the happy path.
 */
export function waitForEvent(
  target: VideoLike,
  events: readonly string[],
  options: { timeoutMs: number; timers?: TimerLike; signal?: AbortSignal; label: string },
): Promise<void> {
  const timers = options.timers ?? defaultTimers;
  return new Promise<void>((resolve, reject) => {
    let settled = false;

    function cleanup(): void {
      settled = true;
      timers.clearTimeout(timer);
      for (const event of events) target.removeEventListener(event, onDone);
      target.removeEventListener('error', onError);
      options.signal?.removeEventListener('abort', onAbort);
    }

    function onDone(): void {
      if (settled) return;
      cleanup();
      resolve();
    }
    function onError(): void {
      if (settled) return;
      cleanup();
      reject(new Error(`Video error while waiting for ${options.label}`));
    }
    function onAbort(): void {
      if (settled) return;
      cleanup();
      reject(new CancelledError());
    }

    // Armed before any listener is attached, so no handler can observe an
    // unassigned timer handle.
    const timer = timers.setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new Error(`Timed out waiting for ${options.label}`));
    }, options.timeoutMs);

    for (const event of events) target.addEventListener(event, onDone);
    target.addEventListener('error', onError);
    options.signal?.addEventListener('abort', onAbort);
  });
}

export interface SeekOptions {
  readonly timeoutMs?: number;
  readonly timers?: TimerLike;
  readonly signal?: AbortSignal;
}

/** Ensure metadata is loaded so dimensions and duration are readable. */
export async function ensureMetadata(video: VideoLike, options: SeekOptions = {}): Promise<void> {
  if (video.readyState >= HAVE_METADATA) return;
  await waitForEvent(video, ['loadedmetadata'], {
    timeoutMs: options.timeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS,
    timers: options.timers,
    signal: options.signal,
    label: 'video metadata',
  });
}

/**
 * A presented frame further than this from the seek target belongs to an
 * earlier seek, not this one. Generous on purpose: the frame shown for a
 * target starts up to one frame duration before it, and that duration is not
 * reliably known here.
 */
export const PRESENT_MATCH_SECONDS = 0.5;

interface PresentWatch {
  /** Resolves once the frame has been presented, or after a short deadline. */
  wait(): Promise<void>;
  cancel(): void;
}

/**
 * Start listening for the frame at `target` (or, with no target, the next
 * frame) being painted.
 *
 * Listening has to start before the seek is issued: browsers may present the
 * new frame before they dispatch `seeked`, and a callback registered after
 * that point never fires, which costs the whole deadline on every frame.
 */
function watchPresentedFrame(video: VideoLike, target: number | null, timers: TimerLike): PresentWatch {
  if (typeof video.requestVideoFrameCallback !== 'function') {
    return { wait: () => Promise.resolve(), cancel: () => {} };
  }

  let presented = false;
  let cancelled = false;
  let handle: number | undefined;
  let notify: (() => void) | null = null;

  const listen = (): void => {
    try {
      handle = video.requestVideoFrameCallback!((_now, metadata) => {
        if (cancelled) return;
        const mediaTime = metadata?.mediaTime;
        if (
          target !== null &&
          typeof mediaTime === 'number' &&
          Math.abs(mediaTime - target) > PRESENT_MATCH_SECONDS
        ) {
          listen();
          return;
        }
        presented = true;
        notify?.();
      });
    } catch {
      presented = true;
      notify?.();
    }
  };

  const cancel = (): void => {
    cancelled = true;
    if (handle !== undefined) {
      try {
        video.cancelVideoFrameCallback?.(handle);
      } catch {
        // Nothing to cancel.
      }
    }
  };

  listen();

  return {
    cancel,
    wait: () =>
      new Promise<void>((resolve) => {
        if (presented) {
          resolve();
          return;
        }
        const finish = (): void => {
          timers.clearTimeout(timer);
          notify = null;
          cancel();
          resolve();
        };
        const timer = timers.setTimeout(finish, PRESENT_TIMEOUT_MS);
        notify = finish;
      }),
  };
}

/**
 * Wait until the frame at the current position has actually been painted.
 *
 * Without this, `drawImage` right after `seeked` can capture the *previous*
 * frame on Safari and older Chrome. `requestVideoFrameCallback` is the reliable
 * signal; when it's missing or silent we fall through quickly rather than stall.
 */
export async function waitForPresentedFrame(
  video: VideoLike,
  options: SeekOptions = {},
): Promise<void> {
  await watchPresentedFrame(video, null, options.timers ?? defaultTimers).wait();
}

/** Move the playhead to `time` and wait for the decoder to catch up. */
export async function seekTo(
  video: VideoLike,
  time: number,
  options: SeekOptions = {},
): Promise<void> {
  throwIfAborted(options.signal);
  // Awaited only when needed: with metadata in, the seek starts before this
  // function first yields, so a caller can start it and carry on working.
  if (video.readyState < HAVE_METADATA) await ensureMetadata(video, options);

  const alreadyThere =
    Math.abs(video.currentTime - time) < SEEK_EPSILON && video.readyState >= HAVE_CURRENT_DATA;
  if (alreadyThere) {
    await waitForPresentedFrame(video, options);
    return;
  }

  const settled = waitForEvent(video, ['seeked'], {
    timeoutMs: options.timeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS,
    timers: options.timers,
    signal: options.signal,
    label: `seek to ${time.toFixed(3)}s`,
  });
  const presented = watchPresentedFrame(video, time, options.timers ?? defaultTimers);
  video.currentTime = time;
  try {
    await settled;
  } catch (error) {
    presented.cancel();
    throw error;
  }
  await presented.wait();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

export interface Canvas2dLike {
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality?: 'low' | 'medium' | 'high';
  drawImage(source: never, dx: number, dy: number, dw: number, dh: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): RGBAImage;
  /** Where the browser has it: what the context was actually created with. */
  getContextAttributes?(): { readonly colorSpace?: string };
}

/** The colour spaces a 2D canvas can be asked for. */
export type CanvasColourSpace = 'srgb' | 'display-p3';

export interface CanvasLike {
  width: number;
  height: number;
  getContext(
    contextId: '2d',
    options?: { readonly colorSpace?: CanvasColourSpace; readonly willReadFrequently?: boolean },
  ): Canvas2dLike | null;
  toBlob(callback: (blob: Blob | null) => void, type?: string, quality?: number): void;
}

export interface RenderResult {
  readonly blob: Blob;
  readonly size: Size;
  /** 0–100 (see lib/sharpness.ts), or `null` when it could not be measured. */
  readonly sharpness: number | null;
  /** A small JPEG of the frame for gallery tiles, or `null` when none was made. */
  readonly thumb: Blob | null;
}

export interface FrameRenderer {
  render(video: VideoLike): Promise<RenderResult>;
  /**
   * Copy the frame on show into the renderer, synchronously, and hand back
   * the rest of the work (scoring and encoding). Once this returns, the video
   * is free to move: a batch run seeks to the next frame while this one is
   * still being finished. Optional, so a renderer can offer only `render`.
   */
  capture?(video: VideoLike): () => Promise<RenderResult>;
  /** Give the canvases' memory back now, once the last frame is finished. */
  release?(): void;
}

export interface RendererOptions {
  readonly format: ImageFormat;
  readonly quality: number;
  readonly maxEdge: number;
  readonly createCanvas?: () => CanvasLike;
  /**
   * Longest edge of the gallery thumbnail made alongside each frame; omit for
   * none. A tile that shows the full-size image makes the browser decode all
   * of it — tens of megabytes per 4K frame — to paint a thumb-sized picture.
   */
  readonly thumbEdge?: number;
  /**
   * Colour space of the saved frame and its thumbnail. `display-p3` keeps the
   * wider colour phone videos are recorded in, and the browser embeds a
   * Display P3 profile in the file so it is shown as such. Default: sRGB.
   */
  readonly colourSpace?: CanvasColourSpace;
}

/**
 * Whether this browser can draw into a Display P3 canvas. A browser that
 * doesn't know the option ignores it and hands back an sRGB context, so this
 * asks the context what it actually is.
 */
export function supportsWideColour(createCanvas: () => CanvasLike = defaultCanvasFactory): boolean {
  try {
    const canvas = createCanvas();
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { colorSpace: 'display-p3' });
    if (!ctx) return false;
    const attributes = ctx.getContextAttributes?.();
    if (attributes) return attributes.colorSpace === 'display-p3';
    const pixels = ctx.getImageData(0, 0, 1, 1) as RGBAImage & { readonly colorSpace?: string };
    return pixels.colorSpace === 'display-p3';
  } catch {
    return false;
  }
}

export const THUMB_QUALITY = 0.8;
/** An output this close to thumbnail size is its own thumbnail. */
const THUMB_WORTHWHILE_RATIO = 1.5;

function defaultCanvasFactory(): CanvasLike {
  return document.createElement('canvas') as unknown as CanvasLike;
}

/**
 * Draw frames onto a single reused canvas.
 *
 * Reusing one canvas matters: allocating a fresh one per frame is what makes
 * long extraction runs stutter and eventually get the tab killed on iOS.
 *
 * Sharpness is measured on a second canvas, also reused, at a fixed size —
 * scoring the output canvas would make the score depend on the export-size
 * setting. It is created on the first render rather than up front.
 */
export function createCanvasRenderer(options: RendererOptions): FrameRenderer {
  const factory = options.createCanvas ?? defaultCanvasFactory;
  const canvas = factory();
  let analysisCanvas: CanvasLike | null = null;
  let thumbCanvas: CanvasLike | null = null;
  const thumbEdge = options.thumbEdge ?? 0;
  const quality = qualityFor(options.format, options.quality);
  const contextOptions = options.colourSpace === 'display-p3' ? { colorSpace: options.colourSpace } : undefined;

  /** Draw the frame at scoring size. Returns the context to read it back from, or null. */
  function drawForSharpness(video: VideoLike, source: Size): { ctx: Canvas2dLike; size: Size } | null {
    const size = fitToMaxEdge(source, SHARPNESS_MAX_EDGE);
    analysisCanvas ??= factory();
    analysisCanvas.width = size.width;
    analysisCanvas.height = size.height;
    // Read back for every frame, so it is kept where reading is cheap. The
    // output and thumbnail canvases are only drawn and encoded.
    const ctx = analysisCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(video as never, 0, 0, size.width, size.height);
    return { ctx, size };
  }

  /** Scale the frame already on the output canvas down to a thumbnail. */
  async function makeThumb(size: Size): Promise<Blob | null> {
    if (thumbEdge <= 0 || Math.max(size.width, size.height) <= thumbEdge * THUMB_WORTHWHILE_RATIO) {
      return null;
    }
    const small = fitToMaxEdge(size, thumbEdge);
    thumbCanvas ??= factory();
    thumbCanvas.width = small.width;
    thumbCanvas.height = small.height;
    const ctx = thumbCanvas.getContext('2d', contextOptions);
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas as never, 0, 0, small.width, small.height);
    const target = thumbCanvas;
    return new Promise<Blob | null>((resolve) => {
      target.toBlob(resolve, 'image/jpeg', THUMB_QUALITY);
    });
  }

  function capture(video: VideoLike): () => Promise<RenderResult> {
    const sourceSize = { width: video.videoWidth, height: video.videoHeight };
    const size = fitToMaxEdge(sourceSize, options.maxEdge);
    if (size.width <= 0 || size.height <= 0) {
      throw new Error('Video has no readable dimensions yet');
    }

    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d', contextOptions);
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, size.width, size.height);
    ctx.drawImage(video as never, 0, 0, size.width, size.height);

    // A score is a nice-to-have; failing to read pixels back must never cost
    // the frame itself.
    let scoring: { ctx: Canvas2dLike; size: Size } | null = null;
    try {
      scoring = drawForSharpness(video, sourceSize);
    } catch {
      // Unreadable video — keep the frame, drop the score.
    }

    // From here on only the canvases are read, so the video is free to move.
    return async () => {
      // Started first: browsers that encode off the main thread do it while
      // the score is worked out below.
      const encoded = new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, options.format.mime, quality);
      });

      let sharpness: number | null = null;
      try {
        if (scoring) sharpness = sharpnessScore(scoring.ctx.getImageData(0, 0, scoring.size.width, scoring.size.height));
      } catch {
        // Tainted or unreadable canvas — keep the frame, drop the score.
      }

      let thumb: Blob | null = null;
      try {
        thumb = await makeThumb(size);
      } catch {
        // The tile falls back to the full image.
      }

      const blob = await encoded;
      if (!blob) throw new Error('Could not encode frame');
      return { blob, size, sharpness, thumb };
    };
  }

  return {
    capture,
    render: async (video) => capture(video)(),
    // A 4K canvas is 33 MB, and one that is merely dropped keeps it until the
    // browser next collects garbage; one sized to nothing lets go at once.
    release: () => {
      for (const each of [canvas, analysisCanvas, thumbCanvas]) {
        if (!each) continue;
        each.width = 0;
        each.height = 0;
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Batch extraction                                                    */
/* ------------------------------------------------------------------ */

export interface CapturedFrame {
  readonly time: number;
  readonly blob: Blob;
  readonly size: Size;
  readonly sharpness: number | null;
  readonly thumb: Blob | null;
}

export interface ExtractProgress {
  readonly completed: number;
  readonly total: number;
  readonly failed: number;
  readonly time: number;
}

export interface ExtractOptions {
  readonly video: VideoLike;
  readonly times: readonly number[];
  readonly renderer: FrameRenderer;
  readonly signal?: AbortSignal;
  readonly timers?: TimerLike;
  readonly seekTimeoutMs?: number;
  readonly onProgress?: (progress: ExtractProgress) => void;
  readonly onFrame?: (frame: CapturedFrame) => void;
  /** Hands control back to the browser between frames. */
  readonly yieldToUi?: () => Promise<void>;
  /**
   * Awaited before each frame; holds the run while it is pending. Used to wait
   * out the page being in the background, where seeks stall and would each be
   * written off as a failed frame.
   */
  readonly gate?: () => Promise<void>;
  /**
   * True while the page cannot decode (it is in the background). A frame that
   * fails then is tried once more, after `gate`, instead of being skipped.
   */
  readonly isSuspended?: () => boolean;
  /**
   * True when `gate` would hold the run. With it, the gate is only awaited
   * when there is something to wait for, and the next frame's seek is only
   * started early while nothing is holding. Without it the gate is awaited
   * before every frame.
   */
  readonly isHeld?: () => boolean;
}

export interface ExtractResult {
  readonly frames: readonly CapturedFrame[];
  readonly failures: readonly ExtractionError[];
  readonly cancelled: boolean;
}

const defaultYield = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/**
 * Capture every timestamp in `times`.
 *
 * A frame that fails is recorded and skipped rather than aborting the run —
 * one bad seek near the end of a clip shouldn't throw away 200 good frames.
 *
 * With a renderer that can `capture`, the seek to each frame starts as soon
 * as the frame before it has been copied, so the decoder finds the next frame
 * while the last one is scored and encoded, instead of the two taking turns.
 */
export async function extractFrames(options: ExtractOptions): Promise<ExtractResult> {
  const frames: CapturedFrame[] = [];
  const failures: ExtractionError[] = [];
  const total = options.times.length;
  const yieldToUi = options.yieldToUi ?? defaultYield;
  const seekOptions: SeekOptions = {
    timeoutMs: options.seekTimeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS,
    timers: options.timers,
    signal: options.signal,
  };
  /** Start a seek; the promise settles with the error it failed with, or null. Never rejects. */
  const startSeek = (time: number): Promise<unknown> =>
    seekTo(options.video, time, seekOptions).then(
      () => null,
      (error: unknown) => error ?? new Error('Seek failed'),
    );
  const held = (): boolean => options.isHeld?.() ?? false;
  let cancelled = false;
  let retried = -1;
  /** A seek already under way for the frame at `index`. */
  let ahead: { readonly index: number; readonly done: Promise<unknown> } | null = null;

  for (let index = 0; index < total; index += 1) {
    const time = options.times[index]!;
    if (options.isHeld ? options.isHeld() : true) await options.gate?.();
    if (options.signal?.aborted) {
      cancelled = true;
      break;
    }

    const early = ahead?.index === index ? ahead.done : null;
    ahead = null;
    try {
      let failed = await (early ?? startSeek(time));
      // A seek started early can have stalled while the page was in the
      // background; this one is made now, in the foreground.
      if (early && failed && !(failed instanceof CancelledError)) failed = await startSeek(time);
      if (failed) throw failed;

      let rendered: RenderResult;
      if (options.renderer.capture) {
        const finish = options.renderer.capture(options.video);
        if (index + 1 < total && !options.signal?.aborted && !held()) {
          ahead = { index: index + 1, done: startSeek(options.times[index + 1]!) };
        }
        rendered = await finish();
      } else {
        rendered = await options.renderer.render(options.video);
      }
      const frame: CapturedFrame = { time, ...rendered };
      frames.push(frame);
      options.onFrame?.(frame);
    } catch (error) {
      if (error instanceof CancelledError) {
        cancelled = true;
        break;
      }
      if (retried !== index && options.isSuspended?.()) {
        // Any seek started ahead was for the next frame; it settles before
        // this one is tried again, so its arrival can't be taken for this one's.
        if (ahead) await ahead.done;
        ahead = null;
        retried = index;
        index -= 1;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      failures.push(new ExtractionError(message, time));
    }

    options.onProgress?.({
      completed: frames.length,
      total,
      failed: failures.length,
      time,
    });

    // Yield even on the last iteration so the caller's final progress paint
    // lands before the export UI takes over.
    await yieldToUi();
  }

  // A run that stopped early can leave a seek running for a frame it won't
  // reach. It ends quickly once the run is cancelled; let it.
  if (ahead) await ahead.done;
  return { frames, failures, cancelled };
}
