/**
 * DOM controller.
 *
 * Every browser capability the controller needs is injected, so the whole thing
 * runs under jsdom against a fake video element. Nothing here touches the
 * network, and nothing is persisted — see `lib/settings.ts`.
 */

import { type VideoCodec, readCodec } from '../lib/codec.ts';
import {
  type GrabIdentity,
  outputSignature,
  videoKeyFor,
} from '../lib/dedupe.ts';
import { IMAGE_FORMATS, formatBytes, formatById } from '../lib/format.ts';
import { type BlobLike, type FrameTiming, readFrameTiming } from '../lib/mp4.ts';
import { frameFileName, sanitizeBaseName, uniqueName, zipFileName } from '../lib/naming.ts';
import { MAX_PLAN_FRAMES, buildPlan, describePlan, framesInRange } from '../lib/plan.ts';
import { SIZE_PRESETS, fitToMaxEdge } from '../lib/scale.ts';
import {
  MAX_FRAME_COUNT,
  MAX_INTERVAL_SECONDS,
  MIN_FRAME_COUNT,
  MIN_INTERVAL_SECONDS,
  type Settings,
  createSettings,
} from '../lib/settings.ts';
import {
  type ClipFacts,
  type ContactSheet,
  type ExtractSummary,
  MANIFEST_NAME,
  type ScriptApi,
  type ScriptFrame,
  type ScriptSettings,
  type SheetOptions,
  buildManifest,
  frameFacts,
  manifestText,
  settingsProblems,
  sheetProblems,
  toAppSettings,
  toBase64,
} from '../lib/script.ts';
import { shareParts } from '../lib/share.ts';
import { DEFAULT_SHEET_FRAMES, layoutSheet } from '../lib/sheet.ts';
import { FrameStore, type Frame } from '../lib/store.ts';
import { TapTracker } from '../lib/taps.ts';
import {
  type FrameTimeline,
  clamp,
  indexBefore,
  formatFps,
  formatShortDuration,
  formatTimecode,
  frameDuration,
  gridTimeline,
  normalizeFps,
  snapToFrame,
  stepFrames,
  stepStandardFps,
  stepWholeFps,
  tableTimeline,
} from '../lib/time.ts';
import { ZipWriter, fitsInZip } from '../lib/zip.ts';
import {
  type CanvasLike,
  type CapturedFrame,
  type ExtractResult,
  type FrameRenderer,
  type TimerLike,
  type VideoLike,
  createCanvasRenderer,
  extractFrames,
  seekTo,
  supportsWideColour,
  waitForEvent,
  waitForPresentedFrame,
} from './extractor.ts';
import { createSheetRenderer } from './sheet.ts';

/** What the frame-rate field's hint says, by where the value came from. */
const FPS_HINTS = {
  default: 'used by the frame-step buttons',
  file: 'read from the video file',
  fileVaries: 'average of a varying rate, read from the video file',
  unreadable: 'not stored in this file; set it to match the video',
  user: 'set by you',
} as const;
/**
 * How close the time the browser gives for a presented frame must be to a
 * frame layout's time for that frame to count as evidence for that layout.
 * Browsers report frame times to the microsecond; a quarter of a millisecond
 * is far inside a frame at 240 fps.
 */
const FRAME_TIME_MATCH_SECONDS = 0.00025;
/** What the outer transport buttons can be set to move, in frames. */
type SkipFrames = 3 | 6;
/** Longest edge of a gallery tile's thumbnail: a two-column tile at 3x is under 600px wide. */
const THUMB_MAX_EDGE = 512;
/** How long "Delete all frames" stays armed for its confirming second tap. */
const CLEAR_CONFIRM_MS = 4000;
/**
 * Most pixels a frame may have for its neighbours in the viewer to be decoded
 * ahead of time. Decoded, a frame takes four bytes a pixel, so three 4K frames
 * are about 100 MB; past that size the next one is decoded when it is asked for.
 */
const PRELOAD_MAX_PIXELS = 9_000_000;
/** A horizontal drag at least this long, in CSS px, turns the viewer's page or steps the video a frame. */
const SWIPE_MIN_PX = 48;
/** How long a deleted frame can be brought back. */
const UNDO_MS = 6000;
/** How long a step button is held before it starts repeating. */
const HOLD_DELAY_MS = 400;
/**
 * How often a held step button steps. A step is skipped while the previous
 * one is still decoding, so a phone that can't keep up isn't sent a queue of
 * seeks; the picture moves as fast as the decoder allows, up to this rate.
 */
const HOLD_REPEAT_MS = 90;
/** How long a toast stays up. */
const TOAST_MS = 2600;
/**
 * Where the double-tap guard leaves the touch alone: cancelling it there would
 * also cancel focusing a field or dragging a slider.
 */
const KEEPS_ITS_TOUCH = 'input, textarea, select, [contenteditable]';

/** Where a captured frame sits in its clip. */
type FramePosition = Pick<Frame, 'frameTime' | 'frameIndex' | 'frameCount'>;

export type ShareOutcome = 'shared' | 'cancelled' | 'unsupported';

export interface ShareCandidate {
  readonly blob: Blob;
  readonly filename: string;
}

export interface UiDeps {
  readonly document: Document;
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
  readonly triggerDownload: (blob: Blob, filename: string) => void;
  readonly createCanvas?: () => CanvasLike;
  readonly timers?: TimerLike;
  readonly yieldToUi?: () => Promise<void>;
  /**
   * Hand frames to the OS share sheet (Save to Photos on iOS, etc). Optional
   * because it has no jsdom equivalent; when omitted, or when it resolves
   * 'unsupported', export falls back to a direct/zip download.
   */
  readonly shareFiles?: (files: readonly ShareCandidate[]) => Promise<ShareOutcome>;
  /** Whether `shareFiles` could take these files, without showing anything. Assumed so when omitted. */
  readonly canShareFiles?: (files: readonly ShareCandidate[]) => boolean;
  /** Most bytes to give the share sheet at once; defaults to `MAX_SHARE_BYTES` in lib/share.ts. */
  readonly maxShareBytes?: number;
  /**
   * Keep the screen on for the length of a batch run; resolves to a release
   * function, or null where the platform has no way to. A phone that
   * auto-locks part-way through suspends the page and stalls the run.
   */
  readonly keepAwake?: () => Promise<(() => void) | null>;
  /** Reads the frame rate stored in the file; defaults to the MP4/MOV reader. */
  readonly readFrameTiming?: (file: BlobLike) => Promise<FrameTiming | null>;
  /** Milliseconds from any fixed point, for timing batch runs; defaults to `performance.now`. */
  readonly now?: () => number;
  /** Settings to start with in place of the defaults, already checked (see `settingsFromQuery`). */
  readonly initialSettings?: Partial<Settings>;
}

export interface AppHandle {
  readonly store: FrameStore;
  readonly settings: Settings;
  /** The app as a script drives it: `window.gitframe`. */
  readonly script: ScriptApi;
  /** Resolves once any in-flight capture or export has finished. */
  whenIdle(): Promise<void>;
  destroy(): void;
}

/** Look up a required element, failing loudly if the markup drifts. */
function must<T extends Element>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as unknown as T;
}

