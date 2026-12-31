import { describe, expect, it } from 'vitest';

import {
  DEFAULT_FORMAT_ID,
  DEFAULT_QUALITY,
  IMAGE_FORMATS,
  formatBytes,
  formatById,
  qualityFor,
} from '../src/lib/format.ts';
import {
  frameFileName,
  sanitizeBaseName,
  uniqueName,
  zipFileName,
} from '../src/lib/naming.ts';
import { MAX_PLAN_FRAMES, buildPlan, describePlan, framesInRange } from '../src/lib/plan.ts';
import { DEFAULT_MAX_EDGE, SIZE_PRESETS, estimateFrameBytes, fitToMaxEdge } from '../src/lib/scale.ts';
import {
  DEFAULT_SETTINGS,
  MAX_FRAME_COUNT,
  createSettings,
  normalizeSettings,
} from '../src/lib/settings.ts';
import { DOUBLE_TAP_MS, DOUBLE_TAP_REACH_PX, TAP_SLOP_PX, TapTracker } from '../src/lib/taps.ts';
import {
  DEFAULT_FPS,
  MAX_FPS,
  clamp,
  STANDARD_FPS,
  formatFps,
  formatShortDuration,
  formatTimecode,
  frameDuration,
  frameIndexAt,
  gridTimeline,
  indexBefore,
  isUsableTime,
  normalizeFps,
  snapToFrame,
  stepByFrames,
  stepFrames,
  stepStandardFps,
  stepWholeFps,
  tableTimeline,
  timeForFrame,
  timecodeSlug,
} from '../src/lib/time.ts';

