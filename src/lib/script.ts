/**
 * What a script sees of the app: `window.gitframe`, the URL parameters that
 * set the starting settings, and the manifest in every ZIP. All three use the
 * names and units defined here. No DOM; `app/ui.ts` connects it to the page.
 */

import { IMAGE_FORMATS, MAX_QUALITY, MIN_QUALITY } from './format.ts';
import { SIZE_PRESETS } from './scale.ts';
import { MAX_SHEET_FRAMES } from './sheet.ts';
import {
  type ColourMode,
  type ExtractMode,
  MAX_FRAME_COUNT,
  MAX_INTERVAL_SECONDS,
  MIN_FRAME_COUNT,
  MIN_INTERVAL_SECONDS,
  type Settings,
} from './settings.ts';
import type { Frame } from './store.ts';
import { MAX_FPS, MIN_FPS } from './time.ts';

/** The settings as a script reads and writes them. */
export interface ScriptSettings {
  /** `png`, `jpeg` or `webp`. */
  readonly format: string;
  /** Whole percent, as the slider shows it. PNG ignores it. */
  readonly quality: number;
  /** Longest edge in pixels, one of the sizes the app offers; 0 keeps the original size. */
  readonly maxEdge: number;
  readonly colour: ColourMode;
  readonly mode: ExtractMode;
  /** Seconds between frames, for `interval` mode. */
  readonly interval: number;
  /** Frames in total, for `count` mode. */
  readonly count: number;
  /** Setting this stops the app using the frame times stored in the file. */
  readonly fps: number;
  /** When the first frame of the range starts, in seconds. */
  readonly start: number;
  /** When the last frame of the range starts (that frame is included), or null for the end of the clip. */
  readonly end: number | null;
}

/** What is known about a video. */
export interface ClipFacts {
  /** Matches `clip` on each frame. */
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
  readonly duration: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  /** `file`: stored in the file. `user`: typed or set. `assumed`: the file stores none, so frame numbers are estimates. */
  readonly fpsSource: 'file' | 'user' | 'assumed';
  /** The frames are unevenly spaced, and `fps` is an average. */
  readonly variableRate: boolean;
  readonly frameCount: number;
  /**
   * For a clip trimmed part-way into a frame: whether that cut frame is
   * counted as the first (Safari) or left out (Chromium and ffmpeg), which
   * makes every later frame's number one lower. Null for any other clip.
   */
  readonly cutFrame: 'counted' | 'dropped' | null;
  /** What the picture is compressed with, such as "HEVC" or "H.264", or null where the file doesn't say. */
  readonly codec: string | null;
  /** The same as the file writes it, with profile and level: `hvc1.2.4.L123.b0`, or `V_VP9` in a WebM. */
  readonly codecId: string | null;
}

/** What is known about a captured frame, without its bytes. */
export interface FrameFacts {
  /** The `id` of the clip it came from. */
  readonly clip: string;
  /** From 0. */
  readonly frameIndex: number;
  /** From 1: the number in the app's labels and in file names. */
  readonly frameNumber: number;
  /** Frames in the clip, as counted when this one was captured. */
  readonly frameCount: number;
  /** When the frame starts showing, in seconds: the time in the app's labels and file names. */
  readonly startTime: number;
  /** Where the video was sought to for the capture: inside the frame, normally its middle. */
  readonly captureTime: number;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly format: string;
  readonly mime: string;
  /** Percent, or null for a lossless format. */
  readonly quality: number | null;
  readonly colour: ColourMode;
}

/** A frame in the gallery, by the id `getFrame` and `getBlob` take. */
export interface ScriptFrame extends FrameFacts {
  readonly id: string;
}

export interface ScriptFrameData extends ScriptFrame {
  /** The image file, base64-encoded so it survives the trip out of the page. */
  readonly base64: string;
}

export interface ExtractSummary {
  /** Frames this run put in the gallery. */
  readonly added: readonly ScriptFrame[];
  /** Frames asked for that the gallery already had, at whatever settings they were captured with. */
  readonly alreadyInGallery: readonly ScriptFrame[];
  readonly failed: ReadonlyArray<{ readonly time: number; readonly message: string }>;
  /** Stopped part-way with the Stop button. */
  readonly cancelled: boolean;
  /** Captures the settings asked for, before the limit on one run. */
  readonly requested: number;
  /** The limit applied, and the captures were spread evenly over the range instead. */
  readonly truncated: boolean;
}

