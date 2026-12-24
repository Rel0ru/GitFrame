/**
 * In-memory collection of captured frames.
 *
 * Object URLs are released the moment a frame leaves the store — on a phone,
 * leaking a few hundred full-resolution bitmaps is the difference between a
 * working app and a tab the OS kills.
 */

import { findDuplicate, type DuplicateMatch, type GrabIdentity } from './dedupe.js';
import type { ColourMode } from './settings.js';

export interface Frame {
  readonly id: string;
  /** Where the playhead was for the capture: inside the frame, never on its edge. Used to return to it. */
  readonly time: number;
  /**
   * When the captured frame starts showing on the video's timeline: the time
   * the clock showed for it, and the one its labels and file name carry.
   */
  readonly frameTime: number;
  /** Which frame of the clip this is, from 0, and how many the clip has: "frame 54 / 300". */
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly blob: Blob;
  readonly url: string;
  readonly width: number;
  readonly height: number;
  /**
   * File extension for this frame's encoding. Stored per frame because the
   * output format can be changed between captures. File *names* are assigned at
   * export time from each frame's position, so a batch run numbers 001..N in
   * time order rather than inheriting whatever the gallery count happened to be.
   */
  readonly ext: string;
  /** The quality (0.3–1) and colour it was captured with, since the settings can change after. */
  readonly quality: number;
  readonly colour: ColourMode;
  /** Which video this came from, so one clip's timeline can't collide with another's. */
  readonly videoKey: string;
  /** That video's file name, made safe for file names: what this frame is saved as. */
  readonly source: string;
  /** The output settings this was captured with — see `lib/dedupe.ts`. */
  readonly signature: string;
  /** 0–100, higher is sharper (see `lib/sharpness.ts`); `null` if it couldn't be measured. */
  readonly sharpness: number | null;
}

export type StoreListener = (frames: readonly Frame[]) => void;

export interface FrameStoreOptions {
  /** Injected so tests (and non-DOM contexts) don't need `URL`. */
  readonly revokeUrl?: (url: string) => void;
  readonly maxFrames?: number;
}

export const DEFAULT_MAX_FRAMES = 500;

export class FrameStore {
  private frames: Frame[] = [];
  private selected = new Set<string>();
  private listeners = new Set<StoreListener>();
  private counter = 0;
  /**
   * Where each video's frames go in the gallery: in the order the videos were
   * picked (see `rankVideos`), else the order their first frame arrived.
   */
  private videoOrder = new Map<string, number>();
  /** Frames that have been saved or shared out of the app. */
  private saved = new Set<string>();
  private readonly revokeUrl: (url: string) => void;
  private readonly maxFrames: number;

  constructor(options: FrameStoreOptions = {}) {
    this.revokeUrl = options.revokeUrl ?? (() => {});
    this.maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  }

  /** Unique id for the next frame. Monotonic, so sort order is stable. */
  nextId(): string {
    this.counter += 1;
    return `f${this.counter}`;
  }

  get all(): readonly Frame[] {
    return this.frames;
  }

  get count(): number {
    return this.frames.length;
  }

  get isFull(): boolean {
    return this.frames.length >= this.maxFrames;
  }

  get remainingCapacity(): number {
    return Math.max(0, this.maxFrames - this.frames.length);
  }

  get totalBytes(): number {
    return this.frames.reduce((sum, frame) => sum + frame.blob.size, 0);
  }

  isSelected(id: string): boolean {
    return this.selected.has(id);
  }

  get selectedCount(): number {
    return this.selected.size;
  }

