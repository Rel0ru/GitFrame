/**
 * The layout of a contact sheet: one image with a grid of small frames, each
 * with its frame number and time in a strip under it. The app draws it on a
 * canvas and the command-line tool in memory; both put everything where this
 * says.
 */

import type { Size } from './scale.ts';
import { formatTimecode } from './time.ts';

/** Frames on a sheet when no number is asked for. */
export const DEFAULT_SHEET_FRAMES = 24;
/** Past this, the frames are too small to make anything out in. */
export const MAX_SHEET_FRAMES = 100;
/**
 * Longest edge of a sheet, in pixels. Claude models from 4.7 on see an image of
 * this size as it is, for at most 3,136 tokens; a larger one costs more, and
 * past 2576 pixels it is scaled down, which blurs the labels.
 */
export const SHEET_MAX_EDGE = 1568;
/** JPEG quality of a sheet, in percent. */
export const SHEET_QUALITY = 85;

/** Colours as red, green and blue. */
export const SHEET_COLOURS = {
  background: [17, 17, 17],
  number: [255, 255, 255],
  time: [185, 185, 185],
} as const;

const GAP = 6;
const MAX_FONT = 22;
/** Below this the number and the time each get a line of their own. */
const MIN_ONE_LINE_FONT = 14;
/** How wide a character is, and how tall a line, for a monospaced font of size 1. */
export const CHARACTER_WIDTH = 0.6;
const LINE_HEIGHT = 1.35;

export interface SheetCell {
  /** Top left corner of the picture. */
  readonly x: number;
  readonly y: number;
  readonly number: SheetText;
  readonly time: SheetText;
}

export interface SheetText {
  readonly text: string;
  /** Left end of the text, and the middle of its line. */
  readonly x: number;
  readonly y: number;
}

export interface SheetLayout extends Size {
  readonly picture: Size;
  readonly fontSize: number;
  readonly cells: readonly SheetCell[];
}

/** What a sheet writes under a frame: "#54" and "0:01.767". */
function labelsFor(frame: { readonly frameNumber: number; readonly startTime: number }): [string, string] {
  return [`#${frame.frameNumber}`, formatTimecode(frame.startTime)];
}

/**
 * Lay `frames` out in the grid that shows them largest within `maxEdge` both
 * ways, for a clip of the given size. Frames are never enlarged.
 */
export function layoutSheet(
  frames: ReadonlyArray<{ readonly frameNumber: number; readonly startTime: number }>,
  clip: Size,
  maxEdge: number = SHEET_MAX_EDGE,
): SheetLayout {
  const labels = frames.map(labelsFor);
  const widest = Math.max(...labels.map(([number, time]) => number.length + 1 + time.length));
  const widestLine = Math.max(...labels.flat().map((text) => text.length));

  let best: { columns: number; rows: number; width: number; height: number; font: number; strip: number; lines: 1 | 2 } | null = null;
  for (let columns = 1; columns <= frames.length; columns += 1) {
    const rows = Math.ceil(frames.length / columns);
    let width = Math.min(clip.width, Math.floor((maxEdge - GAP) / columns) - GAP);
    // The strip's height follows from the width, and the width can then have to give way to the height.
    for (let pass = 0; pass < 2; pass += 1) {
      const oneLine = Math.min(MAX_FONT, Math.floor(width / (widest * CHARACTER_WIDTH)));
      const lines = oneLine >= MIN_ONE_LINE_FONT ? 1 : 2;
      const font = lines === 1 ? oneLine : Math.max(1, Math.min(MAX_FONT, Math.floor(width / (widestLine * CHARACTER_WIDTH))));
      const strip = Math.ceil(font * LINE_HEIGHT) * lines;
      const room = Math.floor((maxEdge - GAP) / rows) - GAP - strip;
      width = Math.min(width, Math.floor((room * clip.width) / clip.height));
      const height = Math.round((width * clip.height) / clip.width);
      if (width >= 1 && height >= 1 && pass === 1 && (!best || width > best.width)) {
        best = { columns, rows, width, height, font, strip, lines };
      }
    }
  }
  if (!best) throw new RangeError(`${frames.length} frames don't fit on a sheet of ${maxEdge} pixels`);

  const { columns, rows, width, height, font, strip, lines } = best;
  return {
    width: GAP + columns * (width + GAP),
    height: GAP + rows * (height + strip + GAP),
    picture: { width, height },
    fontSize: font,
    cells: labels.map(([number, time], index) => {
      const x = GAP + (index % columns) * (width + GAP);
      const y = GAP + Math.floor(index / columns) * (height + strip + GAP);
      const line = (n: number): number => y + height + (strip / lines) * (n + 0.5);
      return {
        x,
        y,
        number: { text: number, x, y: line(0) },
        // At the right of the same line, or on the next.
        time: {
          text: time,
          x: lines === 1 ? x + width - time.length * CHARACTER_WIDTH * font : x,
          y: line(lines - 1),
        },
      };
    }),
  };
}
