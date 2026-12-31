/** Opening a video file: what is known about it, and where its frames are. */

import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { readCodec } from '../lib/codec.ts';
import { videoKeyFor } from '../lib/dedupe.ts';
import { readFrameTiming } from '../lib/mp4.ts';
import type { ClipFacts } from '../lib/script.ts';
import { type FrameTimeline, tableTimeline } from '../lib/time.ts';
import { run } from './ffmpeg.ts';

/** Where a frame is in the file, as ffmpeg finds it. */
export interface FramePosition {
  /** Its timestamp, in ticks of `Clip.tick`. */
  readonly pts: number;
  /** The file's own timestamp, with the edit list left out of it: how the cut frame is reached. */
  readonly raw: boolean;
}

/** How a video's colours are stored, in ffmpeg's words; "unknown" where the file doesn't say. */
export interface Colours {
  readonly matrix: string;
  readonly transfer: string;
  readonly primaries: string;
  readonly range: string;
}

export interface Clip {
  /** Absolute. */
  readonly path: string;
  readonly facts: ClipFacts;
  readonly timeline: FrameTimeline;
  /** Seconds per tick of the video's timestamps. */
  readonly tick: number;
  readonly colours: Colours;
  positionOf(index: number): FramePosition;
}

interface Stream {
  readonly codec_name?: string;
  readonly width: number;
  readonly height: number;
  readonly sample_aspect_ratio?: string;
  readonly time_base: string;
  readonly avg_frame_rate?: string;
  readonly color_space?: string;
  readonly color_transfer?: string;
  readonly color_primaries?: string;
  readonly color_range?: string;
  readonly side_data_list?: ReadonlyArray<{ readonly rotation?: number }>;
}

interface Probe {
  readonly streams?: readonly Stream[];
  readonly packets?: ReadonlyArray<{ readonly pts?: number; readonly duration?: number; readonly flags?: string }>;
  readonly format?: { readonly duration?: string };
}

/** The first video stream that isn't a cover picture. */
export const VIDEO_STREAM = 'V:0';

async function probe(path: string, ...entries: string[]): Promise<Probe> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', VIDEO_STREAM, ...entries, '-of', 'json', `file:${path}`,
  ]);
  return JSON.parse(stdout.toString()) as Probe;
}

function ratio(text: string | undefined): number {
  const [over = Number.NaN, under = 1] = (text ?? '').split(/[:/]/).map(Number);
  return over / under;
}

/** The size a player shows the video at: turned upright, with square pixels. */
function displaySize(stream: Stream): { width: number; height: number } {
  let { width, height } = stream;
  const aspect = ratio(stream.sample_aspect_ratio);
  // Whichever side has to grow does, as in a browser.
  if (aspect > 1) width = Math.round(width * aspect);
  else if (aspect > 0) height = Math.round(height / aspect);
  const rotation = stream.side_data_list?.find((each) => each.rotation !== undefined)?.rotation ?? 0;
  return Math.abs(rotation) % 180 === 90 ? { width: height, height: width } : { width, height };
}

/** Frames whose durations differ from the average by more than this many ticks are unevenly spaced, not just rounded. */
const ROUNDING_TICKS = 1.5;

interface Frames {
  readonly timeline: FrameTimeline;
  readonly fps: number;
  readonly variableRate: boolean;
  readonly cutFrame: ClipFacts['cutFrame'];
  positionOf(index: number): FramePosition;
}

/**
 * The frames as the file lists them, which is what the app goes by for MP4 and
 * QuickTime. Null for a file whose list it can't read.
 */