describe('time', () => {
  it('steps whole frame rates, landing on the whole number first from a fractional one', () => {
    expect(stepWholeFps(30, 1)).toBe(31);
    expect(stepWholeFps(30, -1)).toBe(29);
    expect(stepWholeFps(30000 / 1001, 1)).toBe(30);
    expect(stepWholeFps(30000 / 1001, -1)).toBe(29);
    expect(stepWholeFps(1.55, 1)).toBe(2);
    expect(stepWholeFps(1.55, -1)).toBe(1);
    expect(stepWholeFps(1, -1)).toBe(1);
    expect(stepWholeFps(240, 1)).toBe(240);
  });

  it('moves through the standard rates in order and stops at either end', () => {
    const ntsc = 30000 / 1001;
    expect(stepStandardFps(ntsc, 1)).toBe(30);
    expect(stepStandardFps(ntsc, -1)).toBe(25);
    // A typed 29.97 counts as the NTSC rate, not as something just below it.
    expect(stepStandardFps(29.97, 1)).toBe(30);
    expect(stepStandardFps(29.97, -1)).toBe(25);
    // From a rate that isn't standard, to the nearest standard one each way.
    expect(stepStandardFps(40, 1)).toBe(50);
    expect(stepStandardFps(40, -1)).toBe(30);
    expect(stepStandardFps(STANDARD_FPS[0]!, -1)).toBe(STANDARD_FPS[0]);
    expect(stepStandardFps(240, 1)).toBe(240);
    // Walking up visits every standard rate exactly once.
    const seen = [STANDARD_FPS[0]!];
    while (seen.length < 20 && stepStandardFps(seen.at(-1)!, 1) !== seen.at(-1)) seen.push(stepStandardFps(seen.at(-1)!, 1));
    expect(seen).toEqual([...STANDARD_FPS]);
  });

  it('shows frame rates the way they are usually written', () => {
    expect(formatFps(24000 / 1001)).toBe('23.976');
    expect(formatFps(30000 / 1001)).toBe('29.97');
    expect(formatFps(60)).toBe('60');
    expect(formatFps(0)).toBe(String(DEFAULT_FPS));
  });

  it('clamps into range and treats NaN as the floor', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-3, 0, 10)).toBe(0);
    expect(clamp(42, 0, 10)).toBe(10);
    expect(clamp(Number.NaN, 2, 10)).toBe(2);
  });

  it('recognises usable times', () => {
    expect(isUsableTime(0)).toBe(true);
    expect(isUsableTime(1.5)).toBe(true);
    expect(isUsableTime(-1)).toBe(false);
    expect(isUsableTime(Number.NaN)).toBe(false);
    expect(isUsableTime(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isUsableTime('4')).toBe(false);
    expect(isUsableTime(undefined)).toBe(false);
  });

  it('formats timecodes, widening past an hour', () => {
    expect(formatTimecode(0)).toBe('0:00.000');
    expect(formatTimecode(9.5)).toBe('0:09.500');
    expect(formatTimecode(75.25)).toBe('1:15.250');
    expect(formatTimecode(3725.5)).toBe('1:02:05.500');
    expect(formatTimecode(Number.NaN)).toBe('0:00.000');
  });

  it('formats short durations', () => {
    expect(formatShortDuration(0)).toBe('0:00');
    expect(formatShortDuration(65)).toBe('1:05');
    expect(formatShortDuration(3725)).toBe('1:02:05');
    expect(formatShortDuration(-4)).toBe('0:00');
  });

  it('builds file-safe timecode slugs', () => {
    expect(timecodeSlug(0)).toBe('00h00m00s000');
    expect(timecodeSlug(3725.5)).toBe('01h02m05s500');
    expect(timecodeSlug(Number.NaN)).toBe('00h00m00s000');
  });

  it('normalises frame rates', () => {
    expect(normalizeFps(24)).toBe(24);
    expect(normalizeFps('29.97')).toBeCloseTo(29.97);
    expect(normalizeFps(0)).toBe(DEFAULT_FPS);
    expect(normalizeFps(-5)).toBe(DEFAULT_FPS);
    expect(normalizeFps('nonsense')).toBe(DEFAULT_FPS);
    expect(normalizeFps(null, 12)).toBe(12);
    expect(normalizeFps(9999)).toBe(MAX_FPS);
    expect(normalizeFps(0.1)).toBe(1);
  });

  it('converts between times and frame indices', () => {
    expect(frameDuration(25)).toBeCloseTo(0.04);
    expect(frameIndexAt(1, 30)).toBe(30);
    expect(frameIndexAt(0, 30)).toBe(0);
    expect(frameIndexAt(Number.NaN, 30)).toBe(0);
    expect(timeForFrame(0, 30)).toBeCloseTo(1 / 60);
    expect(timeForFrame(-4, 30)).toBeCloseTo(1 / 60);
    expect(timeForFrame(2, 10)).toBeCloseTo(0.25);
  });

  it('steps whole frames, landing on frame centres inside the clip', () => {
    // 1 s at 25 fps is frame 25; its neighbours' centres are 26.5 and 24.5 frames in.
    expect(stepByFrames(1, 1, 25, 10)).toBeCloseTo(1.06);
    expect(stepByFrames(1, -1, 25, 10)).toBeCloseTo(0.98);
    expect(stepByFrames(0, -5, 25, 10)).toBeCloseTo(0.02);
    // The last of 250 frames is centred at 9.98.
    expect(stepByFrames(9.99, 10, 25, 10)).toBeCloseTo(9.98);
    expect(stepByFrames(Number.NaN, 1, 25, 10)).toBeCloseTo(0.06);
    // A zero-length clip has nowhere to step to.
    expect(stepByFrames(0, 1, 25, 0)).toBe(0);
    expect(stepByFrames(0, 1, 25, Number.NaN)).toBe(0);
    // A clip shorter than one frame is centred in the part that exists.
    expect(stepByFrames(0, 1, 25, 0.01)).toBeCloseTo(0.005, 9);
    // So is a last frame the clip's end cuts short: 10.01 s at 25 fps ends 10 ms into frame 250.
    expect(stepByFrames(9.99, 5, 25, 10.01)).toBeCloseTo(10.005, 9);
  });

  it('never lands on a frame boundary, at NTSC rates included', () => {
    const fps = 30000 / 1001;
    let t = 0;
    for (let i = 1; i <= 300; i += 1) {
      t = stepByFrames(t, 1, fps, 100);
      // Exactly half a frame past the start of frame i.
      expect(t * fps - i).toBeCloseTo(0.5, 6);
    }
    for (let i = 299; i >= 0; i -= 1) {
      t = stepByFrames(t, -1, fps, 100);
      expect(t * fps - i).toBeCloseTo(0.5, 6);
    }
  });

  it('lays frames out every 1/fps on a grid', () => {
    const grid = gridTimeline(30, 2);
    expect(grid.count).toBe(60);
    expect(grid.indexAt(1)).toBe(30);
    expect(grid.indexAt(-1)).toBe(0);
    expect(grid.indexAt(99)).toBe(59);
    expect(grid.startOf(30)).toBeCloseTo(1, 9);
    expect(grid.centreOf(30)).toBeCloseTo(30.5 / 30, 9);
    // An unknown duration still gives one frame to stand on.
    expect(gridTimeline(30, Number.NaN).count).toBe(1);
    expect(gridTimeline(30, Number.NaN).centreOf(0)).toBeCloseTo(1 / 60, 9);
  });

  it('lays frames out at the times a file records for them', () => {
    // A screen recording: three quick frames, a half-second hold, then two more.
    const table = tableTimeline([0, 0.02, 0.04, 0.54, 0.56], 0.58);
    expect(table.count).toBe(5);
    expect(table.indexAt(0.3)).toBe(2);
    expect(table.indexAt(0.54)).toBe(3);
    expect(table.indexAt(5)).toBe(4);
    expect(table.indexAt(Number.NaN)).toBe(0);
    // The hold is one frame: stepping off it reaches the next real frame.
    expect(stepFrames(table, 0.05, 1)).toBeCloseTo(0.55, 9);
    expect(stepFrames(table, 0.55, -1)).toBeCloseTo(0.29, 9);
    expect(table.centreOf(4)).toBeCloseTo(0.57, 9);
    expect(table.centreOf(99)).toBeCloseTo(0.57, 9);
  });

  it('takes the frame before a video track that starts late, and the part of a first frame cut by the edit', () => {
    // The video starts 50 ms in, behind the audio; before it, frame 0 is on show.
    const late = tableTimeline([0.05, 0.0833, 0.1167], 0.15);
    expect(late.indexAt(0)).toBe(0);
    expect(stepFrames(late, 0, 1)).toBeCloseTo((0.0833 + 0.1167) / 2, 9);
    // A first frame starting before 0 is centred in what remains of it.
    const cut = tableTimeline([-0.01, 0.03], 0.07);
    expect(cut.centreOf(0)).toBeCloseTo(0.015, 9);
  });

  it('ends a range on the frame before a boundary, and on the frame itself inside it', () => {
    const grid = gridTimeline(30, 10);
    expect(indexBefore(grid, 1)).toBe(29);
    expect(indexBefore(grid, 1 + 0.5 / 30)).toBe(30);
    expect(indexBefore(grid, 0)).toBe(0);
  });

  it('snaps a time to the centre of the frame on show', () => {
    expect(snapToFrame(gridTimeline(30, 10), 1)).toBeCloseTo(30.5 / 30, 9);
    expect(snapToFrame(gridTimeline(30000 / 1001, 10), 1)).toBeCloseTo(29.5 / (30000 / 1001), 9);
  });

  it('steps from wherever the scrubber left the playhead to the neighbouring frame', () => {
    // 0.99 s at 30 fps is inside frame 29; forward is frame 30, back is 28.
    expect(stepByFrames(0.99, 1, 30, 10)).toBeCloseTo(30.5 / 30, 6);
    expect(stepByFrames(0.99, -1, 30, 10)).toBeCloseTo(28.5 / 30, 6);
  });
});

