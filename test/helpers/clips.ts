/** Clips made on the spot with ffmpeg, in which a frame's shade of grey says which one it is. */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { run } from '../../src/cli/ffmpeg.ts';

/** How much brighter each frame is than the one before, of the 219 steps video has. */
const STEP = 3;

export interface ClipOptions {
  readonly frames?: number;
  /** The time of frame `N`, in frames: an ffmpeg expression. Evenly spaced if left out. */
  readonly times?: string;
  /** Extra options for the output. */
  readonly output?: readonly string[];
}

/** An H.264 clip of 64×36 at 30 fps with B-frames, and a keyframe only every 25 frames. */
export async function makeClip(dir: string, name: string, { frames = 60, times = 'N', output = [] }: ClipOptions = {}): Promise<string> {
  const path = join(dir, name);
  await run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `color=black:size=64x36:rate=30,geq=lum='16+${STEP}*N':cb=128:cr=128,setpts='(${times})/30/TB'`,
    '-frames:v', String(frames), '-fps_mode', 'passthrough', '-c:v', 'libx264', '-crf', '4', '-g', '25', '-bf', '3', '-pix_fmt', 'yuv420p',
    ...output, path,
  ]);
  return path;
}

/** Trim a clip's start as a phone does: its edit list is moved on `skip` frames, and nothing is encoded again. */
export async function trimStart(from: string, to: string, skip: number): Promise<string> {
  const bytes = await readFile(from);
  const list = bytes.indexOf('elst') + 4;
  // One edit: version and flags, count, length, then where it starts in the media. ffmpeg gives a clip of 30 fps 512 ticks a frame.
  bytes.writeInt32BE(bytes.readInt32BE(list + 12) + Math.round(skip * 512), list + 12);
  await writeFile(to, bytes);
  return to;
}

/** Which frame of such a clip a picture is, from 1, by its shade. `picture` is an image file or RGB bytes. */
export async function shadeOf(picture: string | Uint8Array): Promise<number> {
  const rgb = typeof picture === 'string' ? await pixels(picture) : picture;
  const mean = rgb.reduce((sum, value) => sum + value, 0) / rgb.length;
  return Math.round((mean * 219) / 255 / STEP) + 1;
}

/** An image file's pixels, as RGB bytes. */
export async function pixels(path: string): Promise<Buffer> {
  return (await run('ffmpeg', ['-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])).stdout;
}
