import { describe, expect, it, vi } from 'vitest';

import { MAX_ZIP_BYTES, ZipWriter, crc32, fitsInZip, toDosDateTime, zipSize } from '../src/lib/zip.js';

const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

/** Read a little-endian unsigned integer out of the archive. */
function readUint(data: Uint8Array, offset: number, width: 2 | 4): number {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return width === 2 ? view.getUint16(offset, true) : view.getUint32(offset, true);
}

describe('crc32', () => {
  it('matches the published checksums', () => {
    expect(crc32(bytes('')) >>> 0).toBe(0);
    // The canonical CRC-32 test vector.
    expect(crc32(bytes('123456789')) >>> 0).toBe(0xcbf43926);
    expect(crc32(bytes('The quick brown fox jumps over the lazy dog')) >>> 0).toBe(0x414fa339);
  });

  it('is sensitive to a single flipped byte', () => {
    expect(crc32(bytes('hello'))).not.toBe(crc32(bytes('hellp')));
  });

  it('stays unsigned for high-bit results', () => {
    for (const sample of ['a', 'ab', 'abc', 'abcd', 'zzzzzzzzzz']) {
      expect(crc32(bytes(sample))).toBeGreaterThanOrEqual(0);
      expect(crc32(bytes(sample))).toBeLessThanOrEqual(0xffffffff);
    }
  });
});

describe('toDosDateTime', () => {
  it('encodes a date into the DOS pair', () => {
    const { time, date } = toDosDateTime(new Date(2024, 4, 17, 13, 45, 30));
    expect(date).toBe(((2024 - 1980) << 9) | (5 << 5) | 17);
    expect(time).toBe((13 << 11) | (45 << 5) | 15);
  });

  it('clamps dates outside the DOS range', () => {
    expect(toDosDateTime(new Date(1970, 0, 1)).date >> 9).toBe(0);
    expect(toDosDateTime(new Date(2200, 0, 1)).date >> 9).toBe(2107 - 1980);
  });
});

interface Entry {
  readonly name: string;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly date?: Date;
}

/** Archive `entries` and read the finished file back. */
async function zipOf(entries: readonly Entry[]): Promise<Uint8Array> {
  const writer = new ZipWriter();
  for (const { name, data, date } of entries) await writer.add(name, new Blob([data]), date);
  return new Uint8Array(await writer.finish().arrayBuffer());
}

