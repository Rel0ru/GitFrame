import { describe, expect, it } from 'vitest';

import { MAX_SHARE_BYTES, shareParts } from '../src/lib/share.js';

const sized = (...sizes: number[]) => sizes.map((size) => ({ blob: { size } }));
const sizesOf = (parts: ReadonlyArray<ReadonlyArray<{ blob: { size: number } }>>): number[][] =>
  parts.map((part) => part.map((item) => item.blob.size));

describe('shareParts', () => {
  it('keeps a small export in one part', () => {
    expect(sizesOf(shareParts(sized(3, 3, 4), 10))).toEqual([[3, 3, 4]]);
  });

  it('splits in order, never past the limit', () => {
    expect(sizesOf(shareParts(sized(6, 4, 1, 9, 5), 10))).toEqual([[6, 4], [1, 9], [5]]);
  });

  it('gives an item over the limit a part of its own', () => {
    expect(sizesOf(shareParts(sized(2, 25, 2), 10))).toEqual([[2], [25], [2]]);
  });

  it('has nothing to split when there is nothing to share', () => {
    expect(shareParts([], 10)).toEqual([]);
  });

  it('allows 100 MB a part unless told otherwise', () => {
    expect(shareParts(sized(MAX_SHARE_BYTES))).toHaveLength(1);
    expect(shareParts(sized(MAX_SHARE_BYTES, 1))).toHaveLength(2);
  });
});
