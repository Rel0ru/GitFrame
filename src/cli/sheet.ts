/** Contact sheets: many small frames in one labelled image, put together in memory. */

import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatById } from '../lib/format.ts';
import type { Size } from '../lib/scale.ts';
import type { FailedFrame, SheetFrame } from '../lib/script.ts';
import { CHARACTER_WIDTH, MAX_SHEET_FRAMES, SHEET_COLOURS, SHEET_QUALITY, type SheetText, layoutSheet } from '../lib/sheet.ts';
import type { Clip } from './clip.ts';
import { RAW_RGB, decodeFrames, encodeImage, encodingFor } from './decode.ts';
import { failuresOf, startOf, withTempDir } from './frames.ts';
import { UsageError } from './pick.ts';

export interface Sheet extends Size {
  readonly bytes: Buffer;
  readonly mime: string;
  /** What is on it, left to right and top to bottom. */
  readonly frames: readonly SheetFrame[];
  /** Frames whose place on the sheet is empty. */
  readonly failed: readonly FailedFrame[];
}

export async function contactSheet(
  clip: Clip,
  indices: readonly number[],
  { maxEdge, format: id = 'jpeg' }: { readonly maxEdge?: number; readonly format?: string } = {},
  signal?: AbortSignal,
): Promise<Sheet> {
  if (indices.length > MAX_SHEET_FRAMES) {
    throw new UsageError(`${indices.length} frames are too many for one sheet: it holds ${MAX_SHEET_FRAMES} at most`);
  }
  const frames = indices.map((index) => ({ frameIndex: index, frameNumber: index + 1, startTime: startOf(clip, index) }));
  const layout = layoutSheet(frames, clip.facts, maxEdge);
  const canvas = new Canvas(layout);

  const failed = await withTempDir(tmpdir(), async (dir) => {
    const { files, complaint } = await decodeFrames(clip, indices, layout.picture, RAW_RGB, dir, signal);
    for (const [n, cell] of layout.cells.entries()) {
      const file = files.get(indices[n]!);
      if (file) canvas.picture(await readFile(join(dir, file)), layout.picture, cell.x, cell.y);
      canvas.text(cell.number, layout.fontSize, SHEET_COLOURS.number);
      canvas.text(cell.time, layout.fontSize, SHEET_COLOURS.time);
    }
    return failuresOf(clip, indices.filter((index) => !files.has(index)), complaint);
  });

  const format = formatById(id);
  return {
    width: layout.width,
    height: layout.height,
    bytes: await encodeImage(canvas.rgb, layout, encodingFor(format, SHEET_QUALITY)),
    mime: format.mime,
    frames,
    failed,
  };
}

type Colour = readonly [red: number, green: number, blue: number];

/** An RGB picture that small pictures and labels can be put on. */
class Canvas {
  readonly rgb: Uint8Array;
  private readonly width: number;
  private readonly height: number;

  constructor({ width, height }: Size) {
    this.width = width;
    this.height = height;
    this.rgb = new Uint8Array(width * height * 3);
    for (let at = 0; at < this.rgb.length; at += 3) this.rgb.set(SHEET_COLOURS.background, at);
  }

  picture(rgb: Uint8Array, size: Size, x: number, y: number): void {
    for (let row = 0; row < size.height; row += 1) {
      const from = row * size.width * 3;
      this.rgb.set(rgb.subarray(from, from + size.width * 3), ((y + row) * this.width + x) * 3);
    }
  }

  text({ text, x, y }: SheetText, fontSize: number, colour: Colour): void {
    [...text].forEach((character, n) => {
      this.character(character, x + n * CHARACTER_WIDTH * fontSize, y, fontSize, colour);
    });
  }

