import { describe, expect, it } from 'vitest';

import { CHARACTER_WIDTH, SHEET_MAX_EDGE, type SheetLayout, layoutSheet } from '../src/lib/sheet.ts';

const frames = (count: number, every = 10): Array<{ frameNumber: number; startTime: number }> =>
  Array.from({ length: count }, (_, i) => ({ frameNumber: 1 + i * every, startTime: (i * every) / 30 }));

/** Every rectangle on the sheet: pictures, and the text under them. */
function rectangles({ cells, picture, fontSize }: SheetLayout): Array<{ left: number; right: number; top: number; bottom: number }> {
  return cells.flatMap(({ x, y, number, time }) => [
    { left: x, right: x + picture.width, top: y, bottom: y + picture.height },
    ...[number, time].map((text) => ({
      left: text.x,
      right: text.x + text.text.length * CHARACTER_WIDTH * fontSize,
      top: text.y - fontSize / 2,
      bottom: text.y + fontSize / 2,
    })),
  ]);
}

describe('layoutSheet', () => {
  it('fits any number of frames of any shape, with nothing over anything else', () => {
    const shapes = [{ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, { width: 640, height: 640 }, { width: 3840, height: 1600 }];
    for (const clip of shapes) {
      for (const count of [1, 2, 7, 24, 100]) {
        const layout = layoutSheet(frames(count), clip);
        expect(layout.cells).toHaveLength(count);
        expect(Math.max(layout.width, layout.height)).toBeLessThanOrEqual(SHEET_MAX_EDGE);
        expect(layout.picture.width / layout.picture.height).toBeCloseTo(clip.width / clip.height, 1);
        const all = rectangles(layout);
        for (const [i, a] of all.entries()) {
          expect(a.left).toBeGreaterThanOrEqual(0);
          expect(a.right).toBeLessThanOrEqual(layout.width);
          expect(a.bottom).toBeLessThanOrEqual(layout.height);
          for (const b of all.slice(i + 1)) {
            expect(a.right <= b.left + 0.01 || b.right <= a.left + 0.01 || a.bottom <= b.top + 0.01 || b.bottom <= a.top + 0.01).toBe(true);
          }
        }
      }
    }
  });

  it('labels each frame with its number and time, in rows', () => {
    const { cells } = layoutSheet(frames(6, 54), { width: 1920, height: 1080 });
    expect(cells.map((cell) => [cell.number.text, cell.time.text]).slice(0, 2)).toEqual([['#1', '0:00.000'], ['#55', '0:01.800']]);
    const order = [...cells].sort((a, b) => a.y - b.y || a.x - b.x);
    expect(order).toEqual(cells);
  });

  it('uses the room: more frames are smaller, and a small clip is not blown up', () => {
    const clip = { width: 1920, height: 1080 };
    const widths = [4, 24, 100].map((count) => layoutSheet(frames(count), clip).picture.width);
    expect(widths[0]).toBeGreaterThan(700);
    expect(widths).toEqual([...widths].sort((a, b) => b - a));
    expect(layoutSheet(frames(4), { width: 160, height: 90 }).picture).toEqual({ width: 160, height: 90 });
  });

  it('says so when the frames don\'t fit', () => {
    expect(() => layoutSheet(frames(100), { width: 1920, height: 1080 }, 40)).toThrow(/100 frames don't fit/);
  });
});
