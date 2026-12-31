/** Which frames a command is about, from what was asked for. */

import { buildPlan } from '../lib/plan.ts';
import { snapToFrame } from '../lib/time.ts';
import type { Clip } from './clip.ts';

/** Something wrong with what was asked for, rather than with the video or the machine. */
export class UsageError extends Error {}

/**
 * The frames wanted: one of `frames`, `times`, `interval`, `count` or
 * `everyFrame`. The last three go over the range from `start` to `end`, and a
 * range on its own means every frame in it.
 */
export interface Selection {
  /** Numbers as the app shows them, from 1, and ranges of them: `1,54,100-120`. */
  readonly frames?: string;
  /** Seconds or timecodes, for the frame on show at each: `1.5,0:02.500`. */
  readonly times?: string;
  /** Seconds between frames. */
  readonly interval?: number;
  /** Frames in total, spread evenly. */
  readonly count?: number;
  readonly everyFrame?: boolean;
  /** Seconds or a timecode. */
  readonly start?: string;
  /** Seconds or a timecode; the frame on show then is included. */
  readonly end?: string;
}

/** Seconds from `12.5`, `0:12.5` or `1:02:03.456`. */
export function parseTime(text: string): number {
  const match = /^(?:(?:(\d+):)?(\d{1,2}):)?(\d+(?:\.\d+)?|\.\d+)$/.exec(text.trim());
  if (!match) throw new UsageError(`"${text}" is not a time: use seconds (12.5) or a timecode (0:12.500)`);
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3]);
}

const list = (text: string): string[] => text.split(',').map((part) => part.trim()).filter((part) => part !== '');

function byNumber(text: string, frameCount: number): number[] {
  return list(text).flatMap((part) => {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw new UsageError(`"${part}" is not a frame number or a range like 100-120`);
    const first = Number(match[1]);
    const last = Number(match[2] ?? first);
    if (first < 1 || last < first || last > frameCount) {
      throw new UsageError(`There is no frame ${part}: the clip's frames are 1 to ${frameCount}`);
    }
    return Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  });
}

function byTime(text: string, { timeline, facts }: Clip): number[] {
  return list(text).map((part) => {
    const time = parseTime(part);
    if (time > facts.duration) throw new UsageError(`${part} is past the end of the clip (${facts.duration} s)`);
    return timeline.indexAt(time);
  });
}

/** Frames spread over a range, chosen as the app would with the same settings, but however many there are. */
function byRange({ interval, count, start, end }: Selection, { timeline, facts }: Clip): number[] {
  const from = start === undefined ? 0 : parseTime(start);
  const to = end === undefined ? facts.duration : parseTime(end);
  for (const [name, time] of [['start', from], ['end', to]] as const) {
    if (time > facts.duration) throw new UsageError(`The ${name} is past the end of the clip (${facts.duration} s)`);
  }
  if (from > to) throw new UsageError('The start has to be before the end');
  if (interval !== undefined && !(interval > 0)) throw new UsageError('The interval has to be more than 0 seconds');
  if (count !== undefined && !(Number.isInteger(count) && count > 0)) throw new UsageError('The count has to be a whole number, 1 or more');
  const first = snapToFrame(timeline, from);
  const last = snapToFrame(timeline, to);
  if (first === last) return [timeline.indexAt(first)];
  const { times } = buildPlan({
    mode: interval !== undefined ? 'interval' : count !== undefined ? 'count' : 'every-frame',
    // Past the last frame's start, whatever the file says its length is.
    duration: Math.max(facts.duration, last),
    start: from === 0 ? 0 : first,
    ...(end === undefined ? {} : { end: last }),
    ...(interval === undefined ? {} : { intervalSeconds: interval }),
    ...(count === undefined ? {} : { count }),
    timeline,
    maxFrames: Number.MAX_SAFE_INTEGER,
  });
  return times.map((time) => timeline.indexAt(time));
}

/** The frames asked for, from 0, in order and each once. */
export function pickFrames(clip: Clip, selection: Selection): number[] {
  const { frames, times, interval, count, everyFrame, start, end } = selection;
  const ways = Object.entries({ frames, times, interval, count, everyFrame: everyFrame || undefined }).filter(
    ([, value]) => value !== undefined,
  );
  if (ways.length > 1) throw new UsageError(`Ask for frames one way at a time, not by ${ways.map(([name]) => name).join(' and ')}`);
  const inRange = start !== undefined || end !== undefined;
  if (ways.length === 0 && !inRange) {
    throw new UsageError('Say which frames: by frames, times, count or interval, a range from start to end, or everyFrame');
  }
  if ((frames !== undefined || times !== undefined) && inRange) throw new UsageError('A start and an end go with count, interval or everyFrame');

  const picked =
    frames !== undefined ? byNumber(frames, clip.facts.frameCount) : times !== undefined ? byTime(times, clip) : byRange(selection, clip);
  if (picked.length === 0) throw new UsageError('No frames asked for');
  return [...new Set(picked)].sort((a, b) => a - b);
}
