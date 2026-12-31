#!/usr/bin/env node
/** The command-line tool: a clip's facts, frames as image files, and contact sheets. */

import { writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { type ParseArgsConfig, parseArgs } from 'node:util';

import { IMAGE_FORMATS } from '../lib/format.ts';
import { sanitizeBaseName } from '../lib/naming.ts';
import { DEFAULT_SHEET_FRAMES } from '../lib/sheet.ts';
import { openClip } from './clip.ts';
import { saveFrames } from './frames.ts';
import { type Selection, UsageError, pickFrames } from './pick.ts';
import { contactSheet } from './sheet.ts';

const USAGE = `Usage: node src/cli/gitframe.ts <command> <video> [options]

  info      Print what is known about the video
  extract   Save frames as image files, with a manifest.json describing them
  sheet     Save one image with a grid of small frames, each with its number and time

Which frames (extract needs one of these; sheet takes --count 24 without):
  --frames 1,54,100-120   by number, as the app shows them
  --times 1.5,0:02.500    the frame on show at each time
  --count 12              this many, spread evenly
  --interval 0.5          one every so many seconds
  --every-frame           all of them
  --start 2 --end 0:08.5  the range for the last three; on its own, every frame in it

Output:
  --out <path>            the folder for extract (<video>_frames), the image for sheet (<video>_sheet.jpg)
  --format jpeg           png, jpeg or webp; a sheet goes by the name given to --out
  --quality 85            percent, for jpeg and webp
  --max-edge 720          longest edge in pixels; 0, the default for extract, keeps the original size

  --cut-frame counted     for a video trimmed part-way into a frame: number its frames as
                          Safari and the iPhone do. Without it, as ffmpeg and Chromium do.

Results are printed as JSON. Needs ffmpeg 5.1 or later.
`;

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const SELECTION = { frames: text, times: text, count: text, interval: text, 'every-frame': flag, start: text, end: text };
/** The options each command takes. */
const COMMANDS: Readonly<Record<string, NonNullable<ParseArgsConfig['options']>>> = {
  info: { 'cut-frame': text },
  extract: { ...SELECTION, 'cut-frame': text, out: text, format: text, quality: text, 'max-edge': text },
  sheet: { ...SELECTION, 'cut-frame': text, out: text, 'max-edge': text },
};

type Values = Readonly<Record<string, string | boolean | undefined>>;

function numberFrom(values: Values, name: string, min: number, max = Number.POSITIVE_INFINITY): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  const number = value === '' ? Number.NaN : Number(value);
  if (number >= min && number <= max) return number;
  throw new UsageError(`--${name} has to be a number${max === Number.POSITIVE_INFINITY ? ` of ${min} or more` : ` from ${min} to ${max}`}, not "${value}"`);
}

function oneOf<T extends string>(values: Values, name: string, allowed: readonly T[]): T | undefined {
  const value = values[name] as T | undefined;
  if (value === undefined || allowed.includes(value)) return value;
  throw new UsageError(`--${name} has to be one of ${allowed.join(', ')}, not "${value}"`);
}

function selectionFrom(values: Values): Selection {
  return {
    frames: values.frames as string | undefined,
    times: values.times as string | undefined,
    count: numberFrom(values, 'count', 1),
    interval: numberFrom(values, 'interval', 0),
    everyFrame: values['every-frame'] as boolean | undefined,
    start: values.start as string | undefined,
    end: values.end as string | undefined,
  };
}

/** Run a command line. Resolves to what to print, and whether all that was asked for was done. */
export async function runCommand(args: readonly string[]): Promise<{ output: string; complete: boolean }> {
  const [command, ...rest] = args;
  if (command === undefined || command === 'help' || args.includes('--help')) return { output: USAGE, complete: true };
  const options = COMMANDS[command];
  if (!options) throw new UsageError(`There is no command "${command}": the commands are ${Object.keys(COMMANDS).join(', ')}`);
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: rest, options, allowPositionals: true }) as { values: Values; positionals: string[] });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  if (positionals.length !== 1) throw new UsageError(`${command} takes one video, not ${positionals.length}`);

  const clip = await openClip(positionals[0]!, oneOf(values, 'cut-frame', ['dropped', 'counted']));
  const print = (result: unknown, complete = true): { output: string; complete: boolean } => ({
    output: `${JSON.stringify(result, null, 2)}\n`,
    complete,
  });
  if (command === 'info') return print(clip.facts);

  const maxEdge = numberFrom(values, 'max-edge', 0);
  const selection = selectionFrom(values);
  if (command === 'extract') {
    const settings = {
      format: oneOf(values, 'format', IMAGE_FORMATS.map((format) => format.id)) ?? 'jpeg',
      quality: numberFrom(values, 'quality', 1, 100) ?? 85,
      maxEdge: maxEdge ?? 0,
    };
    const { files, failed, ...where } = await saveFrames(clip, pickFrames(clip, selection), settings, values.out as string | undefined);
    return print({ ...where, saved: files.length, failed }, failed.length === 0);
  }

  const out = resolve((values.out as string | undefined) ?? `${sanitizeBaseName(clip.facts.name)}_sheet.jpg`);
  const format = IMAGE_FORMATS.find(({ ext, id }) => [ext, id].includes(extname(out).slice(1).toLowerCase()));
  if (!format) throw new UsageError('--out has to end in .jpg, .png or .webp');
  const chosen = ['frames', 'times', 'count', 'interval', 'every-frame'].some((name) => values[name] !== undefined);
  const indices = pickFrames(clip, chosen ? selection : { ...selection, count: DEFAULT_SHEET_FRAMES });
  const { bytes, width, height, frames, failed } = await contactSheet(clip, indices, {
    format: format.id,
    ...(maxEdge ? { maxEdge } : {}),
  });
  await writeFile(out, bytes);
  return print({ file: out, width, height, frames, failed }, failed.length === 0);
}

/* c8 ignore start -- the process around runCommand, run for real in test/cli.test.ts */
if (import.meta.main) {
  try {
    const { output, complete } = await runCommand(process.argv.slice(2));
    process.stdout.write(output);
    if (!complete) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
/* c8 ignore stop */