async function framesFromFile(file: Blob, tick: number, cutFrame: 'counted' | 'dropped'): Promise<Frames | null> {
  const timing = await readFrameTiming(file);
  if (!timing?.starts) return null;
  const { starts, end = 0, trimmed, mediaOffset = 0 } = timing;
  const ticks = (seconds: number): number => Math.round(seconds / tick);
  const rate = { fps: timing.fps, variableRate: !timing.constant };
  if (trimmed && cutFrame === 'counted') {
    return {
      ...rate,
      timeline: tableTimeline(starts, end),
      cutFrame,
      // ffmpeg leaves the cut frame out, and every other one is one further on.
      positionOf: (index) =>
        index === 0
          ? { pts: ticks(starts[0]! + mediaOffset), raw: true }
          : { pts: ticks(trimmed.starts[index - 1]!), raw: false },
    };
  }
  const layout = trimmed ?? { starts, end };
  return {
    ...rate,
    timeline: tableTimeline(layout.starts, layout.end),
    cutFrame: trimmed ? 'dropped' : null,
    positionOf: (index) => ({ pts: ticks(layout.starts[index]!), raw: false }),
  };
}

/** The frames as ffprobe finds them, for the files the app can only assume a frame rate for. */
async function framesFromPackets(path: string, stream: Stream, tick: number): Promise<Frames> {
  const { packets = [] } = await probe(path, '-show_entries', 'packet=pts,duration,flags');
  // A packet marked D is decoded for the sake of others and not shown.
  const shown = packets.filter((packet) => packet.pts !== undefined && !packet.flags?.includes('D'));
  const pts = [...new Set(shown.map((packet) => packet.pts!))].sort((a, b) => a - b);
  if (pts.length === 0) throw new Error('No frames found in the video');
  const last = shown.find((packet) => packet.pts === pts.at(-1));
  const span = pts.at(-1)! - pts[0]!;
  const average = pts.length > 1 ? span / (pts.length - 1) : (last?.duration ?? 1);
  const listed = ratio(stream.avg_frame_rate);
  return {
    timeline: tableTimeline(pts.map((each) => each * tick), (pts.at(-1)! + (last?.duration || average)) * tick),
    fps: listed > 0 && Number.isFinite(listed) ? listed : 1 / (average * tick),
    variableRate: pts.some((each, i) => i > 0 && Math.abs(each - pts[i - 1]! - average) > ROUNDING_TICKS),
    cutFrame: null,
    positionOf: (index) => ({ pts: pts[index]!, raw: false }),
  };
}

/**
 * Open a video. `cutFrame` picks the numbering for a clip trimmed part-way
 * into a frame: `dropped` leaves that frame out, as ffmpeg and Chromium do, and
 * `counted` makes it the first, as Safari does.
 */
export async function openClip(path: string, cutFrame: 'counted' | 'dropped' = 'dropped'): Promise<Clip> {
  const absolute = resolve(path);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isFile()) throw new Error(`No such file: ${path}`);
  const [file, { streams, format }] = await Promise.all([
    openAsBlob(absolute),
    probe(absolute, '-show_streams', '-show_entries', 'format=duration'),
  ]);
  const stream = streams?.[0];
  if (!stream) throw new Error(`No video in ${path}`);

  const tick = ratio(stream.time_base);
  const [codec, listed] = await Promise.all([readCodec(file), framesFromFile(file, tick, cutFrame)]);
  const { timeline, fps, variableRate, cutFrame: cut, positionOf } = listed ?? (await framesFromPackets(absolute, stream, tick));
  const name = basename(absolute);
  return {
    path: absolute,
    timeline,
    tick,
    positionOf,
    colours: {
      matrix: stream.color_space ?? 'unknown',
      transfer: stream.color_transfer ?? 'unknown',
      primaries: stream.color_primaries ?? 'unknown',
      range: stream.color_range ?? 'unknown',
    },
    facts: {
      id: videoKeyFor({ name, size: info.size }),
      name,
      bytes: info.size,
      duration: Number(format?.duration ?? timeline.startOf(timeline.count - 1)),
      ...displaySize(stream),
      fps,
      fpsSource: 'file',
      variableRate,
      frameCount: timeline.count,
      cutFrame: cut,
      codec: codec?.name ?? stream.codec_name ?? null,
      codecId: codec?.id ?? null,
    },
  };
}