describe('format', () => {
  it('looks formats up and falls back to the default', () => {
    expect(formatById('png').mime).toBe('image/png');
    expect(formatById('webp').ext).toBe('webp');
    expect(formatById('bogus').id).toBe(DEFAULT_FORMAT_ID);
    expect(formatById(null).id).toBe(DEFAULT_FORMAT_ID);
    expect(formatById(undefined).id).toBe(DEFAULT_FORMAT_ID);
  });

  it('exposes exactly one lossless format', () => {
    expect(IMAGE_FORMATS.filter((f) => !f.lossy)).toHaveLength(1);
  });

  it('only applies quality to lossy formats', () => {
    expect(qualityFor(formatById('png'), 0.5)).toBeUndefined();
    expect(qualityFor(formatById('jpeg'), 0.5)).toBe(0.5);
    expect(qualityFor(formatById('jpeg'), 5)).toBe(1);
    expect(qualityFor(formatById('jpeg'), 0)).toBe(0.3);
    expect(qualityFor(formatById('jpeg'), Number.NaN)).toBe(DEFAULT_QUALITY);
  });

  it('formats byte sizes', () => {
    expect(formatBytes(0)).toBe('0 KB');
    expect(formatBytes(-1)).toBe('0 KB');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024 * 3.5)).toBe('3.5 MB');
    expect(formatBytes(1024 ** 3 * 2)).toBe('2.0 GB');
    expect(formatBytes(1024 * 150)).toBe('150 KB');
  });
});

