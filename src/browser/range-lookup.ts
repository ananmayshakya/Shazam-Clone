import {
  HEADER_BYTE_LENGTH,
  INDEX_MAGIC,
  INDEX_VERSION,
  SPARSE_ENTRY_BYTE_LENGTH,
} from "../fingerprint/indexFormat.js";
import type { HashLookup } from "../fingerprint/match.js";
import { RECORD_BYTE_LENGTH, unpackRecordWord, type PackedRecord } from "../fingerprint/record.js";

interface SparseEntry {
  hash: number;
  byteOffset: number;
}

interface ParsedRecord {
  hash: number;
  record: PackedRecord;
}

// One physical file backing a slice of the logical index's global byte
// range [start, end). The index is split across multiple files on the
// GitHub Pages deploy because a single file over 100MB can't be pushed to
// git; locally there's just one part covering the whole file.
interface PartInfo {
  url: string;
  start: number;
  end: number;
}

const MAX_CONCURRENT_REQUESTS = 6;
// Merge candidate range requests separated by less than this many bytes into
// one request. Uncoalesced, a ~600-hash query fires ~600 requests and the
// browser serialises them into several seconds.
const COALESCE_GAP_BYTES = 16 * 1024;

// Implements HashLookup by range-requesting 1024-record blocks of a
// sharded index (see indexFormat.ts) served as a static file over HTTP. The
// matcher can't tell this apart from the in-memory lookup — get() just
// happens to return a Promise here instead of resolving synchronously.
export class RangeHashLookup implements HashLookup {
  private readonly blockCache = new Map<number, Promise<ParsedRecord[]>>();

  private constructor(
    private readonly parts: readonly PartInfo[],
    private readonly sparseTable: SparseEntry[],
    private readonly fileByteLength: number,
  ) {}

  // `urls` are the index's parts in order, covering its global byte range
  // contiguously — a single URL for the ordinary same-origin case, or
  // several for a deploy that had to split the file to stay under a host's
  // per-file size limit.
  static async load(urls: readonly string[]): Promise<RangeHashLookup> {
    const lengths = await Promise.all(urls.map(getContentLength));
    let cursor = 0;
    const parts: PartInfo[] = urls.map((url, i) => {
      const part = { url, start: cursor, end: cursor + lengths[i]! };
      cursor += lengths[i]!;
      return part;
    });

    const headerBytes = await rangeGet(parts, 0, HEADER_BYTE_LENGTH - 1);
    const magic = String.fromCharCode(headerBytes[0]!, headerBytes[1]!, headerBytes[2]!, headerBytes[3]!);
    if (magic !== INDEX_MAGIC) {
      throw new Error(`bad index magic: expected "${INDEX_MAGIC}", got "${magic}"`);
    }
    const headerView = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
    const version = headerView.getUint32(4, true);
    if (version !== INDEX_VERSION) {
      throw new Error(`unsupported index version: ${String(version)} (expected ${String(INDEX_VERSION)})`);
    }
    const recordCount = headerView.getUint32(8, true);
    const sparseCount = headerView.getUint32(12, true);

    const sparseTable: SparseEntry[] = [];
    let fileByteLength = HEADER_BYTE_LENGTH + sparseCount * SPARSE_ENTRY_BYTE_LENGTH;
    if (sparseCount > 0) {
      const sparseBytes = await rangeGet(
        parts,
        HEADER_BYTE_LENGTH,
        HEADER_BYTE_LENGTH + sparseCount * SPARSE_ENTRY_BYTE_LENGTH - 1,
      );
      const sparseView = new DataView(sparseBytes.buffer, sparseBytes.byteOffset, sparseBytes.byteLength);
      for (let i = 0; i < sparseCount; i += 1) {
        sparseTable.push({
          hash: sparseView.getUint32(i * SPARSE_ENTRY_BYTE_LENGTH, true),
          byteOffset: sparseView.getUint32(i * SPARSE_ENTRY_BYTE_LENGTH + 4, true),
        });
      }
      fileByteLength += recordCount * RECORD_BYTE_LENGTH;
    }

    return new RangeHashLookup(parts, sparseTable, fileByteLength);
  }