/** A frame on a contact sheet. */
export interface SheetFrame {
  /** From 0. */
  readonly frameIndex: number;
  /** From 1: the number written under it. */
  readonly frameNumber: number;
  /** When it starts showing, in seconds: the time written under it. */
  readonly startTime: number;
}

export interface SheetOptions {
  /** Frames on the sheet, spread evenly over the range: 1 to 100, and 24 if not given. */
  readonly count?: number;
  /** As in the settings, whose own range is not used. */
  readonly start?: number;
  readonly end?: number | null;
  /** The sheet's longest edge in pixels, 1568 if not given. */
  readonly maxEdge?: number;
}

/** One image with a grid of small frames, each marked with its number and time. */
export interface ContactSheet {
  /** A JPEG, base64-encoded. */
  readonly base64: string;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  /** Left to right and top to bottom. */
  readonly frames: readonly SheetFrame[];
  /** The ones whose place on the sheet is empty. */
  readonly failed: readonly FailedFrame[];
}

export interface FailedFrame extends SheetFrame {
  readonly message: string;
}

/** `window.gitframe`. */
export interface ScriptApi {
  /** Goes up when something here changes incompatibly. */
  readonly version: 2;
  /** Resolves once the video put in `#file-input` can be used; rejects if there is none or it won't play. */
  ready(): Promise<ClipFacts>;
  /** The loaded video, or null until it is ready. */
  getClip(): ClipFacts | null;
  getSettings(): ScriptSettings;
  /** Change some settings, on screen too. Throws, changing nothing, if any of them is invalid. */
  setSettings(changes: Partial<ScriptSettings>): ScriptSettings;
  /** The same run as the Extract button. */
  extract(): Promise<ExtractSummary>;
  /** Every frame in the gallery, in export order. */
  getFrames(): readonly ScriptFrame[];
  getFrame(id: string): Promise<ScriptFrameData>;
  getBlob(id: string): Blob;
  /** Skim the clip in one image. Changes nothing in the gallery or the settings. */
  contactSheet(options?: SheetOptions): Promise<ContactSheet>;
}

/* ---------------------------------------------------------------- */
/* Settings                                                          */
/* ---------------------------------------------------------------- */

const FORMATS = IMAGE_FORMATS.map((format) => format.id);
const EDGES: readonly number[] = SIZE_PRESETS.map((preset) => preset.value);
const COLOURS: readonly ColourMode[] = ['srgb', 'p3'];
const MODES: readonly ExtractMode[] = ['interval', 'count', 'every-frame'];
const MIN_PERCENT = MIN_QUALITY * 100;
const MAX_PERCENT = MAX_QUALITY * 100;

/** Says what is wrong with a value, or returns null when it is fine. */
type Check = (value: unknown) => string | null;
type Checks = Readonly<Record<string, Check>>;

const oneOf =
  (allowed: readonly unknown[]): Check =>
  (value) =>
    allowed.includes(value) ? null : `must be one of ${allowed.join(', ')}`;

const numberIn =
  (min: number, max: number, whole = false): Check =>
  (value) =>
    typeof value === 'number' && value >= min && value <= max && (!whole || Number.isInteger(value))
      ? null
      : `must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}`;

const time: Check = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? null : 'must be a time in seconds';

const SETTING_CHECKS: Readonly<Record<keyof ScriptSettings, Check>> = {
  format: oneOf(FORMATS),
  quality: numberIn(MIN_PERCENT, MAX_PERCENT, true),
  maxEdge: oneOf(EDGES),
  colour: oneOf(COLOURS),
  mode: oneOf(MODES),
  interval: numberIn(MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS),
  count: numberIn(MIN_FRAME_COUNT, MAX_FRAME_COUNT, true),
  fps: numberIn(MIN_FPS, MAX_FPS),
  start: time,
  end: (value) => (value === null ? null : time(value)),
};

const SHEET_CHECKS: Readonly<Record<keyof SheetOptions, Check>> = {
  count: numberIn(1, MAX_SHEET_FRAMES, true),
  start: SETTING_CHECKS.start,
  end: SETTING_CHECKS.end,
  maxEdge: numberIn(200, 4096, true),
};

function describe(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : String(value);
}

/** Everything wrong with `values`, which `checks` lists the names of; `noun` is what one of them is called. */
function problemsWith(values: unknown, checks: Checks, noun: string): string[] {
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    return [`${noun}s must be an object`];
  }
  const problems: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (!Object.hasOwn(checks, name)) {
      problems.push(`${name} is not ${noun === 'option' ? 'an' : 'a'} ${noun}; the ${noun}s are ${Object.keys(checks).join(', ')}`);
      continue;
    }
    const problem = checks[name]!(value);
    if (problem) problems.push(`${name} ${problem}, not ${describe(value)}`);
  }
  return problems;
}