  /** Selected frames, or all of them when nothing is explicitly selected. */
  get exportSet(): readonly Frame[] {
    if (this.selected.size === 0) return this.frames;
    return this.frames.filter((frame) => this.selected.has(frame.id));
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.frames);
  }

  /** Add a frame. Returns false (and releases the URL) when at capacity. */
  add(frame: Frame): boolean {
    if (this.isFull) {
      this.revokeUrl(frame.url);
      return false;
    }
    this.push(frame);
    this.sort();
    this.emit();
    return true;
  }

  /** Add several frames at once, emitting a single change. */
  addMany(frames: readonly Frame[]): number {
    let added = 0;
    for (const frame of frames) {
      if (this.isFull) {
        this.revokeUrl(frame.url);
        continue;
      }
      this.push(frame);
      added += 1;
    }
    if (added > 0) {
      this.sort();
      this.emit();
    }
    return added;
  }

  private push(frame: Frame): void {
    this.rank(frame.videoKey);
    this.frames.push(frame);
  }

  private rank(videoKey: string): void {
    if (!this.videoOrder.has(videoKey)) this.videoOrder.set(videoKey, this.videoOrder.size);
  }

  /**
   * Videos just picked, in the order they were picked: their frames go in this
   * order, after any video already known. A video already known keeps its place.
   */
  rankVideos(videoKeys: Iterable<string>): void {
    for (const key of videoKeys) this.rank(key);
    if (this.frames.length === 0) return;
    this.sort();
    this.emit();
  }

  /** One video's frames together, videos in pick order (see `rankVideos`), each in time order. */
  private sort(): void {
    const order = (frame: Frame): number => this.videoOrder.get(frame.videoKey) ?? 0;
    this.frames.sort((a, b) => order(a) - order(b) || a.time - b.time || a.id.localeCompare(b.id));
  }

  get(id: string): Frame | undefined {
    return this.frames.find((frame) => frame.id === id);
  }

  /**
   * The already-captured frame `candidate` would duplicate, if any.
   *
   * A linear scan: the store is capped at a few hundred frames and this runs
   * once per grab, so an index would cost more to keep correct than it saves.
   */
  findDuplicate(candidate: GrabIdentity): DuplicateMatch<Frame> | null {
    return findDuplicate(this.frames, candidate);
  }

  remove(id: string): boolean {
    const index = this.frames.findIndex((frame) => frame.id === id);
    if (index === -1) return false;
    const [frame] = this.frames.splice(index, 1);
    if (frame) this.revokeUrl(frame.url);
    this.selected.delete(id);
    this.emit();
    return true;
  }

  removeSelected(): number {
    if (this.selected.size === 0) return 0;
    const doomed = this.frames.filter((frame) => this.selected.has(frame.id));
    this.frames = this.frames.filter((frame) => !this.selected.has(frame.id));
    for (const frame of doomed) this.revokeUrl(frame.url);
    this.selected.clear();
    this.emit();
    return doomed.length;
  }

  clear(): void {
    if (this.frames.length === 0) return;
    for (const frame of this.frames) this.revokeUrl(frame.url);
    this.frames = [];
    this.videoOrder.clear();
    this.selected.clear();
    this.saved.clear();
    this.emit();
  }

  /**
   * Remove frames without releasing their URLs, so they can be put back with
   * `addMany` (an undo). The caller releases them once they are gone for good.
   * Saved marks are kept, so a frame put back is still marked saved.
   */
  take(ids: Iterable<string>): Frame[] {
    const doomed = new Set(ids);
    const taken = this.frames.filter((frame) => doomed.has(frame.id));
    if (taken.length === 0) return [];
    this.frames = this.frames.filter((frame) => !doomed.has(frame.id));
    for (const frame of taken) this.selected.delete(frame.id);
    this.emit();
    return taken;
  }

  /** Mark frames as saved or shared out of the app. */
  markSaved(ids: Iterable<string>): void {
    let changed = false;
    for (const id of ids) {
      if (this.saved.has(id) || !this.frames.some((frame) => frame.id === id)) continue;
      this.saved.add(id);
      changed = true;
    }
    if (changed) this.emit();
  }

  isSaved(id: string): boolean {
    return this.saved.has(id);
  }

  /** Frames that haven't been saved or shared yet. */
  get unsavedCount(): number {
    return this.frames.filter((frame) => !this.saved.has(frame.id)).length;
  }

  /** Frames that have been saved or shared. */
  get savedCount(): number {
    return this.frames.length - this.unsavedCount;
  }

  /** Select exactly the frames not yet saved. */
  selectUnsaved(): void {
    this.selectExactly((frame) => !this.saved.has(frame.id));
  }

  /** Select exactly the frames already saved. */
  selectSaved(): void {
    this.selectExactly((frame) => this.saved.has(frame.id));
  }

  /** Every frame is selected (and there is at least one). */
  get allSelected(): boolean {
    return this.frames.length > 0 && this.selected.size === this.frames.length;
  }

  /** The selection is exactly the saved frames (and there is at least one). */
  get savedSelected(): boolean {
    return this.selectionIs((frame) => this.saved.has(frame.id));
  }

  /** The selection is exactly the frames not yet saved (and there is at least one). */
  get unsavedSelected(): boolean {
    return this.selectionIs((frame) => !this.saved.has(frame.id));
  }

  private selectExactly(wanted: (frame: Frame) => boolean): void {
    this.selected.clear();
    for (const frame of this.frames) if (wanted(frame)) this.selected.add(frame.id);
    this.emit();
  }

  private selectionIs(wanted: (frame: Frame) => boolean): boolean {
    if (this.selected.size === 0) return false;
    return this.frames.every((frame) => wanted(frame) === this.selected.has(frame.id));
  }

  toggleSelection(id: string): boolean {
    if (this.selected.has(id)) {
      this.selected.delete(id);
    } else if (this.frames.some((frame) => frame.id === id)) {
      this.selected.add(id);
    } else {
      return false;
    }
    this.emit();
    return true;
  }

  selectAll(): void {
    for (const frame of this.frames) this.selected.add(frame.id);
    this.emit();
  }

  clearSelection(): void {
    if (this.selected.size === 0) return;
    this.selected.clear();
    this.emit();
  }
}