  /** Draw a character's strokes with soft edges: each pixel by how far it is from the nearest stroke. */
  private character(character: string, left: number, middle: number, fontSize: number, colour: Colour): void {
    const strokes = STROKES[character];
    if (!strokes) return;
    const unit = (fontSize * CAPITAL_HEIGHT) / GRID_HEIGHT;
    const thickness = fontSize * STROKE_WIDTH;
    const x0 = left + (fontSize * CHARACTER_WIDTH - GRID_WIDTH * unit) / 2;
    const y0 = middle - (GRID_HEIGHT * unit) / 2;
    const right = Math.min(this.width - 1, Math.ceil(x0 + GRID_WIDTH * unit + thickness));
    const bottom = Math.min(this.height - 1, Math.ceil(y0 + GRID_HEIGHT * unit + thickness));
    for (let y = Math.max(0, Math.floor(y0 - thickness)); y <= bottom; y += 1) {
      for (let x = Math.max(0, Math.floor(x0 - thickness)); x <= right; x += 1) {
        const distance = distanceTo(strokes, (x + 0.5 - x0) / unit, (y + 0.5 - y0) / unit) * unit;
        const cover = Math.min(1, thickness / 2 - distance + 0.5);
        if (cover <= 0) continue;
        const at = (y * this.width + x) * 3;
        for (let c = 0; c < 3; c += 1) {
          this.rgb[at + c] = Math.round(this.rgb[at + c]! * (1 - cover) + colour[c]! * cover);
        }
      }
    }
  }
}

type Stroke = ReadonlyArray<readonly [x: number, y: number]>;

/** The characters of a label as pen strokes on a grid, so that no font has to be installed. */
const GRID_WIDTH = 4;
const GRID_HEIGHT = 6;
const CAPITAL_HEIGHT = 0.72;
const STROKE_WIDTH = 0.11;
const STROKES: Readonly<Record<string, readonly Stroke[]>> = {
  '0': [[[1.2, 0], [2.8, 0], [4, 1.4], [4, 4.6], [2.8, 6], [1.2, 6], [0, 4.6], [0, 1.4], [1.2, 0]]],
  '1': [[[0.6, 1.3], [2.2, 0], [2.2, 6]], [[0.6, 6], [3.8, 6]]],
  '2': [[[0, 1.4], [1.2, 0], [2.8, 0], [4, 1.2], [4, 2.2], [0, 6], [4, 6]]],
  '3': [[[0, 0.9], [1.1, 0], [2.8, 0], [3.8, 1], [3.8, 1.9], [2.7, 2.8], [1.4, 2.8]], [[2.7, 2.8], [4, 3.9], [4, 4.8], [2.8, 6], [1.1, 6], [0, 5]]],
  '4': [[[3, 6], [3, 0], [0, 4.2], [4, 4.2]]],
  '5': [[[3.7, 0], [0.5, 0], [0.2, 2.8], [1.4, 2.3], [2.8, 2.3], [4, 3.5], [4, 4.7], [2.8, 6], [1.1, 6], [0, 5.1]]],
  '6': [[[3.4, 0], [1.8, 0.7], [0.3, 2.6], [0, 4.4], [1.2, 6], [2.8, 6], [4, 4.8], [4, 3.6], [2.8, 2.5], [1.4, 2.5], [0.1, 3.7]]],
  '7': [[[0, 0], [4, 0], [1.4, 6]]],
  '8': [
    [[1.3, 0], [2.7, 0], [3.7, 0.9], [3.7, 1.9], [2.7, 2.8], [1.3, 2.8], [0.3, 1.9], [0.3, 0.9], [1.3, 0]],
    [[1.3, 2.8], [0, 3.9], [0, 4.9], [1.2, 6], [2.8, 6], [4, 4.9], [4, 3.9], [2.7, 2.8]],
  ],
  '9': [[[0.6, 6], [2.2, 5.3], [3.7, 3.4], [4, 1.6], [2.8, 0], [1.2, 0], [0, 1.2], [0, 2.4], [1.2, 3.5], [2.6, 3.5], [3.9, 2.3]]],
  '#': [[[1.5, 0.4], [0.9, 5.6]], [[3.1, 0.4], [2.5, 5.6]], [[0, 2], [4, 2]], [[0, 4], [4, 4]]],
  ':': [[[2, 1.9], [2, 2.1]], [[2, 4.9], [2, 5.1]]],
  '.': [[[2, 5.7], [2, 5.9]]],
};

/** How far a point is from the nearest of some strokes. */
function distanceTo(strokes: readonly Stroke[], x: number, y: number): number {
  let nearest = Number.POSITIVE_INFINITY;
  for (const stroke of strokes) {
    for (let i = 1; i < stroke.length; i += 1) {
      const [ax, ay] = stroke[i - 1]!;
      const [bx, by] = stroke[i]!;
      const [dx, dy] = [bx - ax, by - ay];
      const along = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
      nearest = Math.min(nearest, Math.hypot(x - ax - along * dx, y - ay - along * dy));
    }
  }
  return nearest;
}