/** Everything wrong with `changes` as settings, on their own: whether a time is in the clip is for the app to say. */
export const settingsProblems = (changes: unknown): string[] => problemsWith(changes, SETTING_CHECKS, 'setting');

/** The same for the options of a contact sheet. */
export const sheetProblems = (options: unknown): string[] => problemsWith(options, SHEET_CHECKS, 'option');

/** Checked settings in the app's own terms. The frame rate and the range depend on the clip, so they are not here. */
export function toAppSettings(changes: Partial<ScriptSettings>): Partial<Settings> {
  return {
    ...(changes.format === undefined ? {} : { formatId: changes.format }),
    ...(changes.quality === undefined ? {} : { quality: changes.quality / 100 }),
    ...(changes.maxEdge === undefined ? {} : { maxEdge: changes.maxEdge }),
    ...(changes.colour === undefined ? {} : { colour: changes.colour }),
    ...(changes.mode === undefined ? {} : { mode: changes.mode }),
    ...(changes.interval === undefined ? {} : { intervalSeconds: changes.interval }),
    ...(changes.count === undefined ? {} : { frameCount: changes.count }),
  };
}

/** Settings a link can start the app with. The rate and the range belong to a clip, and loading one resets them. */
const LINK_SETTINGS = ['format', 'quality', 'maxEdge', 'colour', 'mode', 'interval', 'count'] as const;
const NUMERIC: ReadonlySet<string> = new Set(['quality', 'maxEdge', 'interval', 'count']);

/**
 * Starting settings from a page's query string. A value that isn't valid is
 * left at its default and reported, so a mistyped link still opens the app.
 * Parameters that aren't settings are nobody's business here.
 */
export function settingsFromQuery(search: string): { settings: Partial<Settings>; problems: string[] } {
  const params = new URLSearchParams(search);
  const problems: string[] = [];
  const valid: Record<string, unknown> = {};
  for (const name of LINK_SETTINGS) {
    const text = params.get(name);
    if (text === null) continue;
    // An empty value would otherwise read as 0, which is a real size.
    const value = NUMERIC.has(name) && text.trim() !== '' ? Number(text) : text;
    const found = settingsProblems({ [name]: value });
    if (found.length === 0) valid[name] = value;
    problems.push(...found);
  }
  return { settings: toAppSettings(valid as Partial<ScriptSettings>), problems };
}

/* ---------------------------------------------------------------- */
/* Frames and the manifest                                           */
/* ---------------------------------------------------------------- */

export function frameFacts(frame: Frame): FrameFacts {
  // What the browser encoded, which is PNG where it can't write the format asked for.
  const format =
    IMAGE_FORMATS.find((each) => each.mime === frame.blob.type) ??
    IMAGE_FORMATS.find((each) => each.ext === frame.ext);
  return {
    clip: frame.videoKey,
    frameIndex: frame.frameIndex,
    frameNumber: frame.frameIndex + 1,
    frameCount: frame.frameCount,
    startTime: frame.frameTime,
    captureTime: frame.time,
    width: frame.width,
    height: frame.height,
    bytes: frame.blob.size,
    format: format?.id ?? frame.ext,
    mime: format?.mime ?? frame.blob.type,
    quality: format?.lossy ? Math.round(frame.quality * 100) : null,
    colour: frame.colour,
  };
}

export const MANIFEST_NAME = 'manifest.json';

export interface ManifestFile extends FrameFacts {
  /** The image file's name. */
  readonly file: string;
}

/**
 * What saved frames are described by, in a ZIP and in a folder the
 * command-line tool writes: the clips they came from, and for each image file
 * what is known about the frame in it.
 */
export interface Manifest {
  readonly generator: 'GitFrame';
  readonly version: 2;
  readonly clips: readonly ClipFacts[];
  readonly files: readonly ManifestFile[];
}

/** The manifest of `files`, with the clips among `clips` that they came from. */
export function buildManifest(files: readonly ManifestFile[], clips: ReadonlyMap<string, ClipFacts>): Manifest {
  const used = new Set(files.map((file) => file.clip));
  return { generator: 'GitFrame', version: 2, clips: [...used].flatMap((id) => clips.get(id) ?? []), files };
}

export function manifestText(manifest: Manifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Bytes per `btoa` call: few enough to spread as arguments, and a multiple of 3 so the pieces join up. */
const BASE64_CHUNK = 3 * 8192;

export async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK) {
    text += btoa(String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK)));
  }
  return text;
}
