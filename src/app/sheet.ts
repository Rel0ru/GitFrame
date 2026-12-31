/** Drawing a contact sheet: the frames of a run, each at its place on one canvas. */

import { SHEET_COLOURS, SHEET_QUALITY, type SheetLayout, type SheetText } from '../lib/sheet.ts';
import { type CanvasLike, type FrameRenderer, defaultCanvasFactory } from './extractor.ts';

const colour = (rgb: readonly number[]): string => `rgb(${rgb.join(', ')})`;

export interface SheetRenderer extends FrameRenderer<object> {
  /** The sheet as it stands, as a JPEG. */
  toBlob(): Promise<Blob>;
  release(): void;
}

/** A renderer for a run over `times`, which puts the frame of each in the cell of the same place in `layout`. */
export function createSheetRenderer(
  layout: SheetLayout,
  times: readonly number[],
  createCanvas: () => CanvasLike = defaultCanvasFactory,
): SheetRenderer {
  const canvas = createCanvas();
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  ctx.fillStyle = colour(SHEET_COLOURS.background);
  ctx.fillRect(0, 0, layout.width, layout.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.font = `${layout.fontSize}px ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace`;
  ctx.textBaseline = 'middle';
  const write = ({ text, x, y }: SheetText, rgb: readonly number[]): void => {
    ctx.fillStyle = colour(rgb);
    ctx.fillText(text, x, y);
  };
  for (const cell of layout.cells) {
    write(cell.number, SHEET_COLOURS.number);
    write(cell.time, SHEET_COLOURS.time);
  }

  return {
    render: (video, time) => {
      const { x, y } = layout.cells[times.indexOf(time)]!;
      ctx.drawImage(video as never, x, y, layout.picture.width, layout.picture.height);
      return Promise.resolve({});
    },
    toBlob: () =>
      new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the sheet'))), 'image/jpeg', SHEET_QUALITY / 100);
      }),
    release: () => {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}