describe('scale', () => {
  it('scales down to the longest edge and never up', () => {
    expect(fitToMaxEdge({ width: 3840, height: 2160 }, 1920)).toEqual({ width: 1920, height: 1080 });
    expect(fitToMaxEdge({ width: 1080, height: 1920 }, 1280)).toEqual({ width: 720, height: 1280 });
    expect(fitToMaxEdge({ width: 640, height: 480 }, 1920)).toEqual({ width: 640, height: 480 });
  });

  it('treats a non-positive max edge as "keep original"', () => {
    expect(fitToMaxEdge({ width: 3840, height: 2160 }, 0)).toEqual({ width: 3840, height: 2160 });
    expect(fitToMaxEdge({ width: 800, height: 600 }, Number.NaN)).toEqual({
      width: 800,
      height: 600,
    });
  });

  it('rejects unusable dimensions', () => {
    expect(fitToMaxEdge({ width: 0, height: 0 }, 1920)).toEqual({ width: 0, height: 0 });
    expect(fitToMaxEdge({ width: -4, height: 10 }, 1920)).toEqual({ width: 0, height: 0 });
    expect(fitToMaxEdge({ width: Number.NaN, height: 10 }, 100)).toEqual({ width: 0, height: 0 });
  });

  it('never scales an edge below one pixel', () => {
    const tiny = fitToMaxEdge({ width: 2000, height: 3 }, 10);
    expect(tiny.height).toBeGreaterThanOrEqual(1);
  });

  it('estimates memory cost', () => {
    expect(estimateFrameBytes({ width: 100, height: 50 })).toBe(20000);
    expect(estimateFrameBytes({ width: 0, height: 50 })).toBe(0);
  });

  it('offers a default among the presets', () => {
    expect(SIZE_PRESETS.some((preset) => preset.value === DEFAULT_MAX_EDGE)).toBe(true);
  });
});

describe('naming', () => {
  it('sanitises base names', () => {
    expect(sanitizeBaseName('My Holiday Video.mp4')).toBe('My-Holiday-Video');
    expect(sanitizeBaseName('../../etc/passwd')).toBe('etc-passwd');
    expect(sanitizeBaseName('!!!.mov')).toBe('frame');
    expect(sanitizeBaseName('')).toBe('frame');
    expect(sanitizeBaseName(null)).toBe('frame');
    expect(sanitizeBaseName(undefined, 'clip')).toBe('clip');
    expect(sanitizeBaseName('a'.repeat(200)).length).toBe(48);
  });

  it('names a frame by its number on screen, with as many digits as the clip needs', () => {
    expect(frameFileName({ base: 'clip', frameIndex: 375, frameCount: 600, time: 12.5, ext: 'jpg' })).toBe(
      'clip_376_00h00m12s500.jpg',
    );
    expect(frameFileName({ base: 'clip', frameIndex: 0, frameCount: 12, time: 0, ext: 'png' })).toBe('clip_001_00h00m00s000.png');
    expect(frameFileName({ base: 'clip', frameIndex: 4, frameCount: 1000, time: 0, ext: 'png' })).toBe('clip_0005_00h00m00s000.png');
  });

  it('names the archive', () => {
    expect(zipFileName('My Clip.mp4')).toBe('My-Clip_frames.zip');
  });

  it('de-duplicates names', () => {
    const taken = new Set(['a.jpg']);
    expect(uniqueName('b.jpg', taken)).toBe('b.jpg');
    expect(uniqueName('a.jpg', taken)).toBe('a-2.jpg');
    taken.add('a-2.jpg');
    expect(uniqueName('a.jpg', taken)).toBe('a-3.jpg');
    expect(uniqueName('noext', new Set(['noext']))).toBe('noext-2');
  });
});

