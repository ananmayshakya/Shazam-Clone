import { readFile } from "node:fs/promises";

import type { HashLookup } from "../fingerprint/match.js";
import { RECORD_BYTE_LENGTH, unpackRecordWord, type PackedRecord } from "../fingerprint/record.js";

// Loads dist/index.bin entirely into memory and answers hash lookups by
// binary search. Records are sorted ascending by hash (build-index.ts's
// contract), so every record for a given hash sits in one contiguous run.
export class InMemoryHashIndex implements HashLookup {
  private readonly buffer: Buffer;
  readonly recordCount: number;

  private constructor(buffer: Buffer) {
    this.buffer = buffer;
    this.recordCount = buffer.length / RECORD_BYTE_LENGTH;
  }

  static async load(filePath: string): Promise<InMemoryHashIndex> {
    const buffer = await readFile(filePath);
    if (buffer.length % RECORD_BYTE_LENGTH !== 0) {
      throw new Error(
        `${filePath} size ${String(buffer.length)} is not divisible by ${String(RECORD_BYTE_LENGTH)}`,
      );
    }
    return new InMemoryHashIndex(buffer);
  }

  private hashAt(recordIndex: number): number {
    return this.buffer.readUInt32LE(recordIndex * RECORD_BYTE_LENGTH);
  }

  private wordAt(recordIndex: number): number {
    return this.buffer.readUInt32LE(recordIndex * RECORD_BYTE_LENGTH + 4);
  }

  // Verifies the global sort invariant the browser's range reader depends on.
  // O(n); intended for a one-time check after a build, not per-lookup.
  isSortedByHash(): boolean {
    for (let i = 1; i < this.recordCount; i += 1) {
      if (this.hashAt(i) < this.hashAt(i - 1)) {
        return false;
      }
    }
    return true;
  }

  get(hash: number): PackedRecord[] {
    let lo = 0;
    let hi = this.recordCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.hashAt(mid) < hash) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const records: PackedRecord[] = [];
    let i = lo;
    while (i < this.recordCount && this.hashAt(i) === hash) {
      records.push(unpackRecordWord(this.wordAt(i)));
      i += 1;
    }
    return records;
  }
}
