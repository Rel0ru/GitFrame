import { describe, expect, it } from 'vitest';

import {
  DUPLICATE_TOLERANCE_SECONDS,
  findDuplicate,
  isSameMoment,
  outputSignature,
  videoKeyFor,
  type GrabIdentity,
} from '../src/lib/dedupe.ts';
import { createSettings } from '../src/lib/settings.ts';
import { MAX_FPS } from '../src/lib/time.ts';

const SIG = 'jpeg:1.00:0:none';

function grab(time: number, overrides: Partial<GrabIdentity> = {}): GrabIdentity {
  return { videoKey: 'clip', frameTime: time, signature: SIG, ...overrides };
}

describe('videoKeyFor', () => {
  it('distinguishes files that differ in name or size', () => {
    const base = { name: 'clip.mp4', size: 1024 };
    const key = videoKeyFor(base);
    expect(videoKeyFor({ ...base })).toBe(key);
    expect(videoKeyFor({ ...base, name: 'other.mp4' })).not.toBe(key);
    expect(videoKeyFor({ ...base, size: 1025 })).not.toBe(key);
  });

  it('ignores the modification time, which Safari can report differently on every read', () => {
    const first = { name: 'clip.mp4', size: 1024, lastModified: 1700000000000 };
    const later = { name: 'clip.mp4', size: 1024, lastModified: 1700000009999 };
    expect(videoKeyFor(later)).toBe(videoKeyFor(first));
  });

  it('cannot be confused by a name containing the field separator', () => {
    // Size leads, so `name` is always the unambiguous remainder.
    expect(videoKeyFor({ name: '3:x.mp4', size: 3 })).not.toBe(videoKeyFor({ name: 'x.mp4', size: 33 }));
    expect(videoKeyFor({ name: '1:x.mp4', size: 3 })).toBe('3:1:x.mp4');
  });

  it('yields an empty key for a missing or unreadable source', () => {
    expect(videoKeyFor(null)).toBe('');
    expect(videoKeyFor(undefined)).toBe('');
    expect(videoKeyFor({ name: 42, size: 'big' })).toBe('-1:');
  });
});

describe('outputSignature', () => {
  it('changes with every setting that changes the bytes produced', () => {
    const base = createSettings({ colour: 'srgb' });
    const signature = outputSignature(base);

    expect(outputSignature(createSettings({ colour: 'srgb' }))).toBe(signature);
    expect(outputSignature(createSettings({ colour: 'srgb', formatId: 'png' }))).not.toBe(signature);
    expect(outputSignature(createSettings({ colour: 'srgb', maxEdge: 720 }))).not.toBe(signature);
    expect(outputSignature(createSettings({ colour: 'srgb', quality: 0.5 }))).not.toBe(signature);
    expect(outputSignature(createSettings({ colour: 'p3' }))).not.toBe(signature);
    // Standard colour adds nothing, so older signatures still match.
    expect(signature.endsWith(':p3')).toBe(false);
  });

  it('ignores quality for a lossless format, which does not use it', () => {
    expect(outputSignature(createSettings({ formatId: 'png', quality: 0.4 }))).toBe(
      outputSignature(createSettings({ formatId: 'png', quality: 0.9 })),
    );
  });
});

describe('isSameMoment', () => {
  it('matches within the tolerance and not beyond it', () => {
    expect(isSameMoment(grab(1), grab(1))).toBe(true);
    expect(isSameMoment(grab(1), grab(1 + DUPLICATE_TOLERANCE_SECONDS))).toBe(true);
    expect(isSameMoment(grab(1), grab(1 + DUPLICATE_TOLERANCE_SECONDS * 2))).toBe(false);
  });

  it('never spans two frames at the highest frame rate the app allows', () => {
    // The whole point of a fixed tolerance: at 240fps a frame lasts 4.17ms, so
    // a 1ms window cannot swallow the next one.
    expect(DUPLICATE_TOLERANCE_SECONDS).toBeLessThan(1 / MAX_FPS);
    expect(isSameMoment(grab(1), grab(1 + 1 / MAX_FPS))).toBe(false);
  });

  it('keeps different videos apart at the same timestamp', () => {
    expect(isSameMoment(grab(1), grab(1, { videoKey: 'other' }))).toBe(false);
  });

  it('refuses to match when the video could not be identified', () => {
    expect(isSameMoment(grab(1, { videoKey: '' }), grab(1, { videoKey: '' }))).toBe(false);
  });

  it('refuses to match an unusable timestamp', () => {
    expect(isSameMoment(grab(Number.NaN), grab(Number.NaN))).toBe(false);
    expect(isSameMoment(grab(-1), grab(-1))).toBe(false);
  });

  it('holds regardless of output settings', () => {
    expect(isSameMoment(grab(1), grab(1, { signature: 'png:-:720:none' }))).toBe(true);
  });
});

describe('findDuplicate', () => {
  const frames = [grab(1), grab(5, { signature: 'png:-:720:none' })];

  it('finds nothing in an empty gallery', () => {
    expect(findDuplicate([], grab(1))).toBeNull();
  });

  it('reports an identical capture as exact', () => {
    expect(findDuplicate(frames, grab(1))).toEqual({ frame: frames[0], kind: 'exact' });
  });

  it('reports the same moment at other settings separately', () => {
    const match = findDuplicate(frames, grab(5));
    expect(match).toEqual({ frame: frames[1], kind: 'settings' });
  });

  it('prefers an exact match over one that only shares the moment', () => {
    const settingsMatch = grab(2, { signature: 'png:-:720:none' });
    const exact = grab(2);
    expect(findDuplicate([settingsMatch, exact], grab(2))?.kind).toBe('exact');
    expect(findDuplicate([exact, settingsMatch], grab(2))?.frame).toBe(exact);
  });

  it('picks the nearest frame when several are in range', () => {
    const near = grab(2);
    const nearer = grab(2.0005);
    expect(findDuplicate([near, nearer], grab(2.0006))?.frame).toBe(nearer);
  });

  it('passes a novel timestamp through', () => {
    expect(findDuplicate(frames, grab(3))).toBeNull();
  });
});