describe('ZipWriter', () => {
  const fixed = new Date(2024, 0, 2, 3, 4, 6);

  it('produces a structurally valid archive', async () => {
    const zip = await zipOf([
      { name: 'a.txt', data: bytes('hello'), date: fixed },
      { name: 'b.txt', data: bytes('world!'), date: fixed },
    ]);

    // Local file header signature at the very start.
    expect(readUint(zip, 0, 4)).toBe(0x04034b50);

    // End-of-central-directory sits in the last 22 bytes.
    const eocd = zip.length - 22;
    expect(readUint(zip, eocd, 4)).toBe(0x06054b50);
    expect(readUint(zip, eocd + 8, 2)).toBe(2);
    expect(readUint(zip, eocd + 10, 2)).toBe(2);

    // The central directory offset it advertises must land on a central header.
    const centralOffset = readUint(zip, eocd + 16, 4);
    expect(readUint(zip, centralOffset, 4)).toBe(0x02014b50);

    // And its declared size must reach exactly the EOCD record.
    const centralSize = readUint(zip, eocd + 12, 4);
    expect(centralOffset + centralSize).toBe(eocd);
  });

  it('stores payloads uncompressed with correct sizes and checksums', async () => {
    const payload = bytes('hello');
    const zip = await zipOf([{ name: 'a.txt', data: payload, date: fixed }]);

    expect(readUint(zip, 8, 2)).toBe(0); // compression method: store
    expect(readUint(zip, 14, 4)).toBe(crc32(payload));
    expect(readUint(zip, 18, 4)).toBe(payload.length); // compressed
    expect(readUint(zip, 22, 4)).toBe(payload.length); // uncompressed

    const nameLength = readUint(zip, 26, 2);
    expect(nameLength).toBe(5);
    const dataStart = 30 + nameLength;
    expect(zip.slice(dataStart, dataStart + payload.length)).toEqual(payload);
  });

  it('flags names as UTF-8 and round-trips non-ASCII', async () => {
    const zip = await zipOf([{ name: 'café-☕.jpg', data: bytes('x'), date: fixed }]);
    expect(readUint(zip, 6, 2) & 0x0800).toBe(0x0800);

    const nameLength = readUint(zip, 26, 2);
    const name = new TextDecoder().decode(zip.slice(30, 30 + nameLength));
    expect(name).toBe('café-☕.jpg');
  });

  it('points each central directory entry at its local header', async () => {
    const zip = await zipOf([
      { name: 'one.bin', data: bytes('1111'), date: fixed },
      { name: 'two.bin', data: bytes('22'), date: fixed },
    ]);
    const eocd = zip.length - 22;
    const centralOffset = readUint(zip, eocd + 16, 4);

    const firstLocal = readUint(zip, centralOffset + 42, 4);
    expect(firstLocal).toBe(0);
    expect(readUint(zip, firstLocal, 4)).toBe(0x04034b50);

    const firstNameLength = readUint(zip, centralOffset + 28, 2);
    const secondCentral = centralOffset + 46 + firstNameLength;
    const secondLocal = readUint(zip, secondCentral + 42, 4);
    expect(readUint(zip, secondLocal, 4)).toBe(0x04034b50);
  });

  it('handles an empty archive', async () => {
    const zip = await zipOf([]);
    expect(zip.length).toBe(22);
    expect(readUint(zip, 0, 4)).toBe(0x06054b50);
  });

  it('defaults the timestamp when none is given', async () => {
    const zip = await zipOf([{ name: 'a', data: bytes('x') }]);
    expect(zip.length).toBeGreaterThan(22);
  });

  it('refuses archives beyond the 32-bit size limit', async () => {
    // Only its size matters here: a stand-in saves the test from holding 4 GB.
    const huge = { size: MAX_ZIP_BYTES, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) } as unknown as Blob;
    const writer = new ZipWriter();
    await writer.add('big', huge);
    expect(() => writer.finish()).toThrow(RangeError);
  });

  it('refers to the files it was given instead of copying them', async () => {
    const parts: unknown[] = [];
    const RealBlob = Blob;
    const files = [new RealBlob(['one']), new RealBlob(['two'])];
    vi.stubGlobal(
      'Blob',
      class extends RealBlob {
        constructor(given: BlobPart[] = [], options?: BlobPropertyBag) {
          super(given, options);
          parts.push(...given);
        }
      },
    );
    try {
      const writer = new ZipWriter();
      for (const [index, file] of files.entries()) await writer.add(`${index}.bin`, file, fixed);
      writer.finish();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(parts).toContain(files[0]);
    expect(parts).toContain(files[1]);
  });
});

describe('reading files for their checksums', () => {
  const fileOf = (buffer: ArrayBuffer): Blob =>
    ({ size: buffer.byteLength, arrayBuffer: () => Promise.resolve(buffer) }) as unknown as Blob;

  it('gives each file\'s memory back as soon as it is read', async () => {
    const buffer = bytes('hello').buffer as ArrayBuffer & { transfer?: (length: number) => ArrayBuffer };
    const transfer = vi.fn((_length: number) => new ArrayBuffer(0));
    buffer.transfer = transfer;
    await new ZipWriter().add('a.txt', fileOf(buffer));
    expect(transfer).toHaveBeenCalledWith(0);
  });

  it('gets by where a buffer cannot be handed back', async () => {
    const buffer = bytes('hello').buffer;
    Object.defineProperty(buffer, 'transfer', { value: undefined });
    await expect(new ZipWriter().add('a.txt', fileOf(buffer))).resolves.toBeUndefined();
  });
});

describe('zipSize', () => {
  it('gives the exact size of the finished archive', async () => {
    const entries = [
      { name: 'one.bin', data: bytes('1111') },
      { name: 'café-☕.jpg', data: bytes('22') },
    ];
    const zip = await zipOf(entries);
    expect(zipSize(entries.map(({ name, data }) => ({ name, size: data.length })))).toBe(zip.length);
  });

  it('says whether files fit in one archive, headers included', () => {
    expect(fitsInZip([{ name: 'a', size: MAX_ZIP_BYTES / 2 }])).toBe(true);
    expect(fitsInZip([{ name: 'a', size: MAX_ZIP_BYTES - 50 }])).toBe(false);
  });
});
