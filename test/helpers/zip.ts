/** Read a store-only archive back by walking its local headers. */
export async function readZip(blob: Blob): Promise<Array<{ name: string; data: Uint8Array }>> {
  const data = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  let cursor = 0;
  while (cursor + 30 <= data.length && view.getUint32(cursor, true) === 0x04034b50) {
    const size = view.getUint32(cursor + 18, true);
    const nameEnd = cursor + 30 + view.getUint16(cursor + 26, true);
    const start = nameEnd + view.getUint16(cursor + 28, true);
    entries.push({
      name: new TextDecoder().decode(data.slice(cursor + 30, nameEnd)),
      data: data.slice(start, start + size),
    });
    cursor = start + size;
  }
  return entries;
}
