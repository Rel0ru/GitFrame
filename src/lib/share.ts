/** Splitting a large export into share sheets a phone has the memory for. */

/**
 * Most bytes handed to the share sheet at once. Safari reads every file of a
 * share into the page's memory together, several copies over: in WebKit 2.52 a
 * 100 MB share peaked about 500 MB above idle, and 400 MB about 1.45 GB. iPhones
 * kill a page at around 1.5 to 2 GB, video and gallery included.
 */
export const MAX_SHARE_BYTES = 100 * 1024 * 1024;

/**
 * Split `items` into runs, in order, of at most `maxBytes` each. An item
 * bigger than that on its own still gets a run, by itself.
 */
export function shareParts<T extends { readonly blob: { readonly size: number } }>(
  items: readonly T[],
  maxBytes: number = MAX_SHARE_BYTES,
): T[][] {
  const parts: T[][] = [];
  let room = 0;
  for (const item of items) {
    const last = parts[parts.length - 1];
    if (last && item.blob.size <= room) {
      last.push(item);
      room -= item.blob.size;
    } else {
      parts.push([item]);
      room = maxBytes - item.blob.size;
    }
  }
  return parts;
}
