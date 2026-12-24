/** Browser entry point. Wires the real browser APIs into the controller. */

import { type ScriptApi, settingsFromQuery } from '../lib/script.js';
import { createApp, type AppHandle, type ShareCandidate, type ShareOutcome } from './ui.js';

/**
 * Save a blob to the device.
 *
 * The object URL is released on a timer rather than immediately — Safari
 * cancels the download if the URL dies before the save sheet appears.
 */
export function downloadBlob(doc: Document, blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  doc.body.appendChild(anchor);
  anchor.click();
  doc.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Offer frames to the OS share sheet via the Web Share API (Level 2, files).
 * This is what gets a phone user to "Save Image" / "Save N Images" straight
 * into their photo library instead of the browser's Files download.
 *
 * Feature-detected rather than UA-sniffed: iOS Safari, Android Chrome, and a
 * few desktop browsers support it; Firefox and most of desktop do not, and
 * `canShare` is the only reliable way to know before trying — it's also what
 * catches a batch that's too large or too numerous for the platform's limits.
 */
export async function shareFiles(files: readonly ShareCandidate[]): Promise<ShareOutcome> {
  const shareable = toShareable(files);
  if (!shareable) return 'unsupported';

  try {
    await navigator.share({ files: shareable });
    return 'shared';
  } catch (error) {
    // The user backing out of the share sheet is not a failure to fall back
    // from — falling back would silently start a download right after they
    // said no. Safari also reports a file it couldn't read as an AbortError
    // ("Abort due to error while reading files."); nobody backed out of that.
    if (error instanceof DOMException && error.name === 'AbortError' && !/reading files/i.test(error.message)) {
      return 'cancelled';
    }
    return 'unsupported';
  }
}

/** Whether the share sheet would take these files, without opening it. */
export function canShareFiles(files: readonly ShareCandidate[]): boolean {
  return toShareable(files) !== null;
}

/** The files as the share sheet takes them, or null where it won't. */
function toShareable(files: readonly ShareCandidate[]): File[] | null {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return null;
  try {
    const shareable = files.map(
      (file) => new File([file.blob], file.filename, { type: file.blob.type || 'application/octet-stream' }),
    );
    return navigator.canShare({ files: shareable }) ? shareable : null;
  } catch {
    return null;
  }
}

/**
 * Hold a screen wake lock (iOS 16.4+). Returns the release function, or null
 * where the API is missing or the request is refused — low-power mode refuses
 * it, for one.
 */
export async function keepAwake(): Promise<(() => void) | null> {
  if (!('wakeLock' in navigator)) return null;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    return () => {
      sentinel.release().catch(() => {});
    };
  } catch {
    return null;
  }
}

declare global {
  interface Window {
    /** For scripts driving the page; see "Driving GitFrame from a script" in CLAUDE.md. */
    gitframe?: ScriptApi;
  }
}

export function bootstrap(doc: Document, view: Window = window): AppHandle {
  const { settings: initialSettings, problems } = settingsFromQuery(view.location.search);
  for (const problem of problems) console.warn(`GitFrame link ignored a setting: ${problem}`);
  const app = createApp({
    initialSettings,
    document: doc,
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    triggerDownload: (blob, filename) => downloadBlob(doc, blob, filename),
    shareFiles,
    canShareFiles,
    keepAwake,
  });
  view.gitframe = app.script;
  return app;
}

/* c8 ignore start -- browser-only bootstrap, exercised by hand not by tests */
if (typeof document !== 'undefined' && document.getElementById('empty-state')) {
  bootstrap(document);
}
/* c8 ignore stop */
