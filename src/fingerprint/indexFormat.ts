// Shared binary layout for the sharded index (dist/index.sharded.bin) — used
// by both the Node writer (shardIndex.ts/write-index.ts) and the browser's
// HTTP range-request reader (range-lookup.ts), so the two can never drift out
// of sync on byte offsets.
//
// [ header, HEADER_BYTE_LENGTH bytes ]
//   magic       4 bytes  INDEX_MAGIC
//   version     uint32   INDEX_VERSION
//   recordCount uint32
//   sparseCount uint32
//   reserved    16 bytes
//
// [ sparse table, sparseCount * SPARSE_ENTRY_BYTE_LENGTH bytes ]
//   one entry per SPARSE_INTERVAL-th record: hash uint32, byteOffset uint32
//   (byteOffset is absolute from the start of the file)
//
// [ records, recordCount * RECORD_BYTE_LENGTH bytes ]   sorted ascending by hash

export const INDEX_MAGIC = "AFPX";
export const INDEX_VERSION = 1;
export const HEADER_BYTE_LENGTH = 32;
export const SPARSE_ENTRY_BYTE_LENGTH = 8;

// Records per sparse-table entry, and per range-request block. Smaller means
// a bigger sparse-table download; larger means more wasted bytes per lookup.
export const SPARSE_INTERVAL = 1024;