export function createApp(deps: UiDeps): AppHandle {
  const doc = deps.document;
  const settings = createSettings(deps.initialSettings);
  const store = new FrameStore({ revokeUrl: deps.revokeObjectURL });

  const el = {
    emptyState: must<HTMLElement>(doc, 'empty-state'),
    pickBtn: must<HTMLButtonElement>(doc, 'pick-btn'),
    fileInput: must<HTMLInputElement>(doc, 'file-input'),
    loadError: must<HTMLElement>(doc, 'load-error'),
    workspace: must<HTMLElement>(doc, 'workspace'),
    video: must<HTMLVideoElement>(doc, 'video'),
    videoMeta: must<HTMLElement>(doc, 'video-meta'),
    statusLine: must<HTMLElement>(doc, 'status-line'),
    viewLock: must<HTMLButtonElement>(doc, 'view-lock'),
    scrub: must<HTMLInputElement>(doc, 'scrub'),
    timeCurrent: must<HTMLElement>(doc, 'time-current'),
    frameCount: must<HTMLButtonElement>(doc, 'frame-count'),
    frameJump: must<HTMLFormElement>(doc, 'frame-jump'),
    frameJumpInput: must<HTMLInputElement>(doc, 'frame-jump-input'),
    frameJumpTotal: must<HTMLElement>(doc, 'frame-jump-total'),
    inGallery: must<HTMLElement>(doc, 'in-gallery'),
    timeTotal: must<HTMLElement>(doc, 'time-total'),
    backSkip: must<HTMLButtonElement>(doc, 'back-skip'),
    backFrame: must<HTMLButtonElement>(doc, 'back-frame'),
    playToggle: must<HTMLButtonElement>(doc, 'play-toggle'),
    playIcon: must<HTMLElement>(doc, 'play-icon'),
    fwdFrame: must<HTMLButtonElement>(doc, 'fwd-frame'),
    fwdSkip: must<HTMLButtonElement>(doc, 'fwd-skip'),
    backSkipLabel: must<HTMLElement>(doc, 'back-skip-label'),
    fwdSkipLabel: must<HTMLElement>(doc, 'fwd-skip-label'),
    skip3: must<HTMLButtonElement>(doc, 'skip-3'),
    skip6: must<HTMLButtonElement>(doc, 'skip-6'),
    grabBtn: must<HTMLButtonElement>(doc, 'grab-btn'),
    rangeStartBtn: must<HTMLButtonElement>(doc, 'range-start-btn'),
    rangeEndBtn: must<HTMLButtonElement>(doc, 'range-end-btn'),
    rangeStartTime: must<HTMLElement>(doc, 'range-start-time'),
    rangeEndTime: must<HTMLElement>(doc, 'range-end-time'),
    rangeReset: must<HTMLButtonElement>(doc, 'range-reset'),
    modeInterval: must<HTMLButtonElement>(doc, 'mode-interval'),
    modeCount: must<HTMLButtonElement>(doc, 'mode-count'),
    modeEvery: must<HTMLButtonElement>(doc, 'mode-every'),
    everyFrameNote: must<HTMLElement>(doc, 'every-frame-note'),
    intervalField: must<HTMLElement>(doc, 'interval-field'),
    intervalInput: must<HTMLInputElement>(doc, 'interval-input'),
    intervalMinus: must<HTMLButtonElement>(doc, 'interval-minus'),
    intervalPlus: must<HTMLButtonElement>(doc, 'interval-plus'),
    countField: must<HTMLElement>(doc, 'count-field'),
    countInput: must<HTMLInputElement>(doc, 'count-input'),
    countMinus: must<HTMLButtonElement>(doc, 'count-minus'),
    countPlus: must<HTMLButtonElement>(doc, 'count-plus'),
    planSummary: must<HTMLElement>(doc, 'plan-summary'),
    lastRun: must<HTMLElement>(doc, 'last-run'),
    autoBtn: must<HTMLButtonElement>(doc, 'auto-btn'),
    formatGroup: must<HTMLElement>(doc, 'format-group'),
    qualityField: must<HTMLElement>(doc, 'quality-field'),
    quality: must<HTMLInputElement>(doc, 'quality'),
    qualityValue: must<HTMLElement>(doc, 'quality-value'),
    sizeGroup: must<HTMLElement>(doc, 'size-group'),
    colourField: must<HTMLElement>(doc, 'colour-field'),
    colourGroup: must<HTMLElement>(doc, 'colour-group'),
    fpsInput: must<HTMLInputElement>(doc, 'fps-input'),
    fpsMinus: must<HTMLButtonElement>(doc, 'fps-minus'),
    fpsPlus: must<HTMLButtonElement>(doc, 'fps-plus'),
    fpsPrevStd: must<HTMLButtonElement>(doc, 'fps-prev-std'),
    fpsNextStd: must<HTMLButtonElement>(doc, 'fps-next-std'),
    fpsHint: must<HTMLElement>(doc, 'fps-hint'),
    changeVideo: must<HTMLButtonElement>(doc, 'change-video'),
    nextVideo: must<HTMLButtonElement>(doc, 'next-video'),
    gallerySection: must<HTMLElement>(doc, 'gallery-section'),
    gallery: must<HTMLElement>(doc, 'gallery'),
    galleryCount: must<HTMLElement>(doc, 'gallery-count'),
    galleryHint: must<HTMLElement>(doc, 'gallery-hint'),
    selectAll: must<HTMLButtonElement>(doc, 'select-all'),
    selectSaved: must<HTMLButtonElement>(doc, 'select-saved'),
    selectUnsaved: must<HTMLButtonElement>(doc, 'select-unsaved'),
    clearSelection: must<HTMLButtonElement>(doc, 'clear-selection'),
    undoBar: must<HTMLElement>(doc, 'undo-bar'),
    undoText: must<HTMLElement>(doc, 'undo-text'),
    undoBtn: must<HTMLButtonElement>(doc, 'undo-btn'),
    deleteSelected: must<HTMLButtonElement>(doc, 'delete-selected'),
    clearAll: must<HTMLButtonElement>(doc, 'clear-all'),
    downloadZip: must<HTMLButtonElement>(doc, 'download-zip'),
    downloadLabel: must<HTMLElement>(doc, 'download-label'),
    overlay: must<HTMLElement>(doc, 'progress-overlay'),
    progressBar: must<HTMLElement>(doc, 'progress-bar'),
    progressLabel: must<HTMLElement>(doc, 'progress-label'),
    progressDetail: must<HTMLElement>(doc, 'progress-detail'),
    cancelBtn: must<HTMLButtonElement>(doc, 'cancel-btn'),
    saveSheet: must<HTMLElement>(doc, 'save-sheet'),
    saveTitle: must<HTMLElement>(doc, 'save-title'),
    saveTrack: must<HTMLElement>(doc, 'save-track'),
    saveBar: must<HTMLElement>(doc, 'save-bar'),
    saveWait: must<HTMLElement>(doc, 'save-wait'),
    saveDetail: must<HTMLElement>(doc, 'save-detail'),
    savePart: must<HTMLButtonElement>(doc, 'save-part'),
    saveZip: must<HTMLButtonElement>(doc, 'save-zip'),
    saveClose: must<HTMLButtonElement>(doc, 'save-close'),
    toast: must<HTMLElement>(doc, 'toast'),
    viewer: must<HTMLElement>(doc, 'viewer'),
    viewerTitle: must<HTMLElement>(doc, 'viewer-title'),
    viewerClose: must<HTMLButtonElement>(doc, 'viewer-close'),
    viewerStage: must<HTMLElement>(doc, 'viewer-stage'),
    viewerImg: must<HTMLImageElement>(doc, 'viewer-img'),
    viewerMeta: must<HTMLElement>(doc, 'viewer-meta'),
    viewerPrev: must<HTMLButtonElement>(doc, 'viewer-prev'),
    viewerNext: must<HTMLButtonElement>(doc, 'viewer-next'),
    viewerSelect: must<HTMLButtonElement>(doc, 'viewer-select'),
    viewerDelete: must<HTMLButtonElement>(doc, 'viewer-delete'),
    viewerGoto: must<HTMLButtonElement>(doc, 'viewer-goto'),
    viewerSave: must<HTMLButtonElement>(doc, 'viewer-save'),
  };

  const video = el.video as unknown as VideoLike & HTMLVideoElement;
  const cleanups: Array<() => void> = [];
  let sourceUrl: string | null = null;
  let baseName = 'frame';
  let busy: Promise<void> = Promise.resolve();
  let abort: AbortController | null = null;
  let toastTimer: unknown;
  let scrubbing = false;
  /** Identity of the loaded video, so frames from different clips never collide. */
  let videoKey = '';
  /**
   * Where the frame rate came from: read from the file, typed by the user, or
   * neither yet. `varies` is set when the file's frame durations are uneven.
   */
  let fpsSource: 'default' | 'file' | 'unreadable' | 'user' = 'default';
  let fpsVaries = false;
  /**
   * When each frame of the loaded clip starts, read from the file. Used for
   * stepping, labels and batch runs while the rate is the file's.
   */
  let frameTable: FrameTimeline | null = null;
  /**
   * The other way a browser may lay this clip's frames out, while it is still
   * undecided which one this browser uses. Only a clip whose edit list starts
   * part-way into a frame has one: Safari shows that cut frame first, as the
   * file says, and Chromium drops it (see `FrameTiming.trimmed`).
   */
  let trimmedTable: FrameTimeline | null = null;
  /** Whether this clip's cut first frame, if it has one, is in `frameTable` (see `ClipFacts.cutFrame`). */
  let cutFrame: ClipFacts['cutFrame'] = null;
  /** Which layout applies has been asked of the browser for this clip (see `settleLayout`). */
  let layoutAsked = false;
  /** The loaded file, and how far the browser and the readers of its frame times and codec have got with it. */
  let source: {
    readonly file: File;
    readonly codecRead: Promise<VideoCodec | null>;
    hasMetadata: boolean;
    hasTiming: boolean;
  } | null = null;
  /** The loaded video's codec, once read. */
  let codec: VideoCodec | null = null;
  /** Why the last video picked could not be loaded, until another is. */
  let loadFailure: string | null = null;
  /** Scripts waiting for the video being loaded. */
  let loadWaiters: Array<() => void> = [];
  /** Facts of every video loaded so far, by video key, for the manifests of their frames. */
  const clips = new Map<string, ClipFacts>();
  /**
   * What each video's frames are saved under, by video key: its name, with a
   * number after it for a second video of the same name. Settled when its first
   * frame is captured, so a frame is called the same in every export.
   */
  const savedAs = new Map<string, string>();
  /** What the outer transport buttons move by. Kept for the session, across videos. */
  let skipFrames: SkipFrames = 6;

  const now = deps.now ?? (() => performance.now());
  const timers: TimerLike = deps.timers ?? {
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  function on<K extends string>(
    target: EventTarget,
    type: K,
    handler: (event: Event) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  /* ---------------------------------------------------------------- */
  /* Feedback                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * Put a message in the status line just under the video while the video is on
   * screen, where the eye already is after a tap. It takes the place of the clip
   * info for as long as it shows, so it covers nothing and moves nothing. The
   * line scrolls with the video. Scrolled down to the gallery, the video is out
   * of sight, so the message goes to the bottom of the viewport instead. Either
   * way it lets taps through (see .toast in styles.css).
   */
  function placeToast(): void {
    const view = doc.defaultView;
    const stage = el.video.parentElement;
    const rect = !el.workspace.hidden && stage ? stage.getBoundingClientRect() : null;
    const height = view?.innerHeight ?? 0;
    // The viewer covers the whole page, video included.
    const onScreen =
      el.viewer.hidden && rect !== null && rect.height > 0 && rect.bottom > 0 && rect.top < height;
    el.toast.dataset.anchor = onScreen ? 'video' : 'screen';
    el.toast.classList.toggle('toast--inline', onScreen);
    const host = onScreen ? el.statusLine : doc.body;
    if (el.toast.parentElement !== host) host.appendChild(el.toast);
  }

  function toast(message: string, durationMs: number = TOAST_MS): void {
    el.toast.textContent = message;
    placeToast();
    el.toast.hidden = false;
    timers.clearTimeout(toastTimer);
    toastTimer = timers.setTimeout(() => {
      el.toast.hidden = true;
    }, durationMs);
  }

  function showError(message: string): void {
    el.loadError.textContent = message;
    el.loadError.hidden = false;
  }

  function clearError(): void {
    el.loadError.textContent = '';
    el.loadError.hidden = true;
  }

  /* ---------------------------------------------------------------- */
  /* Settings widgets                                                  */
  /* ---------------------------------------------------------------- */

  function buildSegmented(
    host: HTMLElement,
    options: ReadonlyArray<{ value: string; label: string }>,
    isActive: (value: string) => boolean,
    onPick: (value: string) => void,
  ): () => void {
    const buttons: HTMLButtonElement[] = [];
    host.replaceChildren();
    for (const option of options) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'segmented__btn';
      button.textContent = option.label;
      button.dataset.value = option.value;
      button.setAttribute('role', 'radio');
      on(button, 'click', () => {
        onPick(option.value);
      });
      host.appendChild(button);
      buttons.push(button);
    }
    return () => {
      for (const button of buttons) {
        const active = isActive(button.dataset.value ?? '');
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-checked', active ? 'true' : 'false');
      }
    };
  }

  const syncFormatButtons = buildSegmented(
    el.formatGroup,
    IMAGE_FORMATS.map((format) => ({ value: format.id, label: format.label })),
    (value) => value === settings.formatId,
    (value) => {
      settings.formatId = value;
      renderSettings();
    },
  );

  const syncSizeButtons = buildSegmented(
    el.sizeGroup,
    SIZE_PRESETS.map((preset) => ({ value: String(preset.value), label: preset.label })),
    (value) => Number(value) === settings.maxEdge,
    (value) => {
      settings.maxEdge = Number(value);
      renderSettings();
    },
  );

  /**
   * Wide (Display P3) colour is the default where the browser can draw it;
   * elsewhere the field stays hidden and frames are standard colour.
   */
  const wideColour = supportsWideColour(deps.createCanvas);
  el.colourField.hidden = !wideColour;
  if (!wideColour) settings.colour = 'srgb';
  const syncColourButtons = buildSegmented(
    el.colourGroup,
    [
      { value: 'srgb', label: 'Standard' },
      { value: 'p3', label: 'Wide (P3)' },
    ],
    (value) => value === settings.colour,
    (value) => {
      settings.colour = value === 'p3' ? 'p3' : 'srgb';
      renderSettings();
    },
  );

  function renderSettings(): void {
    const format = formatById(settings.formatId);
    syncFormatButtons();
    syncSizeButtons();
    syncColourButtons();
    el.qualityField.hidden = !format.lossy;
    el.quality.value = String(Math.round(settings.quality * 100));
    el.qualityValue.textContent = `${Math.round(settings.quality * 100)}%`;
    el.fpsInput.value = formatFps(settings.fps);
    el.fpsHint.textContent = FPS_HINTS[fpsSource === 'file' && fpsVaries ? 'fileVaries' : fpsSource];
    renderSkipUnit();
    el.intervalInput.value = String(settings.intervalSeconds);
    el.countInput.value = String(settings.frameCount);

    enforceEveryFrameLimit();
    const modes = [
      [el.modeInterval, 'interval'],
      [el.modeCount, 'count'],
      [el.modeEvery, 'every-frame'],
    ] as const;
    for (const [button, mode] of modes) {
      const active = settings.mode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', active ? 'true' : 'false');
    }
    el.intervalField.hidden = settings.mode !== 'interval';
    el.countField.hidden = settings.mode !== 'count';
    renderEveryFrameNote();

    renderRange();
    renderPlanSummary();
    // A frame table arriving or being dropped changes what the clock reads.
    if (!scrubbing) renderClock(queuedSeek ?? video.currentTime);
    // Every change to what is known about the clip comes through here.
    if (source?.hasMetadata) clips.set(videoKey, clipFacts(source.file));
  }

  function renderSkipUnit(): void {
    el.backSkipLabel.textContent = `−${skipFrames}f`;
    el.fwdSkipLabel.textContent = `+${skipFrames}f`;
    el.backSkip.setAttribute('aria-label', `Back ${skipFrames} frames`);
    el.fwdSkip.setAttribute('aria-label', `Forward ${skipFrames} frames`);
    for (const [button, active] of [
      [el.skip3, skipFrames === 3],
      [el.skip6, skipFrames === 6],
    ] as const) {
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', active ? 'true' : 'false');
    }
  }

  /** Most frames one run may produce: the plan cap, or what's left of the gallery if less. */
  function frameCap(): number {
    return Math.min(MAX_PLAN_FRAMES, Math.max(1, store.remainingCapacity));
  }

  function clipDuration(): number {
    return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  }

  /** Where the clip's frames are: the file's own frame times, or one every 1/fps. */
  function timeline(): FrameTimeline {
    if (frameTable && fpsSource === 'file') return frameTable;
    return gridTimeline(settings.fps, clipDuration());
  }

  /**
   * When the frame on show at `time` starts: what the clock reads for it.
   * Seeks go to the middle of a frame, so the playhead itself is half a frame
   * later than the frame's own time.
   */
  function frameTimeAt(time: number): number {
    const line = timeline();
    return Math.max(0, line.startOf(line.indexAt(time)));
  }

  /** Where the frame on show at `time` sits in the clip, as a capture records it. */
  function positionAt(line: FrameTimeline, time: number): FramePosition {
    const index = line.indexAt(time);
    return { frameTime: Math.max(0, line.startOf(index)), frameIndex: index, frameCount: line.count };
  }

  /**
   * The clock, the frame counter, and the mark beside the counter that says
   * the frame on show is already in the gallery (at any output settings).
   * Checking is a pass over at most a few hundred frames.
   */
  function renderClock(time: number): void {
    const at = positionAt(timeline(), time);
    el.timeCurrent.textContent = formatTimecode(at.frameTime);
    const loaded = clipDuration() > 0;
    el.frameCount.hidden = !loaded || jumping;
    el.frameCount.textContent = `frame ${at.frameIndex + 1} / ${at.frameCount}`;
    el.frameCount.setAttribute('aria-label', `Frame ${at.frameIndex + 1} of ${at.frameCount}. Go to another frame`);
    const inGallery =
      loaded && videoKey !== '' && store.findDuplicate({ videoKey, frameTime: at.frameTime, signature: '' }) !== null;
    el.inGallery.classList.toggle('is-on', inGallery);
    el.inGallery.setAttribute('aria-hidden', inGallery ? 'false' : 'true');
  }

  /** Roughly how long one every-frame run lasts, at the frame rate shown. */
  function everyFrameLimit(): number {
    return frameCap() * frameDuration(settings.fps);
  }

  /**
   * Where an every-frame run from `start` ends when it holds exactly as many
   * frames as one run can capture: the start of the first frame past it, so
   * the end takes in no extra frame. 0, meaning the end of the clip, when the
   * clip runs out first.
   */
  function everyFrameEnd(start: number): number {
    const line = timeline();
    const next = line.indexAt(start) + frameCap();
    if (next >= line.count) return 0;
    const end = line.startOf(next);
    return end >= clipDuration() ? 0 : end;
  }

  /**
   * In every-frame mode, pull the end of the range in so the range never holds
   * more frames than one run can capture. Thinning the frames instead would
   * defeat the point of the mode. Returns true when the range was changed.
   */
  function enforceEveryFrameLimit(): boolean {
    if (settings.mode !== 'every-frame') return false;
    const duration = clipDuration();
    if (duration <= 0 || !isRangeValid()) return false;
    const end = settings.rangeEnd > 0 ? settings.rangeEnd : duration;
    const { first, last } = framesInRange(timeline(), settings.rangeStart, end);
    if (last - first + 1 <= frameCap()) return false;
    settings.rangeEnd = timeline().startOf(first + frameCap());
    return true;
  }

  function renderEveryFrameNote(): void {
    el.everyFrameNote.hidden = settings.mode !== 'every-frame';
    if (el.everyFrameNote.hidden) return;
    const seconds = everyFrameLimit();
    const followsFile = frameTable !== null && fpsSource === 'file';
    const varies = !fpsVaries
      ? ''
      : followsFile
        ? ' The frame rate varies in this clip, so how long that is varies too.'
        : ' The frame rate varies in this clip, so some captures may repeat a frame.';
    el.everyFrameNote.textContent =
      `At ${formatFps(settings.fps)} fps, one run covers up to ${seconds.toFixed(2)} s ` +
      `(${frameCap()} frames). Set a start and the end follows.${varies}`;
  }

  /** Tell the user their range was shortened, in every-frame mode's terms. */
  function toastLimited(): void {
    toast(`Every frame: range limited to ${everyFrameLimit().toFixed(2)} s at ${formatFps(settings.fps)} fps`);
  }

  /** Whether the range fields describe a usable (non-empty, ordered) span. */
  function isRangeValid(): boolean {
    return settings.rangeEnd <= 0 || settings.rangeStart < settings.rangeEnd;
  }

  function renderRange(): void {
    el.rangeStartTime.textContent = formatTimecode(frameTimeAt(settings.rangeStart));
    const hasEnd = settings.rangeEnd > 0;
    // The end names the last frame the range takes in, as the clock showed it.
    const line = timeline();
    el.rangeEndTime.textContent = hasEnd
      ? formatTimecode(Math.max(0, line.startOf(indexBefore(line, settings.rangeEnd))))
      : 'End of clip';
    el.rangeReset.hidden = settings.rangeStart === 0 && !hasEnd;
    el.rangeEndBtn.classList.toggle('is-invalid', !isRangeValid());
  }

  /** Output frame size given the longest-edge setting. */
  function outputSize(): { width: number; height: number } {
    return fitToMaxEdge({ width: video.videoWidth, height: video.videoHeight }, settings.maxEdge);
  }

  function currentPlan(): ReturnType<typeof buildPlan> {
    return buildPlan({
      mode: settings.mode,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      start: settings.rangeStart,
      end: settings.rangeEnd,
      intervalSeconds: settings.intervalSeconds,
      count: settings.frameCount,
      timeline: timeline(),
      maxFrames: Math.min(MAX_PLAN_FRAMES, Math.max(1, store.remainingCapacity)),
    });
  }

  function renderPlanSummary(): void {
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      el.planSummary.textContent = 'Load a video first';
      el.autoBtn.disabled = true;
      return;
    }
    if (!isRangeValid()) {
      el.planSummary.textContent = 'Start must be before end';
      el.autoBtn.disabled = true;
      return;
    }
    const plan = currentPlan();
    if (plan.times.length === 0) {
      el.planSummary.textContent = 'Nothing to extract';
      el.autoBtn.disabled = true;
      return;
    }
    const size = outputSize();
    const dims = size.width > 0 ? ` · ${size.width}×${size.height}` : '';
    el.planSummary.textContent = `${describePlan(plan)}${dims}`;
    el.autoBtn.disabled = false;
  }

  /* ---------------------------------------------------------------- */
  /* Numeric steppers                                                  */
  /* ---------------------------------------------------------------- */

  function wireStepper(
    input: HTMLInputElement,
    minus: HTMLButtonElement,
    plus: HTMLButtonElement,
    read: () => number,
    write: (value: number) => void,
    step: (value: number, direction: number) => number,
  ): void {
    const commit = (value: number): void => {
      write(value);
      renderSettings();
    };
    on(minus, 'click', () => commit(step(read(), -1)));
    on(plus, 'click', () => commit(step(read(), 1)));
    on(input, 'change', () => commit(Number.parseFloat(input.value)));
    on(input, 'blur', () => renderSettings());
  }

  wireStepper(
    el.intervalInput,
    el.intervalMinus,
    el.intervalPlus,
    () => settings.intervalSeconds,
    (value) => {
      settings.intervalSeconds = Number.isFinite(value)
        ? clamp(value, MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS)
        : settings.intervalSeconds;
    },
    (value, direction) => {
      // Sub-second intervals move in 0.1s; above that whole seconds.
      const delta = value < 1 || (direction < 0 && value <= 1) ? 0.1 : 1;
      return Math.round((value + delta * direction) * 100) / 100;
    },
  );

  wireStepper(
    el.countInput,
    el.countMinus,
    el.countPlus,
    () => settings.frameCount,
    (value) => {
      settings.frameCount = Number.isFinite(value)
        ? Math.round(clamp(value, MIN_FRAME_COUNT, MAX_FRAME_COUNT))
        : settings.frameCount;
    },
    (value, direction) => value + direction * (value >= 20 ? 10 : 1),
  );

  function writeFps(value: number): void {
    const next = normalizeFps(value, settings.fps);
    if (next !== settings.fps) {
      settings.fps = next;
      fpsSource = 'user';
      fpsVaries = false;
    }
  }

  wireStepper(el.fpsInput, el.fpsMinus, el.fpsPlus, () => settings.fps, writeFps, stepWholeFps);

  on(el.fpsPrevStd, 'click', () => {
    writeFps(stepStandardFps(settings.fps, -1));
    renderSettings();
  });
  on(el.fpsNextStd, 'click', () => {
    writeFps(stepStandardFps(settings.fps, 1));
    renderSettings();
  });

  on(el.quality, 'input', () => {
    settings.quality = clamp(Number(el.quality.value) / 100, 0.3, 1);
    el.qualityValue.textContent = `${Math.round(settings.quality * 100)}%`;
  });

  on(el.modeInterval, 'click', () => {
    settings.mode = 'interval';
    renderSettings();
  });
  on(el.modeCount, 'click', () => {
    settings.mode = 'count';
    renderSettings();
  });
  on(el.modeEvery, 'click', () => {
    settings.mode = 'every-frame';
    if (enforceEveryFrameLimit()) toastLimited();
    renderSettings();
  });

  /* ---------------------------------------------------------------- */
  /* Video loading                                                     */
  /* ---------------------------------------------------------------- */

  function releaseSource(): void {
    if (sourceUrl) {
      deps.revokeObjectURL(sourceUrl);
      sourceUrl = null;
    }
  }

  function loadFile(file: File): void {
    clearError();
    releaseSource();
    sourceUrl = deps.createObjectURL(file);
    baseName = sanitizeBaseName(file.name);
    videoKey = videoKeyFor(file);
    source = { file, codecRead: readCodec(file), hasMetadata: false, hasTiming: false };
    codec = null;
    loadFailure = null;
    frameTable = null;
    trimmedTable = null;
    cutFrame = null;
    layoutAsked = false;
    // A new source starts with a fresh decoder.
    asleep = false;
    // A trim range is a property of the clip it was set on, not a lasting
    // preference: carried into an unrelated video it would silently clip it.
    settings.rangeStart = 0;
    settings.rangeEnd = 0;
    void applyFrameTiming(file, videoKey, source.codecRead);
    video.src = sourceUrl;
    try {
      video.load();
    } catch {
      // jsdom and some embedded webviews don't implement load(); setting src
      // is enough on every browser that can actually decode video.
    }
    el.emptyState.hidden = true;
    el.workspace.hidden = false;
  }

  /**
   * Take the frame rate from the file when it records one. A rate the user
   * typed for an earlier clip is not carried over as if it were known: a file
   * that stores no rate says so, and the field keeps its value for them to set.
   */
  async function applyFrameTiming(file: File, key: string, codecRead: Promise<VideoCodec | null>): Promise<void> {
    let timing: FrameTiming | null = null;
    try {
      timing = await (deps.readFrameTiming ?? readFrameTiming)(file);
    } catch {
      timing = null;
    }
    const foundCodec = await codecRead;
    // A different video was picked while this one was being read.
    if (key !== videoKey) return;
    codec = foundCodec;
    if (timing) {
      settings.fps = normalizeFps(timing.fps, settings.fps);
      fpsSource = 'file';
      fpsVaries = !timing.constant;
      frameTable =
        timing.starts && timing.starts.length > 0 && Number.isFinite(timing.end)
          ? tableTimeline(timing.starts, timing.end ?? 0)
          : null;
      trimmedTable =
        frameTable && timing.trimmed && timing.trimmed.starts.length > 0
          ? tableTimeline(timing.trimmed.starts, timing.trimmed.end)
          : null;
      cutFrame = trimmedTable ? 'counted' : null;
      checkPresentedFrame();
    } else {
      fpsSource = 'unreadable';
      fpsVaries = false;
    }
    if (source) source.hasTiming = true;
    renderSettings();
    loadProgressed();
  }

  on(el.pickBtn, 'click', () => {
    el.fileInput.click();
  });
  on(el.changeVideo, 'click', () => {
    el.fileInput.click();
  });

  /**
   * The videos picked together, and which one is loaded. These are only
   * references to the files: a video is read when it is loaded, not before.
   */
  let picked: File[] = [];
  let pickedIndex = 0;

  function loadPicked(index: number): void {
    pickedIndex = index;
    el.nextVideo.hidden = picked.length < 2;
    loadFile(picked[index]!);
  }

  on(el.fileInput, 'change', () => {
    const files = Array.from(el.fileInput.files ?? []);
    if (files.length === 0) return;
    picked = files;
    // The gallery shows the videos in the order they were picked, as Next video goes through them.
    store.rankVideos(files.map((file) => videoKeyFor(file)));
    loadPicked(0);
  });

  /** On to the next of the picked videos, round to the first after the last. */
  on(el.nextVideo, 'click', () => {
    if (picked.length < 2) return;
    loadPicked((pickedIndex + 1) % picked.length);
    // Visible proof of the tap: the button pulses and a toast names the video.
    el.nextVideo.classList.remove('is-tapped');
    void el.nextVideo.offsetWidth;
    el.nextVideo.classList.add('is-tapped');
    toast(`Video ${pickedIndex + 1} of ${picked.length}`);
  });
  on(el.nextVideo, 'animationend', () => el.nextVideo.classList.remove('is-tapped'));

  /** Show what the browser found in the file, and count it as loaded once that includes a picture. */
  function showMetadata(): void {
    el.scrub.max = String(Math.max(0.001, video.duration || 0));
    // To the millisecond, like the clock beside it: rounded to whole seconds a
    // 6.5 s clip read 0:07, which no frame of it ever reaches.
    el.timeTotal.textContent = formatTimecode(video.duration || 0);
    const position = picked.length > 1 ? ` · video ${pickedIndex + 1} of ${picked.length}` : '';
    el.videoMeta.textContent = `${video.videoWidth}×${video.videoHeight} · ${formatShortDuration(
      video.duration || 0,
    )}${position}`;
    if (source && video.videoWidth > 0) source.hasMetadata = true;
    renderSettings();
    loadProgressed();
  }
  on(video, 'loadedmetadata', showMetadata);
  // For a browser that only learns the size after the rest.
  on(video, 'resize', () => {
    if (source && !source.hasMetadata && video.videoWidth > 0) showMetadata();
  });
  /**
   * A browser that can play a file's sound but not decode its picture loads it
   * as sound alone, with no error (Chromium, given HEVC with an audio track).
   * Judged here, when the first frame should be showing, and not from the
   * metadata, so a browser that is late with the size isn't taken for one.
   */
  on(video, 'loadeddata', () => {
    if (!source || source.hasMetadata) return;
    if (video.videoWidth > 0) showMetadata();
    else {
      void rejectVideo((format) => ({
        why: `this browser can't show ${format ? `${format} video` : 'its format'}`,
        message: `This browser can't show ${format ? `${format} video` : "that video's format"}`,
      }));
    }
  });

  on(video, 'error', () => {
    void rejectVideo((format) => ({
      why: `${format ? `its ${format} video` : 'it'} couldn't be decoded`,
      message: `That ${format ? `${format} video` : 'file'} couldn't be decoded`,
    }));
  });

  /**
   * Give up on the video being loaded, once its file has said which codec it
   * is in: `why` it was skipped, or the `message` about the only one.
   */
  async function rejectVideo(explain: (codec: string | null) => { why: string; message: string }): Promise<void> {
    const rejected = source;
    if (!rejected) return;
    const { why, message } = explain((await rejected.codecRead)?.name ?? null);
    // Another was picked meanwhile, or this one was turned down already.
    if (source !== rejected) return;
    // One of several picked videos that won't play is dropped from the set,
    // and the next one loads, rather than ending the session on it.
    if (picked.length > 1) {
      const [skipped] = picked.splice(pickedIndex, 1);
      toast(`Skipped ${skipped!.name}: ${why}`);
      loadPicked(pickedIndex % picked.length);
      return;
    }
    el.emptyState.hidden = false;
    el.workspace.hidden = true;
    showError(`${message}. Try a different video.`);
    source = null;
    loadFailure = message;
    // One that loaded as sound alone would still play, out of sight.
    releaseSource();
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      // As in loadFile.
    }
    loadProgressed();
  }

  on(video, 'timeupdate', () => {
    if (scrubbing) return;
    renderClock(video.currentTime);
    el.scrub.value = String(video.currentTime);
  });

  on(video, 'play', () => {
    if (quietPlayback) return;
    // Real playback wakes the picture as well as the wake-up below does.
    asleep = false;
    el.playIcon.textContent = '❚❚';
    el.playToggle.setAttribute('aria-label', 'Pause');
  });
  on(video, 'pause', () => {
    if (quietPlayback) return;
    el.playIcon.textContent = '▶';
    el.playToggle.setAttribute('aria-label', 'Play');
  });

  /* ---------------------------------------------------------------- */
  /* Waking the picture after the page was in the background           */
  /* ---------------------------------------------------------------- */

  /**
   * True from the page going to the background with a video loaded until the
   * video has played again. iOS Safari stops painting a paused video while
   * the page is away: back in the foreground, seeks move the playhead but the
   * picture stays put, and a capture draws black, until the video plays.
   */
  let asleep = false;
  /** The wake-up in progress, if any. */
  let waking: Promise<void> | null = null;
  /** Set while the wake-up's own play and pause run, so the play button doesn't flicker. */
  let quietPlayback = false;
  /** The latest position asked for during the wake-up; the playhead goes there after it. */
  let wantedDuringWake: number | null = null;

  /**
   * Play the video for a moment, muted, then pause it and put the playhead
   * back: the same play-and-pause that unfreezes the picture by hand. Muted
   * because Safari lets a page start muted inline playback on its own, and
   * plays nothing aloud either way. Where it still refuses (Low Power Mode
   * blocks even that), the video stays asleep and the next tap on a control
   * tries again, with a tap's permission. Call it from inside a tap's handler,
   * not after an await, or that permission is lost.
   */
  function wake(): Promise<void> {
    if (waking) return waking;
    if (!asleep || !sourceUrl) return Promise.resolve();
    const at = video.currentTime;
    const wasMuted = video.muted;
    wantedDuringWake = null;
    quietPlayback = true;
    video.muted = true;
    let started: Promise<void>;
    try {
      started = Promise.resolve(video.play());
    } catch (error) {
      started = Promise.reject(error);
    }
    const settle = async (awake: boolean): Promise<void> => {
      if (awake) {
        video.pause();
        asleep = false;
      }
      video.muted = wasMuted;
      quietPlayback = false;
      const target = wantedDuringWake ?? (awake ? at : null);
      waking = null;
      wantedDuringWake = null;
      if (target === null) return;
      renderClock(target);
      el.scrub.value = String(target);
      try {
        await seekTo(video, target, { timers, timeoutMs: 2000 });
      } catch {
        // The playhead is close enough; the next step corrects it.
      }
    };
    const run = started.then(
      () => settle(true),
      () => settle(false),
    );
    waking = run;
    return run;
  }

  /** Do `action` now, or once the video is awake when the page has just come back. */
  function whenAwake(action: () => void): void {
    if (!asleep && !waking) {
      action();
      return;
    }
    void wake().then(action);
  }

  on(doc, 'visibilitychange', () => {
    if (!sourceUrl) return;
    if (isHidden()) asleep = true;
    else void wake();
  });

  /* ---------------------------------------------------------------- */
  /* Transport                                                         */
  /* ---------------------------------------------------------------- */

  /** Where a drag of the scrubber has got to while an earlier seek is still decoding. */
  let queuedSeek: number | null = null;

  function setTime(next: number): void {
    const max = Number.isFinite(video.duration) ? video.duration : 0;
    const value = clamp(next, 0, max);
    queuedSeek = null;
    if (waking) {
      // Seeking now would fight the wake-up's play and pause; it goes here after.
      wantedDuringWake = value;
      renderClock(value);
      el.scrub.value = String(value);
      return;
    }
    video.currentTime = value;
    renderClock(value);
    el.scrub.value = String(value);
  }

  /**
   * Seek for a drag in progress. A drag reports positions far faster than a
   * phone can decode them, and every seek issued on top of an unfinished one
   * makes the picture lag further behind the thumb. So at most one seek is in
   * flight; positions reported meanwhile replace each other, and the latest is
   * taken up the moment the decoder is free.
   */
  function scrubTo(next: number): void {
    if (!video.seeking || waking) {
      setTime(next);
      return;
    }
    const max = Number.isFinite(video.duration) ? video.duration : 0;
    queuedSeek = clamp(next, 0, max);
    renderClock(queuedSeek);
  }

  on(video, 'seeked', () => {
    if (queuedSeek !== null) setTime(queuedSeek);
    else checkPresentedFrame();
  });
  on(video, 'loadeddata', () => checkPresentedFrame());

  /**
   * Compare the next frame the browser paints with the file's time for the
   * frame at the playhead, and stop using the file's frame times for this
   * clip if they disagree. Only a still picture is compared: during playback
   * or a seek the playhead and the painted frame are briefly apart.
   */
  function checkPresentedFrame(): void {
    const table = frameTable;
    const trimmed = trimmedTable;
    if (!table || !trimmed || typeof video.requestVideoFrameCallback !== 'function') return;
    try {
      video.requestVideoFrameCallback((_now, metadata) => {
        const mediaTime = metadata?.mediaTime;
        if (frameTable !== table || trimmedTable !== trimmed || typeof mediaTime !== 'number') return;
        if (!video.paused || video.seeking) return;
        chooseLayout(table, trimmed, mediaTime, video.currentTime);
      });
    } catch {
      // No presented-frame callbacks: the file's layout stands.
    }
  }

  /** Settle which layout the browser uses from the time it gave for the frame at `at`, if that tells. */
  function chooseLayout(table: FrameTimeline, trimmed: FrameTimeline, mediaTime: number, at: number): void {
    const fileStart = table.startOf(table.indexAt(at));
    // The cut frame itself: both layouts show a first frame from 0.
    if (fileStart < 0) return;
    const matchesFile = Math.abs(mediaTime - fileStart) <= FRAME_TIME_MATCH_SECONDS;
    const matchesTrimmed =
      Math.abs(mediaTime - trimmed.startOf(trimmed.indexAt(at))) <= FRAME_TIME_MATCH_SECONDS;
    // Only a time that fits exactly one layout settles it. Anything else
    // (a browser that reports some other time) is no evidence either way,
    // and the file's own layout stands.
    if (matchesFile === matchesTrimmed) return;
    trimmedTable = null;
    if (matchesTrimmed) {
      frameTable = trimmed;
      cutFrame = 'dropped';
      renderSettings();
    }
  }

  on(el.scrub, 'input', () => {
    scrubbing = true;
    if (asleep) void wake();
    scrubTo(Number(el.scrub.value));
  });
  on(el.scrub, 'change', () => {
    scrubbing = false;
    if (asleep) void wake();
    setTime(Number(el.scrub.value));
  });

  /**
   * Go to `target` unless it is the frame already on screen: a step past the
   * first or last frame. Seeking anyway changes nothing on most browsers, but
   * Chrome, sent into the last frame again, jumps the playhead to the very end
   * of the clip and reports the video ended.
   */
  function stepTo(line: FrameTimeline, target: number): void {
    if (!video.seeking && line.indexAt(target) === line.indexAt(video.currentTime)) {
      renderClock(video.currentTime);
      return;
    }
    setTime(target);
  }

  function skip(direction: -1 | 1): void {
    if (clipDuration() <= 0) return;
    const line = timeline();
    stepTo(line, stepFrames(line, video.currentTime, direction * skipFrames));
  }
  holdToRepeat(el.backSkip, () => skip(-1));
  holdToRepeat(el.fwdSkip, () => skip(1));
  for (const [button, frames] of [
    [el.skip3, 3],
    [el.skip6, 6],
  ] as const) {
    on(button, 'click', () => {
      skipFrames = frames;
      renderSkipUnit();
    });
  }
  function stepFrame(direction: -1 | 1): void {
    if (clipDuration() <= 0) return;
    const line = timeline();
    stepTo(line, stepFrames(line, video.currentTime, direction));
  }
  holdToRepeat(el.backFrame, () => stepFrame(-1));
  holdToRepeat(el.fwdFrame, () => stepFrame(1));

  /**
   * A tap steps once; holding keeps stepping until the finger lifts. The
   * first step happens on touch-down, so the button answers the instant it is
   * touched, and the click that follows is then ignored. A click with no
   * touch before it (a keyboard, or a tap that arrived while the picture was
   * asleep) steps the ordinary way: Safari only lets a page play, which the
   * wake-up needs, from the click, not from touch-down.
   */
  function holdToRepeat(button: HTMLButtonElement, step: () => void): void {
    let timer: unknown;
    let steppedOnPress = false;
    const stop = (): void => {
      timers.clearTimeout(timer);
      timer = undefined;
    };
    const repeat = (): void => {
      timer = timers.setTimeout(() => {
        if (!video.seeking) step();
        repeat();
      }, HOLD_REPEAT_MS);
    };
    on(button, 'pointerdown', (event) => {
      stop();
      steppedOnPress = false;
      if ((event as PointerEvent).button > 0) return;
      if (asleep || waking || clipDuration() <= 0) return;
      steppedOnPress = true;
      step();
      timer = timers.setTimeout(() => {
        if (!video.seeking) step();
        repeat();
      }, HOLD_DELAY_MS);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) on(button, type, stop);
    on(button, 'click', (event) => {
      // A click straight after the press that already stepped is the same tap.
      if (steppedOnPress && (event as MouseEvent).detail > 0) {
        steppedOnPress = false;
        return;
      }
      steppedOnPress = false;
      whenAwake(step);
    });
    // A long press would otherwise open iOS's text and image callouts.
    on(button, 'contextmenu', (event) => event.preventDefault());
    cleanups.push(stop);
  }

  /* Typing a frame number: tap the counter, type, then Go (or tap away). */

  /** True while the frame counter is swapped for the number field. */
  let jumping = false;

  on(el.frameCount, 'click', () => {
    if (clipDuration() <= 0) return;
    const line = timeline();
    el.frameJumpInput.value = String(line.indexAt(video.currentTime) + 1);
    el.frameJumpTotal.textContent = `/ ${line.count}`;
    jumping = true;
    el.frameJump.hidden = false;
    renderClock(video.currentTime);
    // Inside the tap, so iOS raises the number pad.
    el.frameJumpInput.focus();
    el.frameJumpInput.select();
  });

  /** Put the counter back, and go to the frame typed unless `cancel`. */
  function finishFrameJump(cancel: boolean): void {
    if (!jumping) return;
    jumping = false;
    el.frameJump.hidden = true;
    const typed = Number.parseInt(el.frameJumpInput.value, 10);
    renderClock(video.currentTime);
    if (cancel || !Number.isFinite(typed)) return;
    const line = timeline();
    const index = clamp(typed, 1, line.count) - 1;
    whenAwake(() => stepTo(line, line.centreOf(index)));
  }

  on(el.frameJump, 'submit', (event) => {
    event.preventDefault();
    finishFrameJump(false);
  });
  // Tapping away, or the keyboard's Done, goes there too: typing a number
  // and putting the keyboard away is the whole of the request.
  on(el.frameJumpInput, 'blur', () => finishFrameJump(false));
  on(el.frameJumpInput, 'keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape') finishFrameJump(true);
  });

  /** Where a one-finger touch on the video began, for swiping a frame at a time. */
  let videoSwipeFrom: { readonly x: number; readonly y: number } | null = null;
  const stage = el.video.parentElement ?? el.video;
  on(stage, 'touchstart', (event) => {
    videoSwipeFrom = singleTouch(event as TouchEvent);
  });
  on(stage, 'touchend', (event) => {
    const direction = swipeDirection(videoSwipeFrom, event as TouchEvent);
    videoSwipeFrom = null;
    // Swiping left brings the next frame in, like turning a page.
    if (direction !== 0) whenAwake(() => stepFrame(direction === 'left' ? 1 : -1));
  });

  on(el.playToggle, 'click', () => {
    try {
      if (video.paused) {
        const result: unknown = video.play();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch(() => toast('Playback blocked — scrub instead'));
        }
      } else {
        video.pause();
      }
    } catch {
      toast('Playback unavailable — use the scrubber');
    }
  });

  /* ---------------------------------------------------------------- */
  /* Progress overlay                                                  */
  /* ---------------------------------------------------------------- */

  function openOverlay(label: string): void {
    el.progressLabel.textContent = label;
    el.progressBar.style.width = '0%';
    el.progressDetail.textContent = '';
    el.overlay.hidden = false;
  }

  /** Seconds to a tenth, for run times: "26.4 s". */
  function formatSeconds(ms: number): string {
    return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
  }

  function setProgress(done: number, total: number, suffix = ''): void {
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    el.progressBar.style.width = `${pct}%`;
    el.progressDetail.textContent = `${done} of ${total}${suffix}`;
  }

  function closeOverlay(): void {
    el.overlay.hidden = true;
  }

  on(el.cancelBtn, 'click', () => {
    abort?.abort();
    el.progressLabel.textContent = 'Stopping…';
  });

  /* ---------------------------------------------------------------- */
  /* Capture                                                           */
  /* ---------------------------------------------------------------- */

  function makeRenderer(maxEdge: number, thumbEdge = 0) {
    return createCanvasRenderer({
      format: formatById(settings.formatId),
      quality: settings.quality,
      maxEdge,
      thumbEdge,
      ...(deps.createCanvas ? { createCanvas: deps.createCanvas } : {}),
      ...(settings.colour === 'p3' && wideColour ? { colourSpace: 'display-p3' as const } : {}),
    });
  }

  function toFrame(
    time: number,
    at: FramePosition,
    blob: Blob,
    width: number,
    height: number,
    signature: string,
    thumb: Blob | null,
  ): Frame {
    if (!savedAs.has(videoKey)) savedAs.set(videoKey, uniqueName(baseName, new Set(savedAs.values())));
    return {
      id: store.nextId(),
      time,
      frameTime: at.frameTime,
      frameIndex: at.frameIndex,
      frameCount: at.frameCount,
      blob,
      url: deps.createObjectURL(thumb ?? blob),
      width,
      height,
      ext: formatById(settings.formatId).ext,
      quality: settings.quality,
      colour: settings.colour,
      videoKey,
      source: baseName,
      signature,
    };
  }

  /** What a frame is saved as, whatever else is saved with it. */
  function exportNameFor(frame: Frame): string {
    return frameFileName({
      base: savedAs.get(frame.videoKey) ?? frame.source,
      frameIndex: frame.frameIndex,
      frameCount: frame.frameCount,
      time: frame.frameTime,
      ext: frame.ext,
    });
  }

  /** A run seeks the video itself; playback underneath would fight it for the playhead. */
  function pausePlayback(): void {
    try {
      if (!video.paused) video.pause();
    } catch {
      // Nothing was playing.
    }
  }

  async function acquireWake(): Promise<(() => void) | null> {
    try {
      return (await deps.keepAwake?.()) ?? null;
    } catch {
      return null;
    }
  }

  function isHidden(): boolean {
    return doc.visibilityState === 'hidden';
  }

  /** Resolves when the page is in the foreground again, or `signal` aborts. */
  function waitUntilVisible(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const check = (): void => {
        if (isHidden() && !signal.aborted) return;
        doc.removeEventListener('visibilitychange', check);
        signal.removeEventListener('abort', check);
        resolve();
      };
      doc.addEventListener('visibilitychange', check);
      signal.addEventListener('abort', check);
      check();
    });
  }

  /** Pieces of tracked work not finished yet. */
  let working = 0;

  function track(work: () => Promise<void>): Promise<void> {
    working += 1;
    const counted = async (): Promise<void> => {
      try {
        await work();
      } finally {
        working -= 1;
      }
    };
    busy = busy.then(counted, counted);
    return busy;
  }

  /** On to the next frame, or back to the first from the last, and wait for it to show. */
  async function moveOnFromGrabbed(): Promise<void> {
    const line = timeline();
    const index = line.indexAt(video.currentTime);
    const next = index + 1 < line.count ? index + 1 : 0;
    if (next === index) return;
    setTime(line.centreOf(next));
    toast(next === 0 ? 'Already grabbed — back to frame 1' : `Already grabbed — on to frame ${next + 1}`);
    await pictureSettled();
  }

  /** Resolves once any seek in progress has landed and its frame is on show. */
  async function pictureSettled(): Promise<void> {
    if (!video.seeking) return;
    try {
      await waitForEvent(video, ['seeked'], { timeoutMs: 2000, timers, label: 'the frame to show' });
      await waitForPresentedFrame(video, { timers });
    } catch {
      // Grab whatever is showing rather than nothing.
    }
  }

  /** What the current settings and the frame on screen would capture. */
  function currentGrab(): GrabIdentity {
    return { videoKey, frameTime: frameTimeAt(video.currentTime), signature: outputSignature(settings) };
  }

  /**
   * Grab the frame on screen, or, when it is already in the gallery (at any
   * output settings), move on to the next frame instead: there is never a
   * second copy of a frame. Past the last frame it goes back to the first.
   */
  async function grabCurrentFrame(): Promise<void> {
    // A grab right after a step or a move would otherwise draw whatever the
    // decoder had on show before the seek landed.
    await pictureSettled();
    if (!layoutAsked) await settleLayout();
    const candidate = currentGrab();
    if (store.findDuplicate(candidate)) {
      await moveOnFromGrabbed();
      return;
    }
    if (store.isFull) {
      toast(`Frame limit reached (${store.count}). Export or clear first.`);
      return;
    }

    const playhead = video.currentTime;
    const at = positionAt(timeline(), playhead);
    el.grabBtn.disabled = true;
    const renderer = makeRenderer(settings.maxEdge, THUMB_MAX_EDGE);
    try {
      const { blob, size, thumb } = await renderer.render(video);
      const added = store.add(
        toFrame(playhead, at, blob, size.width, size.height, candidate.signature, thumb),
      );
      toast(added ? `Grabbed ${formatTimecode(candidate.frameTime)}` : 'Frame limit reached');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not grab that frame');
    } finally {
      renderer.release?.();
      el.grabBtn.disabled = false;
    }
  }

  on(el.grabBtn, 'click', () => {
    // Started inside the tap, so Safari lets it play; a frozen picture would capture black.
    const awake = wake();
    void track(async () => {
      await awake;
      await grabCurrentFrame();
    });
  });

  on(el.rangeStartBtn, 'click', () => {
    // The frame on show, by its middle: a playhead the scrubber left exactly
    // on a frame's edge would otherwise read as the frame before it.
    settings.rangeStart = snapToFrame(timeline(), clamp(video.currentTime, 0, clipDuration()));
    if (settings.mode === 'every-frame') {
      // The end follows the start, so moving the start never leaves a range
      // too long to capture or a stale end from an earlier position.
      settings.rangeEnd = everyFrameEnd(settings.rangeStart);
    }
    renderSettings();
  });

  on(el.rangeEndBtn, 'click', () => {
    settings.rangeEnd = snapToFrame(timeline(), clamp(video.currentTime, 0, clipDuration()));
    if (enforceEveryFrameLimit()) toastLimited();
    renderSettings();
  });

  on(el.rangeReset, 'click', () => {
    settings.rangeStart = 0;
    settings.rangeEnd = 0;
    if (enforceEveryFrameLimit()) toastLimited();
    renderSettings();
  });

  /** Run the current plan. Resolves to what came of it, or to null when there was nothing to run or it broke. */
  async function runExtraction(): Promise<ExtractSummary | null> {
    if (!layoutAsked) await settleLayout();
    const plan = currentPlan();
    if (plan.times.length === 0) {
      toast('Nothing to extract');
      return null;
    }

    // Frames already in the gallery, at any output settings, are left out
    // before the run starts, which also saves the seek and the encode for
    // each: the gallery never holds two copies of a frame.
    const signature = outputSignature(settings);
    const line = timeline();
    const frameTimeOf = (time: number): number => Math.max(0, line.startOf(line.indexAt(time)));
    const alreadyInGallery: ScriptFrame[] = [];
    const times = plan.times.filter((time) => {
      const match = store.findDuplicate({ videoKey, frameTime: frameTimeOf(time), signature });
      if (match) alreadyInGallery.push(scriptFrame(match.frame));
      return match === null;
    });
    const { requested, truncated } = plan;
    const skipped = plan.times.length - times.length;
    if (times.length === 0) {
      toast(
        skipped === 1 ? 'That frame is already grabbed' : `All ${skipped} frames are already grabbed`,
      );
      return { added: [], alreadyInGallery, failed: [], cancelled: false, requested, truncated };
    }

    const pending: Frame[] = [];
    const onFrame = (captured: CapturedFrame): void => {
      pending.push(
        toFrame(
          captured.time,
          positionAt(line, captured.time),
          captured.blob,
          captured.size.width,
          captured.size.height,
          signature,
          captured.thumb,
        ),
      );
    };
    const renderer = makeRenderer(settings.maxEdge, THUMB_MAX_EDGE);
    return takeOver('Extracting frames…', times, renderer, onFrame, (result, elapsedMs) => {
      store.addMany(pending);

      const tookMs = elapsedMs();
      const took = formatSeconds(tookMs);
      const processed = result.frames.length + result.failures.length;
      // A no-break space keeps the number and its unit on one line on a narrow phone.
      const each = processed > 0 ? ` · ${Math.round(tookMs / processed)}\u00a0ms per frame` : '';
      el.lastRun.hidden = false;
      el.lastRun.textContent = result.cancelled
        ? `Last run: stopped after ${processed} frames, ${took}${each}`
        : `Last run: ${processed} frames in ${took}${each}`;

      const alreadyHad = skipped > 0 ? ` · ${skipped} already grabbed` : '';
      if (result.cancelled) {
        toast(`Stopped — kept ${result.frames.length} frames${alreadyHad}`);
      } else if (result.failures.length > 0) {
        toast(`Got ${result.frames.length}, skipped ${result.failures.length} in ${took}${alreadyHad}`);
      } else {
        toast(`Extracted ${result.frames.length} frames in ${took}${alreadyHad}`);
      }
      return {
        added: pending.filter((frame) => store.get(frame.id) !== undefined).map(scriptFrame),
        alreadyInGallery,
        failed: result.failures.map(({ time, message }) => ({ time, message })),
        cancelled: result.cancelled,
        requested,
        truncated,
      };
    });
  }

  /**
   * Go through `times` with the video, handing each frame to `renderer`: with
   * progress on the screen, the screen kept on, and the playhead put back at
   * the end. Resolves to what `finish` makes of the result while the progress
   * is still up, or to null, with a toast to say why, if the run breaks.
   */
  async function takeOver<R extends object, T>(
    label: string,
    times: readonly number[],
    renderer: FrameRenderer<R>,
    onFrame: (frame: CapturedFrame<R>) => void,
    finish: (result: ExtractResult<R>, elapsedMs: () => number) => T | Promise<T>,
  ): Promise<T | null> {
    pausePlayback();
    const resumeAt = video.currentTime;
    const run = new AbortController();
    abort = run;
    openOverlay(label);
    setProgress(0, times.length);
    el.autoBtn.disabled = true;
    // Timed from the progress sheet opening to the frames being in the
    // gallery, leaving out any time spent held in the background.
    const startedAt = now();
    let heldMs = 0;
    const elapsedMs = (): number => now() - startedAt - heldMs;
    let releaseWake = await acquireWake();

    try {
      const result = await extractFrames({
        video,
        times,
        renderer,
        signal: run.signal,
        timers,
        ...(deps.yieldToUi ? { yieldToUi: deps.yieldToUi } : {}),
        isSuspended: isHidden,
        isHeld: () => isHidden() || asleep,
        gate: async () => {
          if (!isHidden() && !asleep) return;
          const heldFrom = now();
          await waitUntilVisible(run.signal);
          await wakeForRun(run.signal);
          heldMs += now() - heldFrom;
          // The platform drops a wake lock when the page is hidden.
          releaseWake?.();
          releaseWake = await acquireWake();
        },
        onFrame,
        onProgress: (progress) => {
          setProgress(
            progress.completed,
            progress.total,
            `${progress.failed > 0 ? ` · ${progress.failed} skipped` : ''} · ${formatSeconds(elapsedMs())}`,
          );
        },
      });
      return await finish(result, elapsedMs);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Extraction failed');
      return null;
    } finally {
      renderer.release?.();
      releaseWake?.();
      abort = null;
      closeOverlay();
      el.autoBtn.disabled = false;
      // Put the playhead back where the user left it.
      try {
        await seekTo(video, resumeAt, { timers, timeoutMs: 2000 });
      } catch {
        // Not worth surfacing — the frames are already captured.
      }
      renderSettings();
    }
  }

  /**
   * Wake the picture before a run goes on after the page was away, so it
   * doesn't capture black frames. If Safari won't play without a tap, the run
   * waits for one: a tap anywhere starts the wake-up with a tap's permission.
   */
  async function wakeForRun(signal: AbortSignal): Promise<void> {
    await wake();
    while (asleep && !signal.aborted) {
      const label = el.progressLabel.textContent;
      el.progressLabel.textContent = 'Tap to carry on';
      await new Promise<void>((resolve) => {
        const done = (): void => {
          doc.removeEventListener('click', onTap, true);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const onTap = (): void => {
          void wake().then(done);
        };
        doc.addEventListener('click', onTap, true);
        signal.addEventListener('abort', done);
      });
      if (!signal.aborted) el.progressLabel.textContent = label;
    }
  }

  on(el.autoBtn, 'click', () => {
    const awake = wake();
    void track(async () => {
      await awake;
      await runExtraction();
    });
  });

  /* ---------------------------------------------------------------- */
  /* Gallery                                                           */
  /* ---------------------------------------------------------------- */

  interface TileParts {
    readonly item: HTMLLIElement;
    readonly tile: HTMLButtonElement;
    readonly check: HTMLElement;
    readonly saved: SVGElement;
    readonly label: string;
  }

  /** Tiles by frame id, kept across renders — see renderGallery. */
  const tiles = new Map<string, TileParts>();

  interface GroupHeader {
    readonly item: HTMLLIElement;
    readonly count: HTMLElement;
  }

  /** The name over each video's frames, by video, kept across renders like the tiles. */
  const headers = new Map<string, GroupHeader>();

  function buildHeader(frame: Frame): GroupHeader {
    const item = doc.createElement('li');
    item.className = 'gallery__group';
    const name = doc.createElement('h3');
    name.className = 'gallery__group-name';
    name.textContent = frame.source;
    const count = doc.createElement('span');
    count.className = 'gallery__group-count';
    item.append(name, count);
    return { item, count };
  }

  function buildViewIcon(): SVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'tile__view-icon');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', 'M9.5 2H14v4.5M14 2L9 7M6.5 14H2V9.5M2 14l5-5');
    svg.appendChild(path);
    return svg;
  }

  function buildTile(frame: Frame): TileParts {
    const item = doc.createElement('li');
    item.className = 'gallery__item';

    const tile = doc.createElement('button');
    tile.type = 'button';
    tile.className = 'tile';
    tile.dataset.id = frame.id;
    const label = `Frame at ${formatTimecode(frame.frameTime)}`;
    tile.setAttribute('aria-label', label);

    const img = doc.createElement('img');
    img.className = 'tile__img';
    img.src = frame.url;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';

    const time = doc.createElement('span');
    time.className = 'tile__time';
    time.textContent = formatTimecode(frame.frameTime);
    const saved = buildSavedIcon();
    time.appendChild(saved);

    const check = doc.createElement('span');
    check.className = 'tile__check';
    check.setAttribute('aria-hidden', 'true');

    tile.append(img, time, check);

    const view = doc.createElement('button');
    view.type = 'button';
    view.className = 'tile__view';
    view.dataset.view = frame.id;
    view.setAttribute('aria-label', `View frame at ${formatTimecode(frame.frameTime)}`);
    view.appendChild(buildViewIcon());

    item.append(tile, view);
    return { item, tile, check, saved, label };
  }

  /** A small arrow into a tray, beside the time of a frame that has been saved. */
  function buildSavedIcon(): SVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'tile__saved');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', 'M8 1.5v8.5M4.5 6.5 8 10l3.5-3.5M2 13.5h12');
    svg.appendChild(path);
    return svg;
  }

  /**
   * Tiles are built once per frame and then only updated and re-ordered.
   * Rebuilding the list on every change — every tap that selects a frame is
   * one — would make the browser load and decode every visible image again.
   */
  function renderGallery(frames: readonly Frame[]): void {
    el.gallerySection.hidden = frames.length === 0;
    el.galleryCount.textContent = String(frames.length);

    const selected = store.selectedCount;
    const unsaved = store.unsavedCount;
    const notSaved = unsaved === frames.length ? '' : ` · ${unsaved} not saved yet`;
    el.galleryHint.textContent =
      selected > 0
        ? `${selected} selected · ${formatBytes(store.totalBytes)} total${notSaved}`
        : `Tap a frame to select it, or its corner arrows to view it · ${formatBytes(store.totalBytes)} total${notSaved}`;
    el.deleteSelected.disabled = selected === 0;
    el.clearSelection.hidden = selected === 0;
    // Each select button takes its selection back off when tapped again.
    el.selectAll.textContent = store.allSelected ? 'Deselect all' : 'Select all';
    el.selectSaved.textContent = store.savedSelected ? 'Deselect saved' : 'Select saved';
    el.selectUnsaved.textContent = store.unsavedSelected ? 'Deselect unsaved' : 'Select unsaved';
    el.selectSaved.disabled = store.savedCount === 0;
    el.selectUnsaved.disabled = unsaved === 0;
    el.downloadLabel.textContent =
      selected > 0
        ? `Download ${selected} selected`
        : `Download all ${frames.length}`;

    // With frames from more than one video, each video's run starts with its name.
    const first = frames[0];
    const several = first !== undefined && frames.some((frame) => frame.videoKey !== first.videoKey);
    const perVideo = new Map<string, number>();
    for (const frame of frames) perVideo.set(frame.videoKey, (perVideo.get(frame.videoKey) ?? 0) + 1);
    const live = new Set<string>();
    const liveHeaders = new Set<string>();
    const items: HTMLLIElement[] = [];
    let previousVideo: string | null = null;
    for (const frame of frames) {
      if (several && frame.videoKey !== previousVideo) {
        let header = headers.get(frame.videoKey);
        if (!header) {
          header = buildHeader(frame);
          headers.set(frame.videoKey, header);
        }
        const count = perVideo.get(frame.videoKey) ?? 0;
        header.count.textContent = count === 1 ? '1 frame' : `${count} frames`;
        liveHeaders.add(frame.videoKey);
        items.push(header.item);
      }
      previousVideo = frame.videoKey;
      live.add(frame.id);
      let parts = tiles.get(frame.id);
      if (!parts) {
        parts = buildTile(frame);
        tiles.set(frame.id, parts);
      }
      const isSelected = store.isSelected(frame.id);
      parts.tile.classList.toggle('is-selected', isSelected);
      parts.tile.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      parts.check.textContent = isSelected ? '✓' : '';
      const isSaved = store.isSaved(frame.id);
      parts.saved.toggleAttribute('hidden', !isSaved);
      parts.tile.setAttribute('aria-label', isSaved ? `${parts.label}, saved` : parts.label);
      items.push(parts.item);
    }
    for (const id of [...tiles.keys()]) {
      if (!live.has(id)) tiles.delete(id);
    }
    for (const key of [...headers.keys()]) {
      if (!liveHeaders.has(key)) headers.delete(key);
    }

    const current = el.gallery.children;
    const unchanged =
      current.length === items.length && items.every((item, index) => current[index] === item);
    if (!unchanged) el.gallery.replaceChildren(...items);
  }

  on(el.gallery, 'click', (event) => {
    const target = event.target as HTMLElement | null;
    const view = target?.closest?.('.tile__view') as HTMLElement | null;
    if (view?.dataset?.view) {
      openViewer(view.dataset.view);
      return;
    }
    const tile = target?.closest?.('.tile') as HTMLElement | null;
    const id = tile?.dataset?.id;
    if (id) store.toggleSelection(id);
  });

  on(el.selectAll, 'click', () => {
    if (store.allSelected) store.clearSelection();
    else store.selectAll();
  });

  on(el.selectSaved, 'click', () => {
    if (store.savedSelected) store.clearSelection();
    else store.selectSaved();
  });

  on(el.selectUnsaved, 'click', () => {
    if (store.unsavedSelected) store.clearSelection();
    else store.selectUnsaved();
  });

  on(el.clearSelection, 'click', () => store.clearSelection());

  on(el.deleteSelected, 'click', () => {
    const ids = store.all.filter((frame) => store.isSelected(frame.id)).map((frame) => frame.id);
    offerUndo(store.take(ids));
  });

  /* ---------------------------------------------------------------- */
  /* Undo                                                              */
  /* ---------------------------------------------------------------- */

  /** Frames just deleted, held (with their thumbnails) until the chance to undo passes. */
  let undoable: { readonly frames: readonly Frame[]; readonly timer: unknown } | null = null;

  /** Offer the frames just taken out of the gallery back, for a few seconds. */
  function offerUndo(frames: readonly Frame[]): void {
    if (frames.length === 0) return;
    finishUndo();
    undoable = { frames, timer: timers.setTimeout(finishUndo, UNDO_MS) };
    el.undoText.textContent =
      frames.length === 1 ? `Deleted ${formatTimecode(frames[0]!.frameTime)}` : `Deleted ${frames.length} frames`;
    el.undoBar.hidden = false;
  }

  /** The chance to undo has passed: release what the deleted frames held. */
  function finishUndo(): void {
    const pending = undoable;
    undoable = null;
    el.undoBar.hidden = true;
    if (!pending) return;
    timers.clearTimeout(pending.timer);
    for (const frame of pending.frames) deps.revokeObjectURL(frame.url);
  }

  on(el.undoBtn, 'click', () => {
    const pending = undoable;
    if (!pending) return;
    undoable = null;
    el.undoBar.hidden = true;
    timers.clearTimeout(pending.timer);
    const restored = store.addMany(pending.frames);
    toast(restored === 1 ? 'Put back 1 frame' : `Put back ${restored} frames`);
  });

  /**
   * "Delete all frames" throws away frames that exist nowhere else, so with
   * more than one frame at stake it takes a second tap. The offer lapses on
   * its own and on any gallery change.
   */
  let clearArmed = false;
  let clearTimer: unknown;

  function disarmClear(): void {
    clearArmed = false;
    timers.clearTimeout(clearTimer);
    el.clearAll.textContent = 'Delete all frames';
  }

  on(el.clearAll, 'click', () => {
    if (store.count > 1 && !clearArmed) {
      clearArmed = true;
      el.clearAll.textContent = `Tap again to delete all ${store.count}`;
      clearTimer = timers.setTimeout(disarmClear, CLEAR_CONFIRM_MS);
      return;
    }
    disarmClear();
    offerUndo(store.take(store.all.map((frame) => frame.id)));
  });

  /* ---------------------------------------------------------------- */
  /* Viewer                                                            */
  /* ---------------------------------------------------------------- */

  /** The frame the viewer is showing; null while it is closed. */
  let viewerId: string | null = null;

  /** A frame's full-size image. Tiles only ever hold thumbnails. */
  interface ViewerPicture {
    readonly url: string;
    readonly img: HTMLImageElement;
    /** Loaded and decoded, so putting it on the page paints it at once. */
    ready: boolean;
  }

  /** By frame id: the picture on show, the one wanted, and the ones either side of it. */
  const pictures = new Map<string, ViewerPicture>();
  /** The image on the page: the last picture that was ready, or an empty one while the viewer is closed. */
  let viewerImg = el.viewerImg;

  /**
   * The full-size picture of a frame, loading and decoding away from the page
   * until it is ready. Giving the image on the page a new source instead would
   * leave it blank for as long as that takes, a black flash on every step.
   */
  function preparePicture(frame: Frame): ViewerPicture {
    const known = pictures.get(frame.id);
    if (known) return known;
    const img = doc.createElement('img');
    img.className = 'viewer__img';
    img.alt = '';
    // Painted together with the change that puts it on the page, never after it.
    img.decoding = 'sync';
    img.dataset.id = frame.id;
    const picture: ViewerPicture = { url: deps.createObjectURL(frame.blob), img, ready: false };
    pictures.set(frame.id, picture);
    img.src = picture.url;
    if (typeof img.decode !== 'function') {
      picture.ready = true;
      return picture;
    }
    // One that won't decode is shown all the same, rather than leaving the last frame up.
    const done = (): void => {
      picture.ready = true;
      if (pictures.get(frame.id) === picture && viewerId === frame.id) renderPicture();
    };
    img.decode().then(done, done);
    return picture;
  }

  /** Let go of every picture but these and the one on the page. */
  function releasePictures(keep: ReadonlySet<string> = new Set()): void {
    for (const [id, picture] of [...pictures]) {
      if (keep.has(id) || picture.img === viewerImg) continue;
      pictures.delete(id);
      picture.img.removeAttribute('src');
      deps.revokeObjectURL(picture.url);
    }
  }

  function putOnPage(img: HTMLImageElement): void {
    if (img === viewerImg) return;
    viewerImg.removeAttribute('id');
    img.id = 'viewer-img';
    viewerImg.replaceWith(img);
    viewerImg = img;
  }

  /**
   * Show the viewer's frame once its picture is ready; until then the last one
   * stays up. Then get the frames either side ready, so a step shows at once.
   */
  function renderPicture(): void {
    const shown = viewerFrame();
    if (!shown) return;
    const picture = preparePicture(shown.frame);
    const keep = new Set([shown.frame.id]);
    if (picture.ready) {
      putOnPage(picture.img);
      for (const beside of [shown.frames[shown.index + 1], shown.frames[shown.index - 1]]) {
        if (!beside || beside.width * beside.height > PRELOAD_MAX_PIXELS) continue;
        keep.add(beside.id);
        preparePicture(beside);
      }
    }
    releasePictures(keep);
  }

  function clearViewerImage(): void {
    const empty = doc.createElement('img');
    empty.className = 'viewer__img';
    empty.alt = '';
    putOnPage(empty);
    releasePictures();
  }

  function viewerFrame(): { frame: Frame; index: number; frames: readonly Frame[] } | null {
    if (viewerId === null) return null;
    const frames = store.all;
    const index = frames.findIndex((frame) => frame.id === viewerId);
    const frame = frames[index];
    return frame ? { frame, index, frames } : null;
  }

  function renderViewer(): void {
    if (viewerId === null) return;
    const shown = viewerFrame();
    if (!shown) {
      closeViewer();
      return;
    }
    const { frame, index, frames } = shown;

    renderPicture();

    el.viewerTitle.textContent = `${formatTimecode(frame.frameTime)} · frame ${frame.frameIndex + 1} / ${frame.frameCount}`;
    const saved = store.isSaved(frame.id) ? ' · saved' : '';
    el.viewerMeta.textContent =
      `${index + 1} of ${frames.length} in the gallery · ${frame.width}×${frame.height} · ` +
      `${frame.ext.toUpperCase()} · ${formatBytes(frame.blob.size)}${saved}`;
    el.viewerPrev.disabled = index === 0;
    el.viewerNext.disabled = index === frames.length - 1;
    const isSelected = store.isSelected(frame.id);
    el.viewerSelect.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    el.viewerSelect.textContent = isSelected ? 'Selected ✓' : 'Select';
    // A frame from an earlier video has no place on this one's timeline.
    el.viewerGoto.disabled = videoKey === '' || frame.videoKey !== videoKey;
  }

  function openViewer(id: string): void {
    viewerId = id;
    el.viewer.hidden = false;
    doc.body.classList.add('is-locked');
    renderViewer();
    if (viewerId !== null) el.viewerClose.focus();
  }

  function closeViewer(): void {
    const id = viewerId;
    viewerId = null;
    el.viewer.hidden = true;
    doc.body.classList.remove('is-locked');
    clearViewerImage();
    const opener = id === null ? null : tiles.get(id)?.item.querySelector<HTMLElement>('.tile__view');
    opener?.focus();
  }

  function stepViewer(direction: -1 | 1): void {
    const shown = viewerFrame();
    const next = shown?.frames[shown.index + direction];
    if (!next) return;
    viewerId = next.id;
    renderViewer();
  }

  on(el.viewerClose, 'click', closeViewer);
  on(el.viewerPrev, 'click', () => stepViewer(-1));
  on(el.viewerNext, 'click', () => stepViewer(1));

  on(el.viewerSelect, 'click', () => {
    if (viewerId !== null) store.toggleSelection(viewerId);
  });

  on(el.viewerDelete, 'click', () => {
    const shown = viewerFrame();
    if (!shown) return;
    const neighbour = shown.frames[shown.index + 1] ?? shown.frames[shown.index - 1];
    if (neighbour) viewerId = neighbour.id;
    else closeViewer();
    offerUndo(store.take([shown.frame.id]));
  });

  on(el.viewerGoto, 'click', () => {
    const shown = viewerFrame();
    if (!shown) return;
    closeViewer();
    pausePlayback();
    if (asleep) void wake();
    setTime(shown.frame.time);
    el.video.scrollIntoView?.({ block: 'center' });
  });

  on(el.viewerSave, 'click', () => {
    const shown = viewerFrame();
    if (shown) void track(() => exportFrames([shown.frame]));
  });

  on(doc, 'keydown', (event) => {
    // The save sheet opens over the viewer; keys are its own then.
    if (viewerId === null || saving) return;
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape') closeViewer();
    else if (key === 'ArrowLeft') stepViewer(-1);
    else if (key === 'ArrowRight') stepViewer(1);
  });

  /** Where a one-finger touch on the viewer's image began. */
  let swipeFrom: { readonly x: number; readonly y: number } | null = null;

  on(el.viewerStage, 'touchstart', (event) => {
    swipeFrom = singleTouch(event as TouchEvent);
  });

  on(el.viewerStage, 'touchend', (event) => {
    const direction = swipeDirection(swipeFrom, event as TouchEvent);
    swipeFrom = null;
    if (direction !== 0) stepViewer(direction === 'left' ? 1 : -1);
  });

  /** Where a touch started, when exactly one finger is down. */
  function singleTouch(event: TouchEvent): { x: number; y: number } | null {
    const touch = event.touches.length === 1 ? event.touches[0] : undefined;
    return touch ? { x: touch.clientX, y: touch.clientY } : null;
  }

  /**
   * Which way a finger swiped, if it was a swipe: long enough, and mostly
   * sideways. Zoomed in, a drag is the user panning, never a swipe.
   */
  function swipeDirection(
    from: { readonly x: number; readonly y: number } | null,
    event: TouchEvent,
  ): 'left' | 'right' | 0 {
    const touch = event.changedTouches[0];
    if (!from || !touch) return 0;
    if ((doc.defaultView?.visualViewport?.scale ?? 1) > 1.01) return 0;
    const dx = touch.clientX - from.x;
    const dy = touch.clientY - from.y;
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
    return dx < 0 ? 'left' : 'right';
  }

  cleanups.push(store.subscribe(renderGallery));
  cleanups.push(store.subscribe(renderViewer));
  cleanups.push(store.subscribe(disarmClear));
  // Room left in the gallery bounds a run, so the plan (and in every-frame
  // mode, the longest range) has to follow it.
  cleanups.push(store.subscribe(() => renderSettings()));

  /* ---------------------------------------------------------------- */
  /* Export                                                            */
  /* ---------------------------------------------------------------- */

  /** A frame on its way out of the app, under the name it is saved as. */
  interface ExportItem extends ShareCandidate {
    readonly id: string;
    readonly source: string;
    readonly frame: Frame;
  }

  async function exportFrames(frames: readonly Frame[] = store.exportSet): Promise<void> {
    if (frames.length === 0) {
      toast('No frames to download');
      return;
    }
    const items: ExportItem[] = frames.map((frame) => ({
      id: frame.id,
      source: frame.source,
      frame,
      blob: frame.blob,
      filename: exportNameFor(frame),
    }));

    // Try the OS share sheet first — on iOS this is what puts a single image
    // one tap from Photos, and a whole batch behind "Save N Images" instead of
    // landing silently in Files. Zipping would only get in the way here: a
    // .zip isn't something iOS recognises as saveable to Photos.
    if (deps.shareFiles) {
      const parts = shareParts(items, deps.maxShareBytes);
      // A browser takes no second share while one is pending: the sheet waits for it.
      if (sharing || (parts.length > 1 && (deps.canShareFiles?.(candidates(parts[0]!)) ?? true))) {
        openSaveSheet(parts);
        return;
      }
      if (parts.length === 1) {
        share(items, (outcome) => {
          if (outcome === 'shared') {
            toast(items.length === 1 ? 'Shared 1 frame' : `Shared ${items.length} frames`);
          } else if (outcome === 'unsupported') {
            void track(() => downloadItems(items));
          }
        });
        return;
      }
      // No share sheet: on to the download below.
    }
    await downloadItems(items);
  }

  function candidates(items: readonly ExportItem[]): ShareCandidate[] {
    return items.map(({ blob, filename }) => ({ blob, filename }));
  }

  /**
   * The share under way, if any, and when it began. It lasts until the phone
   * has finished with the files, which for Files on iOS can be minutes after
   * the user tapped Save there.
   */
  let sharing: { readonly done: Promise<void>; readonly since: number } | null = null;

  /**
   * Hand `items` to the share sheet, and call `then` once it is done with
   * them. Kept out of `track`, so grabbing, extracting and downloading carry on
   * while the phone is still saving.
   */
  function share(items: readonly ExportItem[], then: (outcome: ShareOutcome) => void): void {
    const settle = (outcome: ShareOutcome): void => {
      sharing = null;
      if (outcome === 'shared') store.markSaved(items.map((item) => item.id));
      then(outcome);
      renderSaveSheet();
    };
    const asked = deps.shareFiles?.(candidates(items)) ?? Promise.resolve('unsupported' as const);
    sharing = { since: now(), done: asked.then(settle, () => settle('unsupported')) };
    renderSaveSheet();
  }

  /** Save a lone frame as an image, or several as one ZIP file. */
  async function downloadItems(items: readonly ExportItem[]): Promise<void> {
    if (items.length === 1) {
      const only = items[0]!;
      deps.triggerDownload(only.blob, only.filename);
      store.markSaved([only.id]);
      toast('Saved 1 frame');
      return;
    }
    if (!fitsInOneZip(items)) {
      toast('Too big for one ZIP file (4 GB at most). Select fewer frames.');
      return;
    }

    abort = new AbortController();
    openOverlay('Packaging…');
    setProgress(0, items.length);
    el.downloadZip.disabled = true;

    try {
      const zip = new ZipWriter();
      const contents = zipContents(items);
      const yieldToUi = deps.yieldToUi ?? (() => new Promise<void>((r) => setTimeout(r, 0)));

      for (let index = 0; index < items.length; index += 1) {
        if (abort.signal.aborted) {
          toast('Download cancelled');
          return;
        }
        await zip.add(contents[index]!.name, contents[index]!.blob);
        setProgress(index + 1, items.length);
        // Reading a few hundred blobs back-to-back is what would otherwise
        // lock the screen; yielding keeps the cancel button alive.
        await yieldToUi();
      }
      for (const { name, blob: extra } of contents.slice(items.length)) await zip.add(name, extra);

      const blob = zip.finish();
      // Named after the video when every frame came from one; frames from
      // several videos get a neutral name rather than one of theirs.
      const sources = new Set(items.map((item) => item.source));
      deps.triggerDownload(blob, zipFileName(sources.size === 1 ? [...sources][0]! : 'GitFrame'));
      store.markSaved(items.map((item) => item.id));
      toast(`Saved ${items.length} frames · ${formatBytes(blob.size)}`);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not build the download');
    } finally {
      abort = null;
      closeOverlay();
      el.downloadZip.disabled = false;
    }
  }

  /** Everything that goes in the ZIP of these frames: the images, in order, then the manifest. */
  function zipContents(items: readonly ExportItem[]): Array<{ name: string; blob: Blob }> {
    const manifest = buildManifest(
      items.map(({ filename, frame }) => ({ file: filename, ...frameFacts(frame) })),
      clips,
    );
    return [
      ...items.map(({ filename, blob }) => ({ name: filename, blob })),
      { name: MANIFEST_NAME, blob: new Blob([manifestText(manifest)], { type: 'application/json' }) },
    ];
  }

  function fitsInOneZip(items: readonly ExportItem[]): boolean {
    return fitsInZip(zipContents(items).map(({ name, blob }) => ({ name, size: blob.size })));
  }

  /* An export too big for one share sheet: a part at a time, a tap for each,
     since a browser opens the share sheet only from a tap. */

  /** The parts being saved, and how many of them already are; null while the sheet is closed. */
  let saving: { readonly parts: readonly ExportItem[][]; done: number } | null = null;
  let waitTimer: unknown;

  function openSaveSheet(parts: readonly ExportItem[][]): void {
    saving = { parts, done: 0 };
    renderSaveSheet();
    // A message still up from before would sit on top of the sheet's buttons.
    el.toast.hidden = true;
    el.saveSheet.hidden = false;
    (sharing ? el.saveClose : el.savePart).focus();
  }

  function closeSaveSheet(): void {
    if (!saving) return;
    saving = null;
    timers.clearTimeout(waitTimer);
    el.saveSheet.hidden = true;
    (viewerId === null ? el.downloadZip : el.viewerSave).focus();
  }

  function renderSaveSheet(): void {
    if (!saving) return;
    const { parts, done } = saving;
    const all = parts.flat();
    const rest = parts.slice(done).flat();
    // A no-break space keeps the number and its noun on one line on a narrow phone.
    const count = (frames: number): string => `${frames}\u00a0${frames === 1 ? 'frame' : 'frames'}`;
    el.saveTitle.textContent = `Save ${count(all.length)}`;
    el.savePart.textContent =
      parts.length === 1
        ? `Save ${count(all.length)}`
        : `Save part ${done + 1} of ${parts.length} · ${count(parts[done]!.length)}`;
    el.savePart.disabled = sharing !== null;
    el.saveDetail.textContent = saveDetail(parts, done, count(rest.length));
    el.saveBar.style.width = `${Math.round((done / parts.length) * 100)}%`;
    el.saveTrack.classList.toggle('is-waiting', sharing !== null);
    el.saveZip.textContent =
      rest.length === 1 ? 'Download it instead' : done === 0 ? 'Save as one ZIP file' : 'Save the rest as a ZIP file';
    el.saveZip.hidden = rest.length > 1 && !fitsInOneZip(rest);
    renderWait();
  }

  function saveDetail(parts: readonly ExportItem[][], done: number, toGo: string): string {
    if (sharing) {
      return parts.length === 1
        ? 'Your phone is still saving the last frames. These can go next, or download them now.'
        : `Saving part ${done + 1} of ${parts.length}. Files can take a few minutes; one ZIP is quicker there.`;
    }
    if (parts.length === 1) return 'Ready to save.';
    if (done > 0) return `${done} of ${parts.length} parts saved · ${toGo} to go`;
    const bytes = parts.flat().reduce((sum, item) => sum + item.blob.size, 0);
    return (
      `${formatBytes(bytes)} is too much to share at once. For Photos, save it in ${parts.length} parts, ` +
      'one tap each. For Files, one ZIP is quicker.'
    );
  }

  /** How long the share has been going, counting up, so a slow one can't be taken for a frozen page. */
  function renderWait(): void {
    timers.clearTimeout(waitTimer);
    el.saveWait.hidden = !sharing;
    if (!sharing || !saving) return;
    const seconds = Math.floor((now() - sharing.since) / 1000);
    el.saveWait.textContent = `Waiting ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    waitTimer = timers.setTimeout(renderWait, 1000);
  }

  function saveNextPart(): void {
    const current = saving;
    if (!current || sharing) return;
    share(current.parts[current.done]!, (outcome) => {
      // Closed, or gone to a ZIP, while the phone was saving.
      if (saving !== current) return;
      if (outcome === 'unsupported') {
        closeSaveSheet();
        void track(() => downloadItems(current.parts.slice(current.done).flat()));
        return;
      }
      // Backed out of the share sheet: the same part is still on offer.
      if (outcome === 'shared') current.done += 1;
      if (current.done < current.parts.length) {
        renderSaveSheet();
        // Disabling the button dropped the keyboard's place.
        el.savePart.focus();
        return;
      }
      const total = current.parts.flat().length;
      closeSaveSheet();
      toast(total === 1 ? 'Shared 1 frame' : `Shared ${total} frames`);
    });
  }

  on(el.savePart, 'click', saveNextPart);
  on(el.saveZip, 'click', () => {
    if (!saving) return;
    const rest = saving.parts.slice(saving.done).flat();
    closeSaveSheet();
    void track(() => downloadItems(rest));
  });
  on(el.saveClose, 'click', closeSaveSheet);
  on(doc, 'keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape') closeSaveSheet();
  });
  cleanups.push(() => timers.clearTimeout(waitTimer));

  on(el.downloadZip, 'click', () => {
    void track(() => exportFrames());
  });

  /* ---------------------------------------------------------------- */
  /* Double taps and the view lock                                     */
  /* ---------------------------------------------------------------- */

  /**
   * The second tap of a double tap is cancelled, so the browser can't read the
   * pair as double-tap-to-zoom (touch-action in styles.css covers most of the
   * page, not all of it on iOS). Cancelling a touchend also cancels the click
   * it would end with, so that click is sent on by hand: the tap still does
   * what a tap does. Listeners on the document are passive unless told
   * otherwise, and a passive one can't cancel.
   */
  const taps = new TapTracker();
  const firstPoint = (list: TouchList | undefined): { x: number; y: number } | undefined => {
    const touch = list?.[0];
    return touch ? { x: touch.clientX, y: touch.clientY } : undefined;
  };
  on(
    doc,
    'touchstart',
    (event) => {
      const touch = event as TouchEvent;
      taps.start(touch.touches?.length ?? 0, firstPoint(touch.changedTouches), now());
    },
    { capture: true, passive: true },
  );
  on(
    doc,
    'touchend',
    (event) => {
      const touch = event as TouchEvent;
      const double = taps.end(touch.touches?.length ?? 0, firstPoint(touch.changedTouches), now());
      if (!double || event.defaultPrevented || !event.cancelable) return;
      const target = event.target as Element | null;
      if (!target || typeof target.closest !== 'function' || target.closest(KEEPS_ITS_TOUCH)) return;
      event.preventDefault();
      if (target.closest('button')?.matches(':disabled')) return;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, detail: 1 }));
    },
    { passive: false },
  );

  /**
   * The lock under the video: while it is on, the page neither scrolls nor
   * zooms. styles.css sets touch-action: none and overflow: hidden on the page;
   * these cancel what that leaves through. Kept for the session only.
   */
  let viewLocked = false;
  const cancel = (event: Event): void => {
    if (event.cancelable) event.preventDefault();
  };
  const lockListeners: ReadonlyArray<readonly [string, (event: Event) => void]> = [
    [
      'touchmove',
      (event) => {
        const target = event.target as Element | null;
        // One finger on the scrubber or the quality slider drags the slider.
        const onSlider = typeof target?.closest === 'function' && target.closest('input[type="range"]') !== null;
        if (onSlider && ((event as TouchEvent).touches?.length ?? 0) < 2) return;
        cancel(event);
      },
    ],
    // Safari's pinch.
    ['gesturestart', cancel],
    ['gesturechange', cancel],
    // A trackpad pinch arrives as a wheel event with ctrlKey set.
    [
      'wheel',
      (event) => {
        if ((event as WheelEvent).ctrlKey) cancel(event);
      },
    ],
  ];

  function setViewLock(locked: boolean): void {
    viewLocked = locked;
    for (const [type, handler] of lockListeners) {
      if (locked) doc.addEventListener(type, handler, { passive: false });
      else doc.removeEventListener(type, handler);
    }
    doc.documentElement.classList.toggle('is-view-locked', locked);
    el.viewLock.setAttribute('aria-pressed', locked ? 'true' : 'false');
  }

  on(el.viewLock, 'click', () => {
    setViewLock(!viewLocked);
    toast(viewLocked ? 'View locked — no scrolling or zooming' : 'View unlocked');
  });
  cleanups.push(() => setViewLock(false));

  /* ---------------------------------------------------------------- */
  /* Scripts: window.gitframe                                          */
  /* ---------------------------------------------------------------- */

  function clipFacts(file: File): ClipFacts {
    return {
      id: videoKey,
      name: file.name,
      bytes: file.size,
      duration: clipDuration(),
      width: video.videoWidth,
      height: video.videoHeight,
      fps: settings.fps,
      fpsSource: fpsSource === 'file' || fpsSource === 'user' ? fpsSource : 'assumed',
      variableRate: fpsVaries,
      frameCount: timeline().count,
      cutFrame: fpsSource === 'file' ? cutFrame : null,
      codec: codec?.name ?? null,
      codecId: codec?.id ?? null,
    };
  }

  function scriptFrame(frame: Frame): ScriptFrame {
    return { id: frame.id, ...frameFacts(frame) };
  }

  function isLoaded(): boolean {
    return source !== null && source.hasMetadata && source.hasTiming;
  }

  /** The video being loaded got further, or failed: let whoever waits on it look again. */
  function loadProgressed(): void {
    if (!isLoaded() && loadFailure === null) return;
    const waiters = loadWaiters;
    loadWaiters = [];
    for (const waiter of waiters) waiter();
  }

  /** Resolves with the facts of the loaded video, once there is one that can be extracted from. */
  async function whenLoaded(): Promise<ClipFacts> {
    while (!isLoaded()) {
      if (loadFailure !== null) throw new Error(loadFailure);
      if (!source) throw new Error('No video loaded: put a file in #file-input first');
      await new Promise<void>((resolve) => loadWaiters.push(resolve));
    }
    if (trimmedTable && !layoutAsked) await track(settleLayout);
    // Another video can have been picked during that wait.
    return source && isLoaded() ? clipFacts(source.file) : whenLoaded();
  }

  /**
   * Find out now which layout the browser uses, where the clip has two and no
   * step or scrub has settled it yet: a capture before that would get every
   * frame's number, time and file name from the wrong one. The first frame fits
   * both, so this looks at a middle one, at a time well inside a frame of
   * either layout: the middle of a frame in one can be the edge between two in
   * the other. Asked once per clip.
   */
  async function settleLayout(): Promise<void> {
    const table = frameTable;
    const trimmed = trimmedTable;
    if (!table || !trimmed || typeof video.requestVideoFrameCallback !== 'function') return;
    layoutAsked = true;
    pausePlayback();
    const resumeAt = video.currentTime;
    const middle = Math.floor(table.count / 2);
    const [from, to] = [table.startOf(middle), table.startOf(middle + 1)];
    const edge = trimmed.startOf(trimmed.indexAt(from) + 1);
    const target = edge - from > to - edge ? (from + edge) / 2 : (edge + to) / 2;
    let painted: number | null = null;
    let watching = true;
    // Listening from before the seek: the frame can be painted before `seeked`.
    const watch = (): void => {
      video.requestVideoFrameCallback!((_now, metadata) => {
        if (!watching) return;
        painted = metadata?.mediaTime ?? painted;
        watch();
      });
    };
    try {
      watch();
      await seekTo(video, target, { timers });
      if (painted !== null && frameTable === table && trimmedTable === trimmed) {
        chooseLayout(table, trimmed, painted, target);
      }
      await seekTo(video, resumeAt, { timers });
    } catch {
      // No evidence: the file's layout stands.
    } finally {
      watching = false;
    }
  }

  function getSettings(): ScriptSettings {
    const line = timeline();
    return {
      format: settings.formatId,
      quality: Math.round(settings.quality * 100),
      maxEdge: settings.maxEdge,
      colour: settings.colour,
      mode: settings.mode,
      interval: settings.intervalSeconds,
      count: settings.frameCount,
      fps: settings.fps,
      // 0 is the start of the clip, even where its first frame shows later than that.
      start: settings.rangeStart === 0 ? 0 : frameTimeAt(settings.rangeStart),
      end: settings.rangeEnd > 0 ? Math.max(0, line.startOf(indexBefore(line, settings.rangeEnd))) : null,
    };
  }

  /** The range `changes` asks for as the app holds it, or what is wrong with it. */
  function rangeFrom(changes: Partial<ScriptSettings>): { start: number; end: number } | string {
    if (!isLoaded()) return 'start and end need a loaded video: await ready() first';
    const duration = clipDuration();
    for (const name of ['start', 'end'] as const) {
      const value = changes[name];
      if (value && value > duration) return `${name} must be within the clip (${duration} s), not ${value}`;
    }
    const newRate = changes.fps !== undefined && changes.fps !== settings.fps;
    const line = newRate ? gridTimeline(changes.fps!, duration) : timeline();
    const start =
      changes.start === undefined ? settings.rangeStart : changes.start === 0 ? 0 : snapToFrame(line, changes.start);
    // As when the start is set by hand: an end that followed the old start is stale.
    const follows = (changes.mode ?? settings.mode) === 'every-frame' && changes.end === undefined;
    const end =
      changes.end === undefined ? (follows ? 0 : settings.rangeEnd) : changes.end === null ? 0 : snapToFrame(line, changes.end);
    if (end > 0 && start >= end) return 'start must be before end';
    return { start, end };
  }

  function setSettings(changes: Partial<ScriptSettings>): ScriptSettings {
    if (working > 0) throw new Error('Settings cannot change during a run: await it first');
    const problems = settingsProblems(changes);
    if (problems.length === 0) {
      if (changes.colour === 'p3' && !wideColour) problems.push('colour p3 is not supported by this browser');
      const range = 'start' in changes || 'end' in changes ? rangeFrom(changes) : null;
      if (typeof range === 'string') problems.push(range);
      else if (problems.length === 0) {
        Object.assign(settings, toAppSettings(changes));
        if (changes.fps !== undefined) writeFps(changes.fps);
        if (range) {
          settings.rangeStart = range.start;
          settings.rangeEnd = range.end;
        }
        // Also shortens a range too long for every-frame mode.
        renderSettings();
      }
    }
    if (problems.length > 0) throw new TypeError(`Invalid settings: ${problems.join('; ')}`);
    return getSettings();
  }

  async function extract(): Promise<ExtractSummary> {
    await whenLoaded();
    let summary: ExtractSummary | null = null;
    let refusal: string | null = null;
    await track(async () => {
      if (!isRangeValid()) refusal = 'Start must be before end';
      else if (store.isFull) refusal = `Frame limit reached (${store.count})`;
      else {
        await wake();
        summary = await runExtraction();
      }
    });
    // A run that broke has said why in the toast.
    if (!summary) throw new Error(refusal ?? el.toast.textContent ?? 'Extraction failed');
    return summary;
  }

  async function contactSheet(options: SheetOptions = {}): Promise<ContactSheet> {
    const problems = sheetProblems(options);
    if (problems.length > 0) throw new TypeError(`Invalid options: ${problems.join('; ')}`);
    await whenLoaded();
    let sheet: ContactSheet | null = null;
    let refusal: string | null = null;
    await track(async () => {
      try {
        await wake();
        sheet = await makeSheet(options);
      } catch (error) {
        refusal = (error as Error).message;
      }
    });
    if (!sheet) throw new Error(refusal ?? el.toast.textContent ?? 'The contact sheet failed');
    return sheet;
  }

  async function makeSheet({ count = DEFAULT_SHEET_FRAMES, start = 0, end = null, maxEdge }: SheetOptions): Promise<ContactSheet | null> {
    const range = rangeFrom({ start, end, mode: 'count' });
    if (typeof range === 'string') throw new Error(range);
    const line = timeline();
    const { times } = buildPlan({
      mode: 'count',
      duration: clipDuration(),
      ...range,
      count,
      timeline: line,
      maxFrames: count,
    });
    const frames = times.map((time) => {
      const { frameIndex, frameTime } = positionAt(line, time);
      return { frameIndex, frameNumber: frameIndex + 1, startTime: frameTime };
    });
    const layout = layoutSheet(frames, { width: video.videoWidth, height: video.videoHeight }, maxEdge);
    const renderer = createSheetRenderer(layout, times, deps.createCanvas);
    return takeOver('Making a contact sheet…', times, renderer, () => {}, async (result) => {
      if (result.cancelled) throw new Error('The contact sheet was cancelled');
      const blob = await renderer.toBlob();
      return {
        base64: await toBase64(blob),
        mime: blob.type,
        width: layout.width,
        height: layout.height,
        frames,
        failed: result.failures.map(({ time, message }) => ({ ...frames[times.indexOf(time)]!, message })),
      };
    });
  }

  function frameById(id: string): Frame {
    const frame = store.get(id);
    if (!frame) throw new Error(`No frame ${id} in the gallery`);
    return frame;
  }

  const script: ScriptApi = Object.freeze({
    version: 2,
    ready: whenLoaded,
    getClip: () => (source && isLoaded() ? clipFacts(source.file) : null),
    getSettings,
    setSettings,
    extract,
    getFrames: () => store.all.map(scriptFrame),
    getFrame: async (id: string) => {
      const frame = frameById(id);
      return { ...scriptFrame(frame), base64: await toBase64(frame.blob) };
    },
    getBlob: (id: string) => frameById(id).blob,
    contactSheet,
  });

  /* ---------------------------------------------------------------- */
  /* Init                                                              */
  /* ---------------------------------------------------------------- */

  setViewLock(false);
  renderSettings();
  renderGallery(store.all);

  return {
    store,
    settings,
    script,
    async whenIdle(): Promise<void> {
      await busy;
      await sharing?.done;
      // A share the browser refused goes on as a download.
      await busy;
    },
    destroy(): void {
      abort?.abort();
      timers.clearTimeout(toastTimer);
      timers.clearTimeout(clearTimer);
      clearViewerImage();
      releaseSource();
      finishUndo();
      store.clear();
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
    },
  };
}
