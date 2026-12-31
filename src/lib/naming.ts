/** File naming for exported frames. */

import { timecodeSlug } from './time.js';

const UNSAFE = /[^a-zA-Z0-9-_]+/g;
const MAX_BASE_LENGTH = 48;

/**
 * Turn an arbitrary video file name into a safe file-name stem.
 * Strips the extension, collapses unsafe runs to `-`, and truncates.
 */
export function sanitizeBaseName(input: string | null | undefined, fallback = 'frame'): string {
  if (typeof input !== 'string') return fallback;
  const withoutExt = input.replace(/\.[^./\\]+$/, '');
  const cleaned = withoutExt.replace(UNSAFE, '-').replace(/^-+|-+$/g, '');
  if (cleaned.length === 0) return fallback;
  return cleaned.slice(0, MAX_BASE_LENGTH);
}

export interface FrameNameParts {
  /** The video's name, made safe with `sanitizeBaseName`. */
  readonly base: string;
  /** Which frame of the clip, from 0; the name carries the number on screen, from 1. */
  readonly frameIndex: number;
  /** Frames in the clip, so that its names all have the same number of digits (3 at least). */
  readonly frameCount: number;
  /** When the frame starts, in seconds. */
  readonly time: number;
  readonly ext: string;
}

/**
 * A frame's file name, like `clip_376_00h00m12s500.jpg`: the video, the
 * frame's number in it, and its time. Nothing about the export it is saved in
 * goes into the name, so a frame is called the same every time.
 */
export function frameFileName({ base, frameIndex, frameCount, time, ext }: FrameNameParts): string {
  const width = Math.max(3, String(frameCount).length);
  return `${base}_${String(frameIndex + 1).padStart(width, '0')}_${timecodeSlug(time)}.${ext}`;
}

/** Name for the bundled download of a whole extraction run. */
export function zipFileName(base: string): string {
  return `${sanitizeBaseName(base)}_frames.zip`;
}

/** Make `name` unique against `taken` by appending `-2`, `-3`, ... */
export function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let counter = 2;
  let candidate = `${stem}-${counter}${ext}`;
  while (taken.has(candidate)) {
    counter += 1;
    candidate = `${stem}-${counter}${ext}`;
  }
  return candidate;
}
