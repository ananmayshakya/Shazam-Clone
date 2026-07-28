import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fingerprint, type FingerprintParams } from "../fingerprint/index.js";
import { RECORD_BYTE_LENGTH, packRecordWord } from "../fingerprint/record.js";
import { decodeToFloat32Mono, DECODE_SAMPLE_RATE_HZ } from "./decodeAudio.js";
import { runPool } from "./pool.js";

export interface SubsetEntry {
  trackId: number;
  audioPath: string;
}

export interface SubsetIndexResult {
  recordCount: number;
  fileSizeBytes: number;
  failedTrackIds: number[];
}

// Minimal, non-checkpointed sibling of build-index.ts's pipeline: decode,
// fingerprint, pack, sort, write. Used by the parameter sweep, which rebuilds
// a small subset many times over — checkpointing (needed for the hours-long
// full-catalog build) would be pure overhead here.
export async function buildSubsetIndex(
  entries: readonly SubsetEntry[],
  fpParams: FingerprintParams,
  outPath: string,
): Promise<SubsetIndexResult> {
  const concurrency = os.cpus().length;
  const perTrackRecords = new Map<number, Buffer>();
  const failedTrackIds: number[] = [];

  await runPool(entries, concurrency, async (entry) => {
    try {
      const samples = await decodeToFloat32Mono(entry.audioPath);
      const hashes = fingerprint(samples, DECODE_SAMPLE_RATE_HZ, fpParams);
      const buffer = Buffer.allocUnsafe(hashes.length * RECORD_BYTE_LENGTH);
      for (let i = 0; i < hashes.length; i += 1) {
        const offset = i * RECORD_BYTE_LENGTH;
        buffer.writeUInt32LE(hashes[i]!.hash >>> 0, offset);
        buffer.writeUInt32LE(packRecordWord(entry.trackId, hashes[i]!.frameIndex), offset + 4);
      }
      perTrackRecords.set(entry.trackId, buffer);
    } catch {
      failedTrackIds.push(entry.trackId);
    }
  });

  let totalRecords = 0;
  for (const buf of perTrackRecords.values()) {
    totalRecords += buf.length / RECORD_BYTE_LENGTH;
  }

  const sortKeys = new BigUint64Array(totalRecords);
  let cursor = 0;
  for (const buf of perTrackRecords.values()) {
    const recordCount = buf.length / RECORD_BYTE_LENGTH;
    for (let i = 0; i < recordCount; i += 1) {
      const offset = i * RECORD_BYTE_LENGTH;
      const hash = buf.readUInt32LE(offset);
      const packed = buf.readUInt32LE(offset + 4);
      sortKeys[cursor] = (BigInt(hash) << 32n) | BigInt(packed);
      cursor += 1;
    }
  }
  sortKeys.sort();

  const outputBuffer = Buffer.allocUnsafe(totalRecords * RECORD_BYTE_LENGTH);
  for (let i = 0; i < totalRecords; i += 1) {
    const key = sortKeys[i] as bigint;
    const hash = Number(key >> 32n);
    const packed = Number(key & 0xffffffffn);
    const offset = i * RECORD_BYTE_LENGTH;
    outputBuffer.writeUInt32LE(hash, offset);
    outputBuffer.writeUInt32LE(packed, offset + 4);
  }

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, outputBuffer);

  return { recordCount: totalRecords, fileSizeBytes: outputBuffer.length, failedTrackIds };
}
