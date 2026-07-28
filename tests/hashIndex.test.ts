import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { InMemoryHashIndex } from "../src/node/hashIndex.js";
import { RECORD_BYTE_LENGTH, packRecordWord } from "../src/fingerprint/record.js";

let dir: string | null = null;

afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = null;
  }
});

async function writeIndex(records: Array<{ hash: number; trackId: number; frameOffset: number }>): Promise<string> {
  dir = await mkdtemp(path.join(tmpdir(), "hashindex-test-"));
  const buffer = Buffer.allocUnsafe(records.length * RECORD_BYTE_LENGTH);
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    const offset = i * RECORD_BYTE_LENGTH;
    buffer.writeUInt32LE(r.hash >>> 0, offset);
    buffer.writeUInt32LE(packRecordWord(r.trackId, r.frameOffset), offset + 4);
  }
  const filePath = path.join(dir, "index.bin");
  await writeFile(filePath, buffer);
  return filePath;
}

describe("InMemoryHashIndex", () => {
  it("returns every record matching a hash, and nothing for a hash with no records", async () => {
    const filePath = await writeIndex([
      { hash: 5, trackId: 1, frameOffset: 10 },
      { hash: 5, trackId: 2, frameOffset: 20 },
      { hash: 7, trackId: 3, frameOffset: 30 },
      { hash: 9, trackId: 4, frameOffset: 40 },
    ]);

    const index = await InMemoryHashIndex.load(filePath);
    expect(index.get(5)).toEqual([
      { trackId: 1, frameOffset: 10 },
      { trackId: 2, frameOffset: 20 },
    ]);
    expect(index.get(7)).toEqual([{ trackId: 3, frameOffset: 30 }]);
    expect(index.get(6)).toEqual([]);
    expect(index.get(1000)).toEqual([]);
  });

  it("reports sorted-by-hash correctly for both a sorted and unsorted file", async () => {
    const sortedPath = await writeIndex([
      { hash: 1, trackId: 1, frameOffset: 0 },
      { hash: 2, trackId: 1, frameOffset: 0 },
      { hash: 2, trackId: 2, frameOffset: 0 },
      { hash: 3, trackId: 1, frameOffset: 0 },
    ]);
    const sortedIndex = await InMemoryHashIndex.load(sortedPath);
    expect(sortedIndex.isSortedByHash()).toBe(true);

    const unsortedPath = await writeIndex([
      { hash: 3, trackId: 1, frameOffset: 0 },
      { hash: 1, trackId: 1, frameOffset: 0 },
    ]);
    const unsortedIndex = await InMemoryHashIndex.load(unsortedPath);
    expect(unsortedIndex.isSortedByHash()).toBe(false);
  });

  it("rejects a file whose size is not a multiple of the record length", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "hashindex-test-"));
    const filePath = path.join(dir, "bad.bin");
    await writeFile(filePath, Buffer.alloc(7));
    await expect(InMemoryHashIndex.load(filePath)).rejects.toThrow();
  });
});