  // [startBlock, endBlock] block-index range that could contain records for
  // `hash`, or null if the sparse table proves none exist. Each sparse entry
  // holds the hash of the first record in its block, and blocks are in
  // non-decreasing hash order. `idx` (the last block whose first record's
  // hash is <= target) is where a normal, non-duplicated hash lives. But if
  // sparseTable[idx].hash === hash exactly, the run of that duplicate value
  // may have started earlier still — since the file is globally sorted, the
  // previous block's tail can only be <= this block's first value, which
  // means it can equal it too. Walking startBlock backward (and endBlock
  // forward) while the boundary value keeps matching catches a duplicate run
  // of any length that straddles one or more block boundaries either way.
  private blockRangeFor(hash: number): { startBlock: number; endBlock: number } | null {
    const { sparseTable } = this;
    if (sparseTable.length === 0 || hash < sparseTable[0]!.hash) {
      return null;
    }
    let lo = 0;
    let hi = sparseTable.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sparseTable[mid]!.hash <= hash) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const idx = lo - 1;

    let startBlock = idx;
    while (startBlock > 0 && sparseTable[startBlock]!.hash === hash) {
      startBlock -= 1;
    }

    let endBlock = idx;
    while (endBlock + 1 < sparseTable.length && sparseTable[endBlock + 1]!.hash === hash) {
      endBlock += 1;
    }
    return { startBlock, endBlock };
  }

  private blockByteRange(blockIndex: number): { start: number; end: number } {
    const start = this.sparseTable[blockIndex]!.byteOffset;
    const end =
      blockIndex + 1 < this.sparseTable.length
        ? this.sparseTable[blockIndex + 1]!.byteOffset
        : this.fileByteLength;
    return { start, end };
  }

  private fetchBlock(blockIndex: number): Promise<ParsedRecord[]> {
    const cached = this.blockCache.get(blockIndex);
    if (cached) {
      return cached;
    }
    const { start, end } = this.blockByteRange(blockIndex);
    const promise = rangeGet(this.parts, start, end - 1).then((bytes) =>
      parseBlock(bytes, blockIndex, start),
    );
    this.blockCache.set(blockIndex, promise);
    return promise;
  }

  async get(hash: number): Promise<PackedRecord[]> {
    const range = this.blockRangeFor(hash);
    if (range === null) {
      return [];
    }
    const blockIndexes: number[] = [];
    for (let b = range.startBlock; b <= range.endBlock; b += 1) {
      blockIndexes.push(b);
    }
    const blocks = await Promise.all(blockIndexes.map((b) => this.fetchBlock(b)));

    const results: PackedRecord[] = [];
    for (const block of blocks) {
      for (const parsed of block) {
        if (parsed.hash === hash) {
          results.push(parsed.record);
        }
      }
    }
    return results;
  }

  // Fetches every block a query's hashes touch, coalescing adjacent/nearby
  // block ranges into merged range requests under bounded concurrency, then
  // warms the block cache so the get() calls match() makes afterwards are
  // cache hits. Returns measured transfer stats for reporting.
  async prefetch(hashes: readonly number[]): Promise<{ bytesTransferred: number; requestCount: number }> {
    const blockIndexSet = new Set<number>();
    for (const hash of hashes) {
      const range = this.blockRangeFor(hash);
      if (range === null) {
        continue;
      }
      for (let b = range.startBlock; b <= range.endBlock; b += 1) {
        blockIndexSet.add(b);
      }
    }
    const uncached = [...blockIndexSet].filter((b) => !this.blockCache.has(b)).sort((a, b) => a - b);
    if (uncached.length === 0) {
      return { bytesTransferred: 0, requestCount: 0 };
    }

    const merged: Array<{ blocks: number[]; start: number; end: number }> = [];
    for (const blockIndex of uncached) {
      const { start, end } = this.blockByteRange(blockIndex);
      const last = merged[merged.length - 1];
      if (last && start - last.end <= COALESCE_GAP_BYTES) {
        last.blocks.push(blockIndex);
        last.end = end;
      } else {
        merged.push({ blocks: [blockIndex], start, end });
      }
    }

    let bytesTransferred = 0;
    let requestCount = 0;
    await runWithConcurrency(merged, MAX_CONCURRENT_REQUESTS, async (range) => {
      const bytes = await rangeGet(this.parts, range.start, range.end - 1);
      bytesTransferred += bytes.byteLength;
      requestCount += 1;
      for (const blockIndex of range.blocks) {
        const { start: blockStart, end: blockEnd } = this.blockByteRange(blockIndex);
        const slice = bytes.subarray(blockStart - range.start, blockEnd - range.start);
        this.blockCache.set(blockIndex, Promise.resolve(parseBlock(slice, blockIndex, blockStart)));
      }
    });
    return { bytesTransferred, requestCount };
  }
}

