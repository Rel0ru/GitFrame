/** Getting chosen frames out of a video, with ffmpeg doing the decoding. */

import { availableParallelism } from 'node:os';

import type { ImageFormat } from '../lib/format.ts';
import type { Size } from '../lib/scale.ts';
import { type Clip, type Colours, VIDEO_STREAM } from './clip.ts';
import { run } from './ffmpeg.ts';

/** How to write a decoded frame, in ffmpeg's terms. */
export interface Encoding {
  readonly ext: string;
  readonly codec: readonly string[];
  readonly pixels: string;
  /** Options of the scale filter for the colours this format is stored in; none for RGB. */
  readonly colours: string;
}

export const RAW_RGB: Encoding = { ext: 'rgb', codec: ['-c:v', 'rawvideo'], pixels: 'rgb24', colours: '' };

/** `quality` is in percent, as in the app. */
export function encodingFor(format: ImageFormat, quality: number): Encoding {
  switch (format.id) {
    case 'jpeg': {
      // How much coarser than the standard tables libjpeg, and so a browser,
      // would go for this quality, in percent. ffmpeg's own scale runs from 1,
      // about 90% quality, and gives files the same size at a twentieth of it.
      const coarseness = quality < 50 ? 5000 / quality : 200 - 2 * quality;
      const scale = Math.min(31, Math.max(1, Math.round(coarseness / 20)));
      return {
        ext: format.ext,
        codec: ['-c:v', 'mjpeg', '-qmin', '1', '-q:v', String(scale)],
        pixels: 'yuvj420p',
        colours: ':out_color_matrix=bt601:out_range=full',
      };
    }
    case 'webp':
      return {
        ext: format.ext,
        codec: ['-c:v', 'libwebp', '-quality', String(quality)],
        pixels: 'yuv420p',
        colours: ':out_color_matrix=bt601:out_range=limited',
      };
    default:
      return { ext: format.ext, codec: ['-c:v', 'png'], pixels: 'rgb24', colours: '' };
  }
}

const HDR_TRANSFERS = ['arib-std-b67', 'smpte2084'];
const WIDE_PRIMARIES = ['bt2020', 'smpte432', 'smpte431'];
/** ffmpeg's names for a colour matrix that its scale filter calls something else. */
const MATRICES: Readonly<Record<string, string>> = {
  bt709: 'bt709',
  smpte170m: 'bt601',
  bt470bg: 'bt601',
  fcc: 'fcc',
  smpte240m: 'smpte240m',
  bt2020nc: 'bt2020',
  bt2020c: 'bt2020',
};

