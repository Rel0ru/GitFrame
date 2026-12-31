/** Frames of a clip as image files: handed back, or saved in a folder with a manifest. */

import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { type ImageFormat, formatById } from '../lib/format.ts';
import { frameFileName, sanitizeBaseName } from '../lib/naming.ts';
import { fitToMaxEdge } from '../lib/scale.ts';
import { type FailedFrame, type FrameFacts, MANIFEST_NAME, type Manifest, type ManifestFile, buildManifest, manifestText } from '../lib/script.ts';
import type { Clip } from './clip.ts';
import { decodeFrames, encodingFor } from './decode.ts';

export interface ImageSettings {
  /** `png`, `jpeg` or `webp`. */
  readonly format: string;
  /** Percent. PNG ignores it. */
  readonly quality: number;
  /** Longest edge in pixels; 0 keeps the original size. */
  readonly maxEdge: number;
}

/** Work with a folder that is gone afterwards. */
export async function withTempDir<T>(parent: string, work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(parent, '.gitframe-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** When a frame starts, as the app's clock shows it: a cut first frame starts before 0. */
export function startOf(clip: Clip, index: number): number {
  return Math.max(0, clip.timeline.startOf(index));
}

export function failuresOf(clip: Clip, missing: readonly number[], complaint: string): FailedFrame[] {
  return missing.map((index) => ({
    frameIndex: index,
    frameNumber: index + 1,
    startTime: startOf(clip, index),
    message: complaint || 'ffmpeg found no such frame',
  }));
}

/**
 * Decode frames into image files in `dir`, and describe each as the app does.
 * Resolves to the facts of those there are, with where each file is.
 */
async function writeImages(
  clip: Clip,
  indices: readonly number[],
  { format: id, quality, maxEdge }: ImageSettings,
  dir: string,
  signal?: AbortSignal,
): Promise<{ images: Array<{ facts: FrameFacts; path: string }>; failed: FailedFrame[] }> {
  const format: ImageFormat = formatById(id);
  const size = fitToMaxEdge(clip.facts, maxEdge);
  const { files, complaint } = await decodeFrames(clip, indices, size, encodingFor(format, quality), dir, signal);
  const images = [];
  for (const [index, file] of [...files].sort(([a], [b]) => a - b)) {
    const path = join(dir, file);
    images.push({
      path,
      facts: {
        clip: clip.facts.id,
        frameIndex: index,
        frameNumber: index + 1,
        frameCount: clip.facts.frameCount,
        startTime: startOf(clip, index),
        captureTime: clip.timeline.centreOf(index),
        ...size,
        bytes: (await stat(path)).size,
        format: format.id,
        mime: format.mime,
        quality: format.lossy ? quality : null,
        colour: 'srgb' as const,
      },
    });
  }
  return { images, failed: failuresOf(clip, indices.filter((index) => !files.has(index)), complaint) };
}

/** Frames with their image files' contents. */
export async function readFrames(
  clip: Clip,
  indices: readonly number[],
  settings: ImageSettings,
  signal?: AbortSignal,
): Promise<{ frames: Array<{ facts: FrameFacts; bytes: Buffer }>; failed: FailedFrame[] }> {
  return withTempDir(tmpdir(), async (dir) => {
    const { images, failed } = await writeImages(clip, indices, settings, dir, signal);
    return { frames: await Promise.all(images.map(async ({ facts, path }) => ({ facts, bytes: await readFile(path) }))), failed };
  });
}

export interface SavedFrames {
  /** Absolute. */
  readonly folder: string;
  readonly manifest: string;
  readonly files: readonly ManifestFile[];
  readonly failed: readonly FailedFrame[];
}

/** The folder frames are saved in when none is named: `clip_frames`, as the app calls its ZIP. */
export const defaultFolder = (clip: Clip): string => `${sanitizeBaseName(clip.facts.name)}_frames`;

/**
 * Save frames in `folder` under the names the app gives them, with a manifest.
 * A folder that has some already gets these added: the manifest describes
 * everything GitFrame has put there.
 */
export async function saveFrames(
  clip: Clip,
  indices: readonly number[],
  settings: ImageSettings,
  folder: string = defaultFolder(clip),
  signal?: AbortSignal,
): Promise<SavedFrames> {
  const into = resolve(folder);
  await mkdir(into, { recursive: true });
  const before = await readManifest(clip, into);
  return withTempDir(into, async (dir) => {
    const { images, failed } = await writeImages(clip, indices, settings, dir, signal);
    const files: ManifestFile[] = [];
    for (const { facts, path } of images) {
      const file = frameFileName({
        base: sanitizeBaseName(clip.facts.name),
        frameIndex: facts.frameIndex,
        frameCount: facts.frameCount,
        time: facts.startTime,
        ext: formatById(facts.format).ext,
      });
      await rename(path, join(into, file));
      files.push({ file, ...facts });
    }

    const saved = new Set(files.map(({ file }) => file));
    const present = new Set(await readdir(into));
    const kept = (before?.files ?? []).filter(({ file }) => present.has(file) && !saved.has(file));
    const all = [...kept, ...files].sort((a, b) => a.clip.localeCompare(b.clip) || a.frameIndex - b.frameIndex);
    const clips = new Map([...(before?.clips ?? []), clip.facts].map((facts) => [facts.id, facts]));
    const manifest = join(into, MANIFEST_NAME);
    await writeFile(join(dir, MANIFEST_NAME), manifestText(buildManifest(all, clips)));
    await rename(join(dir, MANIFEST_NAME), manifest);
    return { folder: into, manifest, files, failed };
  });
}

/** The manifest already in a folder, or null. Throws if adding this clip's frames to it would mix things up. */
async function readManifest(clip: Clip, folder: string): Promise<Manifest | null> {
  const path = join(folder, MANIFEST_NAME);
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return null;
  let manifest: Manifest | null = null;
  try {
    manifest = JSON.parse(text) as Manifest;
  } catch {
    // Not ours, then.
  }
  if (manifest?.generator !== 'GitFrame' || !Array.isArray(manifest.files) || !Array.isArray(manifest.clips)) {
    throw new Error(`${path} is not GitFrame's, and would be overwritten: choose another folder`);
  }
  for (const { id, name, cutFrame } of manifest.clips) {
    if (id === clip.facts.id && cutFrame !== clip.facts.cutFrame) {
      throw new Error(`${folder} has frames of this clip numbered with its cut frame ${cutFrame}: choose another folder`);
    }
    if (id !== clip.facts.id && sanitizeBaseName(name) === sanitizeBaseName(clip.facts.name)) {
      throw new Error(`${folder} has frames of another video called ${name}: choose another folder`);
    }
  }
  return manifest;
}