describe('plan', () => {
  it('spaces interval captures across the clip', () => {
    const plan = buildPlan({ mode: 'interval', duration: 10, intervalSeconds: 2, fps: 30 });
    expect(plan.times).toHaveLength(5);
    expect(plan.truncated).toBe(false);
    expect(plan.times[0]).toBeGreaterThan(0);
    expect(plan.times[4]).toBeLessThan(10);
    for (let i = 1; i < plan.times.length; i += 1) {
      expect(plan.times[i]!).toBeGreaterThan(plan.times[i - 1]!);
    }
  });

  it('spreads a fixed count evenly', () => {
    const plan = buildPlan({ mode: 'count', duration: 12, count: 4, fps: 30 });
    expect(plan.times).toHaveLength(4);
    expect(plan.requested).toBe(4);
  });

  it('handles a single requested frame', () => {
    const plan = buildPlan({ mode: 'count', duration: 12, count: 1, fps: 30 });
    expect(plan.times).toHaveLength(1);
  });

  it('walks every frame in every-frame mode', () => {
    const plan = buildPlan({ mode: 'every-frame', duration: 1, fps: 10 });
    expect(plan.times).toHaveLength(10);
  });

  it('does not lose the last frame of a range exactly N frames long', () => {
    // Frames 30 to 329 at 29.97 fps: the times land a hair off whole frames in floating point.
    const fps = 30000 / 1001;
    const plan = buildPlan({ mode: 'every-frame', duration: 60, start: 30 / fps, end: 330 / fps, fps });
    expect(plan.times).toHaveLength(300);
    expect(plan.truncated).toBe(false);
  });

  it('starts an every-frame run on the frame on show, and keeps every capture off frame boundaries', () => {
    // The start a user gets by stepping ten frames in and tapping "Set start".
    for (const fps of [24, 25, 30000 / 1001, 30, 60]) {
      const start = stepByFrames(stepByFrames(0, 9, fps, 60), 1, fps, 60);
      // The end the UI sets for it: where the first frame past the run starts.
      const plan = buildPlan({ mode: 'every-frame', duration: 60, start, end: 30 / fps, fps });
      const positions = plan.times.map((time) => time * fps);
      expect(positions.map(Math.floor)).toEqual(Array.from({ length: 20 }, (_, i) => 10 + i));
      for (const position of positions) expect(position % 1).toBeCloseTo(0.5, 6);
    }
  });

  it('puts interval and count captures on frame centres too', () => {
    const fps = 30000 / 1001;
    const start = stepByFrames(0, 10, fps, 60);
    for (const plan of [
      buildPlan({ mode: 'interval', duration: 60, start, intervalSeconds: 1, fps }),
      buildPlan({ mode: 'count', duration: 60, start, count: 7, fps }),
    ]) {
      expect(plan.times[0]).toBeCloseTo(start, 9);
      for (const time of plan.times) expect((time * fps) % 1).toBeCloseTo(0.5, 6);
    }
  });

  it('captures each frame once when the interval is shorter than a frame', () => {
    const plan = buildPlan({ mode: 'interval', duration: 1, intervalSeconds: 0.05, fps: 10 });
    expect(plan.times.map((time) => Math.floor(time * 10))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('follows a frame table rather than the frame rate', () => {
    const timeline = tableTimeline([0, 0.02, 0.04, 0.54, 0.56], 0.58);
    const plan = buildPlan({ mode: 'every-frame', duration: 0.58, timeline });
    expect(plan.times).toEqual([0.01, 0.03, 0.29, 0.55, 0.57].map((t) => expect.closeTo(t, 9)));
  });

  it('includes the frame on show at the end of a range', () => {
    const grid = gridTimeline(30, 10);
    expect(framesInRange(grid, 1 + 0.5 / 30, 2 + 0.5 / 30)).toEqual({ first: 30, last: 60 });
    expect(framesInRange(grid, 1, 2)).toEqual({ first: 30, last: 59 });
    expect(framesInRange(grid, 1, 1)).toEqual({ first: 30, last: 30 });
  });

  it('spreads a capped every-frame run across the whole range', () => {
    const plan = buildPlan({ mode: 'every-frame', duration: 10, fps: 30, maxFrames: 10 });
    expect(plan.truncated).toBe(true);
    expect(plan.requested).toBe(300);
    expect(plan.times.map((time) => Math.floor(time * 30))).toEqual([0, 30, 60, 90, 120, 150, 180, 210, 240, 270]);
  });

  it('honours in/out points', () => {
    const plan = buildPlan({
      mode: 'interval',
      duration: 30,
      start: 10,
      end: 20,
      intervalSeconds: 5,
      fps: 30,
    });
    expect(plan.times).toHaveLength(2);
    expect(plan.times[0]!).toBeGreaterThanOrEqual(10);
    expect(plan.times.at(-1)!).toBeLessThan(20);
  });

  it('caps runaway requests and spreads them across the whole range', () => {
    const plan = buildPlan({ mode: 'interval', duration: 10_000, intervalSeconds: 1, fps: 30 });
    expect(plan.times).toHaveLength(MAX_PLAN_FRAMES);
    expect(plan.truncated).toBe(true);
    expect(plan.requested).toBe(10_000);
    // Still reaches the far end of the clip rather than stopping early.
    expect(plan.times.at(-1)!).toBeGreaterThan(9000);
  });

  it('respects a custom cap', () => {
    const plan = buildPlan({
      mode: 'count',
      duration: 100,
      count: 50,
      fps: 30,
      maxFrames: 10,
    });
    expect(plan.times).toHaveLength(10);
    expect(plan.truncated).toBe(true);
  });

  it('returns nothing for unusable input', () => {
    expect(buildPlan({ mode: 'interval', duration: 0, intervalSeconds: 1 }).times).toHaveLength(0);
    expect(buildPlan({ mode: 'interval', duration: 10, intervalSeconds: 0 }).times).toHaveLength(0);
    expect(buildPlan({ mode: 'count', duration: 10, count: 0 }).times).toHaveLength(0);
    expect(
      buildPlan({ mode: 'interval', duration: 10, start: 8, end: 4, intervalSeconds: 1 }).times,
    ).toHaveLength(0);
    expect(
      buildPlan({ mode: 'interval', duration: Number.NaN, intervalSeconds: 1 }).times,
    ).toHaveLength(0);
  });

  it('keeps every timestamp inside the clip', () => {
    const plan = buildPlan({ mode: 'interval', duration: 3, intervalSeconds: 0.05, fps: 30 });
    for (const time of plan.times) {
      expect(time).toBeGreaterThanOrEqual(0);
      expect(time).toBeLessThan(3);
    }
  });

  it('describes plans in words', () => {
    expect(describePlan({ times: [], truncated: false, requested: 0 })).toBe('Nothing to extract');
    expect(describePlan({ times: [1], truncated: false, requested: 1 })).toBe('1 frame');
    expect(describePlan({ times: [1, 2], truncated: false, requested: 2 })).toBe('2 frames');
    expect(describePlan({ times: [1, 2], truncated: true, requested: 90 })).toContain('capped');
  });
});

describe('settings', () => {
  it('provides usable defaults', () => {
    const settings = createSettings();
    expect(settings.formatId).toBe(DEFAULT_SETTINGS.formatId);
    expect(settings.mode).toBe('interval');
    expect(settings.rangeStart).toBe(0);
    expect(settings.rangeEnd).toBe(0);
  });

  it('applies overrides', () => {
    expect(createSettings({ mode: 'count', frameCount: 8 }).frameCount).toBe(8);
  });

  it('clamps hostile input', () => {
    const settings = normalizeSettings({
      formatId: 42,
      quality: 99,
      maxEdge: -5,
      fps: 'abc',
      mode: 'nonsense',
      intervalSeconds: 0,
      frameCount: 9999,
    });
    expect(settings.formatId).toBe(DEFAULT_SETTINGS.formatId);
    expect(settings.quality).toBe(1);
    expect(settings.maxEdge).toBe(0);
    expect(settings.fps).toBe(DEFAULT_FPS);
    expect(settings.mode).toBe('interval');
    expect(settings.intervalSeconds).toBeGreaterThan(0);
    expect(settings.frameCount).toBe(MAX_FRAME_COUNT);
  });

  it('survives non-objects', () => {
    expect(normalizeSettings(null).fps).toBe(DEFAULT_FPS);
    expect(normalizeSettings('nope').fps).toBe(DEFAULT_FPS);
    expect(normalizeSettings(undefined).mode).toBe('interval');
  });

  it('keeps count mode when asked', () => {
    expect(normalizeSettings({ mode: 'count' }).mode).toBe('count');
  });

  it('keeps standard colour when asked, and wide otherwise', () => {
    expect(normalizeSettings({ colour: 'srgb' }).colour).toBe('srgb');
    expect(normalizeSettings({ colour: 'p3' }).colour).toBe('p3');
    expect(normalizeSettings({ colour: 'cmyk' }).colour).toBe('p3');
    expect(normalizeSettings({}).colour).toBe('p3');
    expect(DEFAULT_SETTINGS.colour).toBe('p3');
  });

  it('keeps every-frame mode when asked', () => {
    expect(normalizeSettings({ mode: 'every-frame' }).mode).toBe('every-frame');
    expect(normalizeSettings({ mode: 'every-other' }).mode).toBe('interval');
  });

  it('carries a trim range through and rejects negative values', () => {
    expect(normalizeSettings({ rangeStart: 5, rangeEnd: 20 })).toMatchObject({
      rangeStart: 5,
      rangeEnd: 20,
    });
    expect(normalizeSettings({ rangeStart: -5, rangeEnd: -1 })).toMatchObject({
      rangeStart: 0,
      rangeEnd: 0,
    });
    expect(normalizeSettings({}).rangeStart).toBe(0);
    expect(normalizeSettings({}).rangeEnd).toBe(0);
  });
});

describe('TapTracker', () => {
  const at = (x: number, y = 100) => ({ x, y });
  /** One finger down at `from` at time `t`, up at `to` `held` ms later. */
  const tap = (taps: TapTracker, t: number, from = at(100), to = from, held = 60): boolean => {
    taps.start(1, from, t);
    return taps.end(0, to, t + held);
  };

  it('calls a quick second tap in the same place a double tap, and a lone tap not', () => {
    const taps = new TapTracker();
    expect(tap(taps, 0)).toBe(false);
    expect(tap(taps, 60 + DOUBLE_TAP_MS)).toBe(true);
  });

  it('keeps calling a run of quick taps double, each against the one before', () => {
    const taps = new TapTracker();
    tap(taps, 0);
    expect(tap(taps, 200)).toBe(true);
    expect(tap(taps, 400)).toBe(true);
  });

  it('needs the second tap to start soon after the first ends', () => {
    const taps = new TapTracker();
    tap(taps, 0);
    expect(tap(taps, 60 + DOUBLE_TAP_MS + 1)).toBe(false);
  });

  it('needs the second tap near the first', () => {
    const taps = new TapTracker();
    tap(taps, 0, at(100));
    const far = 100 + DOUBLE_TAP_REACH_PX + 1;
    expect(tap(taps, 200, at(far))).toBe(false);
    expect(tap(taps, 400, at(far + DOUBLE_TAP_REACH_PX))).toBe(true);
  });

  it('does not count a drag as a tap, either side of a tap', () => {
    const taps = new TapTracker();
    tap(taps, 0);
    expect(tap(taps, 200, at(100), at(100 + TAP_SLOP_PX + 1))).toBe(false);
    // The drag broke the run: the next quick tap is a first tap again.
    expect(tap(taps, 400, at(100 + TAP_SLOP_PX + 1))).toBe(false);
    expect(tap(taps, 500, at(100), at(100 + TAP_SLOP_PX))).toBe(true);
  });

  it('ignores touches with more than one finger, and a lift that leaves fingers down', () => {
    const taps = new TapTracker();
    tap(taps, 0);
    taps.start(2, at(100), 100);
    expect(taps.end(1, at(100), 150)).toBe(false);
    expect(taps.end(0, at(100), 160)).toBe(false);
    // The pinch broke the run.
    expect(tap(taps, 200)).toBe(false);
    taps.start(1, at(100), 300);
    expect(taps.end(1, at(100), 350)).toBe(false);
  });

  it('ignores a touch whose position is missing', () => {
    const taps = new TapTracker();
    tap(taps, 0);
    taps.start(1, undefined, 100);
    expect(taps.end(0, at(100), 150)).toBe(false);
    tap(taps, 200);
    taps.start(1, at(100), 300);
    expect(taps.end(0, undefined, 350)).toBe(false);
  });
});