// Parses one block's bytes into records and asserts they are monotonically
// non-decreasing in hash. The whole file is globally sorted by
// shardIndex.ts's contract, so any violation here means the bytes are
// misaligned — most likely a CDN transparently gzip-compressing the file so
// byte offsets address the compressed stream instead of the raw one. That
// failure mode is otherwise silent (plausible-looking garbage, no error), so
// this throws immediately rather than returning bad results.
function parseBlock(bytes: Uint8Array, blockIndex: number, blockByteOffset: number): ParsedRecord[] {
  if (bytes.byteLength % RECORD_BYTE_LENGTH !== 0) {
    throw new Error(
      `block ${String(blockIndex)} at byte ${String(blockByteOffset)} has ${String(bytes.byteLength)} ` +
        `bytes, not a multiple of ${String(RECORD_BYTE_LENGTH)} — index bytes are misaligned ` +
        `(possibly gzip-compressed in transit, or a truncated response)`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / RECORD_BYTE_LENGTH;
  const records: ParsedRecord[] = [];
  let previousHash = -1;
  for (let i = 0; i < count; i += 1) {
    const offset = i * RECORD_BYTE_LENGTH;
    const hash = view.getUint32(offset, true);
    if (hash < previousHash) {
      throw new Error(
        `index integrity violation: block ${String(blockIndex)} (byte ${String(blockByteOffset)}) is not ` +
          `sorted — hash ${String(hash)} follows ${String(previousHash)}. The served bytes are misaligned ` +
          `or corrupted (e.g. a CDN gzip-compressing the .bin, or a truncated/incorrect range response).`,
      );
    }
    previousHash = hash;
    const word = view.getUint32(offset + 4, true);
    records.push({ hash, record: unpackRecordWord(word) });
  }
  return records;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const item = items[cursor]!;
      cursor += 1;
      await task(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

// Resolves a [startByte, endByte] (inclusive) request against the global
// byte range spanned by `parts`, splitting it into one ranged request per
// part it overlaps (almost always exactly one — COALESCE_GAP_BYTES-merged
// ranges are far smaller than a part) and concatenating the results in
// order.
async function rangeGet(parts: readonly PartInfo[], startByte: number, endByte: number): Promise<Uint8Array> {
  const endExclusive = endByte + 1;
  const overlapping = parts.filter((p) => p.start < endExclusive && p.end > startByte);
  if (overlapping.length === 0) {
    throw new Error(`byte range ${String(startByte)}-${String(endByte)} falls outside all index parts`);
  }
  const chunks = await Promise.all(
    overlapping.map((p) => {
      const localStart = Math.max(startByte, p.start) - p.start;
      const localEnd = Math.min(endExclusive, p.end) - p.start - 1;
      return rangeGetPart(p.url, localStart, localEnd);
    }),
  );
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// Issues a Range request for [startByte, endByte] (inclusive) against a
// single part's URL and returns the bytes. Throws if the server doesn't
// honor Range (status 200 instead of 206) — a server that ignores Range
// returns the whole file with status 200, which would otherwise look like a
// valid but enormous response instead of an obvious error. Also throws on a
// non-identity Content-Encoding, since a compressed response makes every
// byte offset in this file wrong.
async function rangeGetPart(url: string, startByte: number, endByte: number): Promise<Uint8Array> {
  const response = await fetch(url, {
    headers: { Range: `bytes=${String(startByte)}-${String(endByte)}` },
  });
  if (response.status === 200) {
    throw new Error(
      `server ignored the Range request and returned the whole file (status 200) for ${url} ` +
        `bytes=${String(startByte)}-${String(endByte)}`,
    );
  }
  if (response.status !== 206) {
    throw new Error(
      `unexpected status ${String(response.status)} for ${url} bytes=${String(startByte)}-${String(endByte)}`,
    );
  }
  const contentEncoding = response.headers.get("content-encoding");
  if (contentEncoding !== null && contentEncoding !== "identity") {
    throw new Error(
      `unexpected Content-Encoding "${contentEncoding}" on ranged response for ${url} — byte offsets ` +
        `would be misaligned`,
    );
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

// HEAD request to learn a part's byte length, used to build the cumulative
// global-offset table across parts before any Range request can be issued.
async function getContentLength(url: string): Promise<number> {
  const response = await fetch(url, { method: "HEAD" });
  if (!response.ok) {
    throw new Error(`HEAD ${url} returned status ${String(response.status)}`);
  }
  const length = response.headers.get("content-length");
  if (length === null) {
    throw new Error(`HEAD ${url} response is missing Content-Length`);
  }
  return Number(length);
}
