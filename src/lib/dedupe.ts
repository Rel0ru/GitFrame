/**
 * Duplicate-grab detection.
 *
 * A grab is identified by the video it came from plus the frame it shows,
 * named by the time that frame starts — never by comparing pixels, which would
 * cost a full decode per candidate on a phone. The playhead is not used: the
 * scrubber leaves it anywhere inside a frame and batch runs put it at the
 * middle, so two captures of one frame would have different playheads.
 *
 * Frame times are matched within a fixed tolerance rather than by exact float
 * equality, so that arithmetic on the same frame's time always matches. The tolerance
 * is deliberately *not* derived from the fps setting: that value is typed by the
 * user, not read from the file, and a window of `1/fps` would be wider than a
 * real frame on any clip whose true rate is higher — merging two genuinely
 * different frames into one "duplicate". One millisecond is below the 4.17ms
 * duration of a frame at MAX_FPS (240), so no two distinct frames the app can
 * address ever fall inside one window.
 */

import { qualityFor, formatById } from './format.ts';
import type { Settings } from './settings.ts';
import { isUsableTime } from './time.ts';

/** Timeline distance within which two grabs are the same frame. Seconds. */
export const DUPLICATE_TOLERANCE_SECONDS = 0.001;

/** The `File` fields used to tell one loaded video from another. */
export interface VideoSource {
  readonly name?: unknown;
  readonly size?: unknown;
}

/**
 * Stable identifier for a loaded video: its byte size and file name.
 *
 * Re-loading the same file later in the session reproduces the key, which is
 * what keeps one video's frames together in the gallery and lets the duplicate
 * check survive a change of video and back again. The modification time is
 * left out: Safari re-reads it on every access and, when it can't read the
 * file's date, returns the current time, so one video got a new key each time
 * it was loaded. Two different videos with the same name and the same size to
 * the byte are not a real case.
 *
 * Size leads so that a name containing the separator can't be read as
 * another field.
 */
export function videoKeyFor(source: VideoSource | null | undefined): string {
  if (!source) return '';
  const name = typeof source.name === 'string' ? source.name : '';
  const size = typeof source.size === 'number' && Number.isFinite(source.size) ? Math.floor(source.size) : -1;
  return `${size}:${name}`;
}

/**
 * Everything about the current settings that changes the bytes a capture
 * produces. The gallery holds one copy of a frame whatever the settings; the
 * signature tells an identical capture from one at other settings.
 */
export function outputSignature(settings: Settings): string {
  const format = formatById(settings.formatId);
  const quality = qualityFor(format, settings.quality);
  // Wide colour is a different file; standard colour adds nothing, so
  // signatures from before the option existed still match.
  const colour = settings.colour === 'p3' ? ':p3' : '';
  return `${format.id}:${quality === undefined ? '-' : quality.toFixed(2)}:${Math.max(
    0,
    Math.floor(settings.maxEdge),
  )}${colour}`;
}

/** The parts of a capture that decide whether it duplicates another. */
export interface GrabIdentity {
  readonly videoKey: string;
  /** When the captured frame starts showing (see `Frame.frameTime`). */
  readonly frameTime: number;
  readonly signature: string;
}

/** `exact` means byte-for-byte the same capture; `settings` means same moment, different output. */
export type DuplicateKind = 'exact' | 'settings';

export interface DuplicateMatch<T> {
  readonly frame: T;
  readonly kind: DuplicateKind;
}

/** True when two grabs address the same moment of the same video. */
export function isSameMoment(
  a: GrabIdentity,
  b: GrabIdentity,
  tolerance: number = DUPLICATE_TOLERANCE_SECONDS,
): boolean {
  // An empty key means the video couldn't be identified. Two unidentified
  // grabs are not evidence of a duplicate, and warning on one would be worse
  // than missing it.
  if (a.videoKey === '' || a.videoKey !== b.videoKey) return false;
  if (!isUsableTime(a.frameTime) || !isUsableTime(b.frameTime)) return false;
  return Math.abs(a.frameTime - b.frameTime) <= tolerance;
}

/**
 * Find an already-captured frame that `candidate` duplicates.
 *
 * An `exact` match wins over a `settings` one wherever both exist, so the
 * message names the stronger case. Among equals the nearest in time is picked,
 * which is the frame the user most likely means.
 */
export function findDuplicate<T extends GrabIdentity>(
  frames: readonly T[],
  candidate: GrabIdentity,
  tolerance: number = DUPLICATE_TOLERANCE_SECONDS,
): DuplicateMatch<T> | null {
  let best: DuplicateMatch<T> | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;

  for (const frame of frames) {
    if (!isSameMoment(frame, candidate, tolerance)) continue;
    const kind: DuplicateKind = frame.signature === candidate.signature ? 'exact' : 'settings';
    const delta = Math.abs(frame.frameTime - candidate.frameTime);
    const better = best === null || (kind === 'exact' && best.kind === 'settings') || (kind === best.kind && delta < bestDelta);
    if (better) {
      best = { frame, kind };
      bestDelta = delta;
    }
  }

  return best;
}
