/** Works out which timestamps a batch extraction should capture. */

import { type FrameTimeline, clamp, gridTimeline, indexBefore, isUsableTime } from './time.ts';

export type PlanMode = 'interval' | 'count' | 'every-frame';

/** Hard ceiling on a single run, so a long clip can't exhaust phone memory. */
export const MAX_PLAN_FRAMES = 300;

export interface PlanInput {
  readonly mode: PlanMode;
  readonly duration: number;
  /** Optional in/out points; defaults to the whole clip. */
  readonly start?: number;
  readonly end?: number;
  /** Seconds between captures, for `interval` mode. */
  readonly intervalSeconds?: number;
  /** Total captures spread evenly, for `count` mode. */
  readonly count?: number;
  /** Frame rate for an evenly spaced timeline, used when `timeline` is not given. */
  readonly fps?: number;
  /** Where the clip's frames are; defaults to one frame every 1/fps from 0. */
  readonly timeline?: FrameTimeline;
  readonly maxFrames?: number;
}

export interface Plan {
  readonly times: readonly number[];
  /** True when the plan was cut short by `maxFrames`. */
  readonly truncated: boolean;
  /** How many captures the request would have produced uncapped. */
  readonly requested: number;
}

const EMPTY: Plan = { times: [], truncated: false, requested: 0 };

function resolveRange(input: PlanInput): { start: number; end: number } | null {
  if (!isUsableTime(input.duration) || input.duration <= 0) return null;
  const duration = input.duration;
  const start = clamp(isUsableTime(input.start) ? input.start : 0, 0, duration);
  const rawEnd = isUsableTime(input.end) && input.end > 0 ? input.end : duration;
  const end = clamp(rawEnd, 0, duration);
  if (end <= start) return null;
  return { start, end };
}

/**
 * The frames from the one on show at `start` to the last one on show before
 * `end`, inclusive. A range set by tapping "start" and "end" while looking at
 * two frames therefore holds both of them.
 */
export function framesInRange(
  timeline: FrameTimeline,
  start: number,
  end: number,
): { first: number; last: number } {
  const first = timeline.indexAt(start);
  return { first, last: Math.max(first, indexBefore(timeline, end)) };
}

/**
 * Build the ordered list of capture timestamps.
 *
 * Every timestamp is the centre of the frame it falls in. A time on the
 * boundary between two frames shows either one depending on rounding, so a
 * run started from a frame the user stepped to (which is itself a centre)
 * would otherwise put every capture of an every-frame run on a boundary.
 *
 * Every mode is capped at `maxFrames`; when the cap bites, the captures are
 * spread evenly across the whole range rather than stopping part-way through,
 * so the user still gets coverage of the entire clip.
 */
export function buildPlan(input: PlanInput): Plan {
  const range = resolveRange(input);
  if (!range) return EMPTY;

  const { start, end } = range;
  const span = end - start;
  const timeline = input.timeline ?? gridTimeline(input.fps ?? Number.NaN, input.duration);
  const cap = Number.isFinite(input.maxFrames) && (input.maxFrames ?? 0) > 0
    ? Math.floor(input.maxFrames as number)
    : MAX_PLAN_FRAMES;
  const { first, last } = framesInRange(timeline, start, end);

  /** Frame indices for evenly spread positions; adjacent repeats are dropped. */
  const fromPositions = (positions: readonly number[]): number[] => {
    const indices: number[] = [];
    for (const position of positions) {
      const index = clamp(timeline.indexAt(position), first, last);
      if (indices.at(-1) !== index) indices.push(index);
    }
    return indices;
  };

  let indices: number[];
  let requested: number;

  if (input.mode === 'every-frame') {
    requested = last - first + 1;
    const total = Math.min(requested, cap);
    indices = [];
    for (let i = 0; i < total; i += 1) indices.push(first + Math.floor((i * requested) / total));
  } else {
    let step: number;
    if (input.mode === 'count') {
      const count = Math.floor(input.count ?? 0);
      if (count <= 0) return EMPTY;
      requested = count;
      step = span / count;
    } else {
      const interval = input.intervalSeconds ?? 0;
      if (!Number.isFinite(interval) || interval <= 0) return EMPTY;
      requested = Math.max(1, Math.ceil(span / interval - 1e-9));
      step = interval;
    }
    const total = Math.min(requested, cap);
    const effectiveStep = total < requested ? span / total : step;
    const positions: number[] = [];
    for (let i = 0; i < total; i += 1) positions.push(start + i * effectiveStep);
    indices = fromPositions(positions);
  }

  return {
    times: indices.map((index) => timeline.centreOf(index)),
    truncated: Math.min(requested, cap) < requested,
    requested,
  };
}

/** One-line summary of a plan for the confirmation sheet. */
export function describePlan(plan: Plan): string {
  if (plan.times.length === 0) return 'Nothing to extract';
  const noun = plan.times.length === 1 ? 'frame' : 'frames';
  if (plan.truncated) {
    return `${plan.times.length} ${noun} (capped from ${plan.requested}, spread evenly)`;
  }
  return `${plan.times.length} ${noun}`;
}