/** The filters that turn a decoded picture into standard (sRGB) colour at `size`, as `encoding` stores it. */
export function pictureFilters(colours: Colours, height: number, size: Size, encoding: Encoding): string[] {
  const { transfer, primaries, range } = colours;
  // What a player assumes of a file that doesn't say.
  const matrix = colours.matrix === 'unknown' ? (height >= 720 ? 'bt709' : 'smpte170m') : colours.matrix;
  const source = primaries === 'unknown' ? 'bt2020' : primaries;
  const from = `min=${matrix}:tin=${transfer === 'unknown' ? 'bt709' : transfer}:pin=${source}:rin=${range === 'pc' ? 'full' : 'limited'}`;
  const finish = (input: string): string[] => [
    `scale=${size.width}:${size.height}:flags=lanczos+accurate_rnd+full_chroma_int${input}${encoding.colours}`,
    `format=${encoding.pixels}`,
    'setsar=1',
  ];
  if (HDR_TRANSFERS.includes(transfer)) {
    // Taken straight to 8 bits, HDR comes out flat and grey. This brings its
    // highlights into range, and looks much as Chromium draws the same video.
    return [
      `zscale=${size.width}:${size.height}:filter=lanczos:${from}:t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=iec61966-2-1:m=gbr:r=full',
      'format=gbrp',
      ...finish(''),
    ];
  }
  if (WIDE_PRIMARIES.includes(primaries)) {
    return [`zscale=${from}:p=bt709:t=bt709:m=bt709:r=limited`, ...finish(':in_color_matrix=bt709')];
  }
  const named = MATRICES[matrix];
  return finish(named ? `:in_color_matrix=${named}` : '');
}

/** One ffmpeg process's share of the frames. */
interface Pass {
  /** Runs of neighbouring frames, as the first and last timestamp of each. */
  readonly spans: Array<[first: number, last: number]>;
  readonly raw: boolean;
  /** Where to start decoding, in seconds, or null for the start of the file. */
  readonly seek: number | null;
}

/**
 * How far before the first frame wanted to start. ffmpeg goes to the last
 * keyframe stored before that point, and B-frames make a frame's place in the
 * file differ from its time. This much earlier, the keyframe it lands on is
 * always shown before the frame wanted, which can then be decoded in full.
 */
const LEAD_SECONDS = 1;
/** Frames further apart than this are quicker to reach by starting again than by decoding what is between them. */
const GAP_SECONDS = 4;
/** A process is told which frames to keep in one argument, and Linux allows 128 KB for that. */
const MAX_SPANS = 1000;

function passes(clip: Clip, indices: readonly number[], seeking: boolean): Pass[] {
  const found: Pass[] = [];
  let previous = Number.NaN;
  for (const index of indices) {
    const { pts, raw } = clip.positionOf(index);
    const last = found.at(-1);
    const span = last?.spans.at(-1);
    const near = !seeking || (span && (pts - span[1]) * clip.tick <= GAP_SECONDS);
    if (last && span && last.raw === raw && index === previous + 1) span[1] = pts;
    else if (last && last.raw === raw && near && last.spans.length < MAX_SPANS) last.spans.push([pts, pts]);
    else {
      const from = pts * clip.tick - LEAD_SECONDS;
      found.push({ spans: [[pts, pts]], raw, seek: seeking && from > 0 ? from : null });
    }
    previous = index;
  }
  return found;
}

/** ffmpeg's exit code when too much of a file couldn't be decoded. What could be is still good. */
const TOO_MANY_ERRORS = 69;

export interface DecodeResult {
  /** The files written into the folder, by frame. */
  readonly files: ReadonlyMap<number, string>;
  /** What ffmpeg had to say about the frames that are missing from `files`. */
  readonly complaint: string;
}

/**
 * Decode the frames at `indices` (ascending) into image files in `dir`. Each is
 * found by its timestamp, so it is the frame the clip's timeline says it is or
 * it isn't there.
 */
export async function decodeFrames(
  clip: Clip,
  indices: readonly number[],
  size: Size,
  encoding: Encoding,
  dir: string,
  signal?: AbortSignal,
): Promise<DecodeResult> {
  const wanted = new Map(
    indices.map((index) => {
      const { pts, raw } = clip.positionOf(index);
      return [`${pts}${raw ? 'r' : ''}`, index];
    }),
  );
  const files = new Map<number, string>();
  let complaint = '';
  let count = 0;

  async function decode({ spans, raw, seek }: Pass): Promise<void> {
    const id = (count += 1);
    const keep = spans.map(([first, last]) => (first === last ? `eq(pts,${first})` : `between(pts,${first},${last})`));
    const result = await run(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error',
        ...(raw ? ['-ignore_editlist', '1'] : []),
        // Timestamps as the file has them, whatever its first one is.
        ...(seek === null ? [] : ['-seek_timestamp', '1', '-noaccurate_seek', '-ss', String(seek)]),
        '-copyts', '-i', `file:${clip.path}`, '-map', `0:${VIDEO_STREAM}`,
        '-vf',
        [
          `trim=end_pts=${spans.at(-1)![1] + 1}`,
          `select='${keep.join('+')}'`,
          // Prints the timestamp of each frame kept, in the order they are written.
          'metadata=mode=add:key=kept:value=1',
          "metadata=mode=print:file='pipe\\:1'",
          ...pictureFilters(clip.colours, Math.min(clip.facts.width, clip.facts.height), size, encoding),
        ].join(','),
        '-fps_mode', 'passthrough', ...encoding.codec, '-f', 'image2', `${id}-%d.${encoding.ext}`,
      ],
      { cwd: dir, accept: [TOO_MANY_ERRORS], ...(signal ? { signal } : {}) },
    );
    [...result.stdout.toString().matchAll(/^frame:.*?pts:(-?\d+)/gm)].forEach(([, pts], n) => {
      const index = wanted.get(`${pts}${raw ? 'r' : ''}`);
      if (index !== undefined) files.set(index, `${id}-${n + 1}.${encoding.ext}`);
    });
    if (result.complaint) complaint = result.complaint;
  }

  const first = passes(clip, indices, true);
  // Each process decodes on several threads itself.
  await inParallel(first, Math.max(1, Math.ceil(availableParallelism() / 2)), decode);
  // A frame that can't be decoded from the keyframe before it might be from further back.
  const missing = indices.filter((index) => !files.has(index));
  if (missing.length > 0 && first.some((pass) => pass.seek !== null)) {
    for (const pass of passes(clip, missing, false)) await decode(pass);
  }
  return { files, complaint };
}

async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Encode one picture held in memory as RGB bytes. */
export async function encodeImage(rgb: Uint8Array, size: Size, encoding: Encoding): Promise<Buffer> {
  const { stdout } = await run(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${size.width}x${size.height}`, '-i', 'pipe:0',
      '-vf', `scale=flags=accurate_rnd+full_chroma_int${encoding.colours},format=${encoding.pixels}`,
      ...encoding.codec, '-frames:v', '1', '-f', 'image2pipe', 'pipe:1',
    ],
    { input: rgb },
  );
  return stdout;
}
