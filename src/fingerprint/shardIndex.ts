import {
  HEADER_BYTE_LENGTH,
  INDEX_MAGIC,
  INDEX_VERSION,
  SPARSE_ENTRY_BYTE_LENGTH,
  SPARSE_INTERVAL,
} from "./indexFormat.js";
import { RECORD_BYTE_LENGTH } from "./record.js";

// Wraps a plain sorted-records buffer (dist/index.bin's format) with
// the header + sparse table the browser's HTTP range reader needs to locate
// blocks without downloading the whole file. `records` must already be
// globally sorted by hash — the caller verifies this once up front, since
// re-verifying an already-checked multi-hundred-MB buffer here too would
// double the cost for no benefit.
export function buildShardedIndex(records: Uint8Array): Uint8Array {
  if (records.byteLength % RECORD_BYTE_LENGTH !== 0) {
    throw new Error(
      `records buffer length ${String(records.byteLength)} is not a multiple of ${String(RECORD_BYTE_LENGTH)}`,
    );
  }
  const recordCount = records.byteLength / RECORD_BYTE_LENGTH;
  const recordsView = new DataView(records.buffer, records.byteOffset, records.byteLength);

  const sparseCount = recordCount === 0 ? 0 : Math.ceil(recordCount / SPARSE_INTERVAL);
  const sparseTableByteLength = sparseCount * SPARSE_ENTRY_BYTE_LENGTH;
  const recordsStart = HEADER_BYTE_LENGTH + sparseTableByteLength;

  const output = new Uint8Array(recordsStart + records.byteLength);
  const outputView = new DataView(output.buffer);

  for (let i = 0; i < INDEX_MAGIC.length; i += 1) {
    output[i] = INDEX_MAGIC.charCodeAt(i);
  }
  outputView.setUint32(4, INDEX_VERSION, true);
  outputView.setUint32(8, recordCount, true);
  outputView.setUint32(12, sparseCount, true);

  for (let entry = 0; entry < sparseCount; entry += 1) {
    const recordIndex = entry * SPARSE_INTERVAL;
    const hash = recordsView.getUint32(recordIndex * RECORD_BYTE_LENGTH, true);
    const byteOffset = recordsStart + recordIndex * RECORD_BYTE_LENGTH;
    const entryOffset = HEADER_BYTE_LENGTH + entry * SPARSE_ENTRY_BYTE_LENGTH;
    outputView.setUint32(entryOffset, hash, true);
    outputView.setUint32(entryOffset + 4, byteOffset, true);
  }

  output.set(records, recordsStart);
  return output;
}
