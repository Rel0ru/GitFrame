import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { FrameStore, type Frame } from '../src/lib/store.js';

function makeFrame(
  store: FrameStore,
  time: number,
  size = 10,
  identity: { videoKey?: string; signature?: string } = {},
): Frame {
  return {
    id: store.nextId(),
    time,
    frameTime: time,
    frameIndex: 0,
    frameCount: 1,
    blob: new Blob([new Uint8Array(size)]),
    url: `blob:${time}`,
    width: 100,
    height: 50,
    ext: 'jpg',
    videoKey: identity.videoKey ?? 'clip',
    source: identity.videoKey ?? 'clip',
    quality: 0.92,
    colour: 'srgb',
    signature: identity.signature ?? 'jpeg:0.92:1920:none',
    sharpness: null,
  };
}

describe('FrameStore', () => {
  let revoke: Mock<(url: string) => void>;
  let store: FrameStore;

  beforeEach(() => {
    revoke = vi.fn<(url: string) => void>();
    store = new FrameStore({ revokeUrl: revoke });
  });

  it('issues monotonic ids', () => {
    expect(store.nextId()).toBe('f1');
    expect(store.nextId()).toBe('f2');
  });

  it('keeps frames sorted by time regardless of capture order', () => {
    store.add(makeFrame(store, 5));
    store.add(makeFrame(store, 1));
    store.add(makeFrame(store, 3));
    expect(store.all.map((frame) => frame.time)).toEqual([1, 3, 5]);
  });

  it('keeps each video\'s frames together, videos in the order first grabbed from', () => {
    store.add(makeFrame(store, 5, 10, { videoKey: 'beach' }));
    store.add(makeFrame(store, 1, 10, { videoKey: 'dog' }));
    store.addMany([makeFrame(store, 2, 10, { videoKey: 'beach' }), makeFrame(store, 9, 10, { videoKey: 'dog' })]);
    store.add(makeFrame(store, 0, 10, { videoKey: 'cat' }));
    expect(store.all.map((frame) => `${frame.videoKey}@${frame.time}`)).toEqual(['beach@2', 'beach@5', 'dog@1', 'dog@9', 'cat@0']);
    // After clearing, the next video grabbed from comes first.
    store.clear();
    store.add(makeFrame(store, 3, 10, { videoKey: 'dog' }));
    store.add(makeFrame(store, 1, 10, { videoKey: 'beach' }));
    expect(store.all.map((frame) => frame.videoKey)).toEqual(['dog', 'beach']);
  });

  it('orders videos as they were picked, after any video already in the gallery', () => {
    const listener = vi.fn();
    store.subscribe(listener);
    // Nothing in the gallery yet: ranking alone changes nothing to show.
    store.rankVideos(['beach', 'dog', 'cat']);
    expect(listener).not.toHaveBeenCalled();
    store.add(makeFrame(store, 4, 10, { videoKey: 'cat' }));
    store.add(makeFrame(store, 2, 10, { videoKey: 'dog' }));
    store.add(makeFrame(store, 7, 10, { videoKey: 'beach' }));
    store.add(makeFrame(store, 1, 10, { videoKey: 'beach' }));
    expect(store.all.map((frame) => `${frame.videoKey}@${frame.time}`)).toEqual([
      'beach@1',
      'beach@7',
      'dog@2',
      'cat@4',
    ]);
    // A later pick goes after; a video picked again keeps its place.
    store.add(makeFrame(store, 0, 10, { videoKey: 'bird' }));
    listener.mockClear();
    store.rankVideos(['fish', 'dog']);
    expect(listener).toHaveBeenCalledTimes(1);
    store.add(makeFrame(store, 3, 10, { videoKey: 'fish' }));
    expect(store.all.map((frame) => frame.videoKey)).toEqual(['beach', 'beach', 'dog', 'cat', 'bird', 'fish']);
  });

  it('takes frames out without releasing their URLs, and puts them back', () => {
    const frames = [makeFrame(store, 1), makeFrame(store, 2), makeFrame(store, 3)];
    store.addMany(frames);
    store.toggleSelection(frames[1]!.id);
    const taken = store.take([frames[1]!.id, 'missing']);
    expect(taken).toEqual([frames[1]]);
    expect(store.count).toBe(2);
    expect(store.selectedCount).toBe(0);
    expect(revoke).not.toHaveBeenCalled();
    expect(store.take(['missing'])).toEqual([]);
    store.addMany(taken);
    expect(store.all.map((frame) => frame.time)).toEqual([1, 2, 3]);
  });

  it('marks frames saved, counts and selects the rest, and forgets on clear', () => {
    const frames = [makeFrame(store, 1), makeFrame(store, 2), makeFrame(store, 3)];
    store.addMany(frames);
    const listener = vi.fn();
    store.subscribe(listener);
    store.markSaved([frames[0]!.id, 'missing']);
    expect(listener).toHaveBeenCalledTimes(1);
    store.markSaved([frames[0]!.id]); // already saved: no change
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.isSaved(frames[0]!.id)).toBe(true);
    expect(store.unsavedCount).toBe(2);
    expect(store.savedCount).toBe(1);
    store.selectUnsaved();
    expect(frames.map((frame) => store.isSelected(frame.id))).toEqual([false, true, true]);
    expect(store.unsavedSelected).toBe(true);
    expect(store.savedSelected).toBe(false);
    expect(store.allSelected).toBe(false);
    store.selectSaved();
    expect(frames.map((frame) => store.isSelected(frame.id))).toEqual([true, false, false]);
    expect(store.savedSelected).toBe(true);
    expect(store.unsavedSelected).toBe(false);
    // A selection that only overlaps the saved set is not "the saved frames".
    store.toggleSelection(frames[1]!.id);
    expect(store.savedSelected).toBe(false);
    store.selectAll();
    expect(store.allSelected).toBe(true);
    store.clear();
    expect(store.isSaved(frames[0]!.id)).toBe(false);
  });

  it('notifies subscribers and can unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.add(makeFrame(store, 1));
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.add(makeFrame(store, 2));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('reports totals', () => {
    store.add(makeFrame(store, 1, 100));
    store.add(makeFrame(store, 2, 250));
    expect(store.count).toBe(2);
    expect(store.totalBytes).toBe(350);
  });

  it('refuses frames past capacity and releases their URLs', () => {
    const small = new FrameStore({ revokeUrl: revoke, maxFrames: 2 });
    expect(small.add(makeFrame(small, 1))).toBe(true);
    expect(small.add(makeFrame(small, 2))).toBe(true);
    expect(small.isFull).toBe(true);
    expect(small.remainingCapacity).toBe(0);

    const rejected = makeFrame(small, 3);
    expect(small.add(rejected)).toBe(false);
    expect(revoke).toHaveBeenCalledWith(rejected.url);
    expect(small.count).toBe(2);
  });

  it('adds many frames in one notification and stops at capacity', () => {
    const small = new FrameStore({ revokeUrl: revoke, maxFrames: 2 });
    const listener = vi.fn();
    small.subscribe(listener);

    const added = small.addMany([
      makeFrame(small, 3),
      makeFrame(small, 1),
      makeFrame(small, 2),
    ]);

    expect(added).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(small.all.map((f) => f.time)).toEqual([1, 3]);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('does not notify when addMany adds nothing', () => {
    const full = new FrameStore({ revokeUrl: revoke, maxFrames: 0 });
    const listener = vi.fn();
    full.subscribe(listener);
    expect(full.addMany([makeFrame(full, 1)])).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });

  it('finds and removes frames, releasing their URLs', () => {
    const frame = makeFrame(store, 1);
    store.add(frame);
    expect(store.get(frame.id)).toBe(frame);
    expect(store.get('missing')).toBeUndefined();

    expect(store.remove(frame.id)).toBe(true);
    expect(revoke).toHaveBeenCalledWith(frame.url);
    expect(store.remove(frame.id)).toBe(false);
  });

  it('toggles selection and ignores unknown ids', () => {
    const frame = makeFrame(store, 1);
    store.add(frame);

    expect(store.toggleSelection(frame.id)).toBe(true);
    expect(store.isSelected(frame.id)).toBe(true);
    expect(store.selectedCount).toBe(1);

    expect(store.toggleSelection(frame.id)).toBe(true);
    expect(store.isSelected(frame.id)).toBe(false);

    expect(store.toggleSelection('nope')).toBe(false);
  });

  it('exports everything when nothing is selected, and the selection otherwise', () => {
    const a = makeFrame(store, 1);
    const b = makeFrame(store, 2);
    store.add(a);
    store.add(b);

    expect(store.exportSet).toHaveLength(2);
    store.toggleSelection(b.id);
    expect(store.exportSet).toEqual([b]);
  });

  it('selects and clears the whole set', () => {
    // With nothing in the gallery, nothing counts as all, saved or unsaved selected.
    expect(store.allSelected).toBe(false);
    expect(store.savedSelected).toBe(false);
    expect(store.unsavedSelected).toBe(false);
    store.add(makeFrame(store, 1));
    store.add(makeFrame(store, 2));

    store.selectAll();
    expect(store.selectedCount).toBe(2);

    store.clearSelection();
    expect(store.selectedCount).toBe(0);
    // A no-op clear must not emit.
    const listener = vi.fn();
    store.subscribe(listener);
    store.clearSelection();
    expect(listener).not.toHaveBeenCalled();
  });

  it('removes only the selected frames', () => {
    const a = makeFrame(store, 1);
    const b = makeFrame(store, 2);
    store.add(a);
    store.add(b);
    store.toggleSelection(a.id);

    expect(store.removeSelected()).toBe(1);
    expect(store.all).toEqual([b]);
    expect(revoke).toHaveBeenCalledWith(a.url);
    expect(store.removeSelected()).toBe(0);
  });

  it('clears everything and releases every URL', () => {
    store.add(makeFrame(store, 1));
    store.add(makeFrame(store, 2));
    store.clear();
    expect(store.count).toBe(0);
    expect(revoke).toHaveBeenCalledTimes(2);

    // Clearing an empty store must not emit.
    const listener = vi.fn();
    store.subscribe(listener);
    store.clear();
    expect(listener).not.toHaveBeenCalled();
  });

  it('works without a revoke hook', () => {
    const bare = new FrameStore();
    const frame = makeFrame(bare, 1);
    bare.add(frame);
    expect(() => bare.clear()).not.toThrow();
  });

  describe('findDuplicate', () => {
    const candidate = (time: number, signature = 'jpeg:0.92:1920:none') => ({
      videoKey: 'clip',
      frameTime: time,
      signature,
    });

    it('finds a frame already captured at that moment', () => {
      const frame = makeFrame(store, 1);
      store.add(frame);
      expect(store.findDuplicate(candidate(1))).toEqual({ frame, kind: 'exact' });
    });

    it('distinguishes a re-grab at other settings', () => {
      store.add(makeFrame(store, 1));
      expect(store.findDuplicate(candidate(1, 'png:-:720:none'))?.kind).toBe('settings');
    });

    it('returns null for a moment not yet captured', () => {
      store.add(makeFrame(store, 1));
      expect(store.findDuplicate(candidate(2))).toBeNull();
    });

    it('stops matching a frame once it is removed', () => {
      const frame = makeFrame(store, 1);
      store.add(frame);
      store.remove(frame.id);
      expect(store.findDuplicate(candidate(1))).toBeNull();
    });
  });
});
