import { describe, expect, it } from "vitest";

import {
  HEADER_BYTE_LENGTH,
  INDEX_MAGIC,
  INDEX_VERSION,
  SPARSE_ENTRY_BYTE_LENGTH,
  SPARSE_INTERVAL,
} from "../src/fingerprint/indexFormat.js";
import { packRecordWord, RECORD_BYTE_LENGTH } from "../src/fingerprint/record.js";
import { buildShardedIndex } from "../src/fingerprint/shardIndex.js";

function makeRecords(entries: Array<{ hash: number; trackId: number; frameOffset: number }>): Uint8Array {
  const buffer = new Uint8Array(entries.length * RECORD_BYTE_LENGTH);
  const view = new DataView(buffer.buffer);
  entries.forEach((e, i) => {
    const offset = i * RECORD_BYTE_LENGTH;
    view.setUint32(offset, e.hash >>> 0, true);
    view.setUint32(offset + 4, packRecordWord(e.trackId, e.frameOffset), true);
  });
  return buffer;
}

function readHeader(sharded: Uint8Array) {
  const view = new DataView(sharded.buffer, sharded.byteOffset, sharded.byteLength);
  const magic = String.fromCharCode(sharded[0]!, sharded[1]!, sharded[2]!, sharded[3]!);
  return {
    magic,
    version: view.getUint32(4, true),
    recordCount: view.getUint32(8, true),
    sparseCount: view.getUint32(12, true),
  };
}

describe("buildShardedIndex", () => {
  it("writes a correct header for a small record set", () => {
    const records = makeRecords([
      { hash: 1, trackId: 1, frameOffset: 0 },
      { hash: 2, trackId: 1, frameOffset: 1 },
      { hash: 3, trackId: 1, frameOffset: 2 },
    ]);
    const sharded = buildShardedIndex(records);
    const header = readHeader(sharded);

    expect(header.magic).toBe(INDEX_MAGIC);
    expect(header.version).toBe(INDEX_VERSION);
    expect(header.recordCount).toBe(3);
    expect(header.sparseCount).toBe(1); // ceil(3/1024)
  });

  it("places one sparse entry every SPARSE_INTERVAL records, with correct hash and absolute byte offset", () => {
    const entries = Array.from({ length: 2500 }, (_, i) => ({
      hash: i * 10, // strictly increasing, so no duplicate-hash edge case here
      trackId: 1,
      frameOffset: 0,
    }));
    const records = makeRecords(entries);
    const sharded = buildShardedIndex(records);
    const header = readHeader(sharded);

    expect(header.recordCount).toBe(2500);
    expect(header.sparseCount).toBe(3); // ceil(2500/1024) = entries at record 0, 1024, 2048

    const sparseView = new DataView(sharded.buffer, sharded.byteOffset, sharded.byteLength);
    const recordsStart = HEADER_BYTE_LENGTH + 3 * SPARSE_ENTRY_BYTE_LENGTH;

    for (const [entryIndex, recordIndex] of [
      [0, 0],
      [1, SPARSE_INTERVAL],
      [2, 2 * SPARSE_INTERVAL],
    ] as const) {
      const entryOffset = HEADER_BYTE_LENGTH + entryIndex * SPARSE_ENTRY_BYTE_LENGTH;
      expect(sparseView.getUint32(entryOffset, true)).toBe(entries[recordIndex]!.hash);
      expect(sparseView.getUint32(entryOffset + 4, true)).toBe(recordsStart + recordIndex * RECORD_BYTE_LENGTH);
    }

    // Records section is a byte-for-byte copy, immediately after the sparse table.
    expect(sharded.subarray(recordsStart)).toEqual(records);
  });

  it("produces a header-only file with sparseCount 0 for zero records", () => {
    const sharded = buildShardedIndex(new Uint8Array(0));
    const header = readHeader(sharded);
    expect(header.recordCount).toBe(0);
    expect(header.sparseCount).toBe(0);
    expect(sharded.byteLength).toBe(HEADER_BYTE_LENGTH);
  });

  it("throws when the input length is not a multiple of the record length", () => {
    expect(() => buildShardedIndex(new Uint8Array(7))).toThrow();
  });
});
