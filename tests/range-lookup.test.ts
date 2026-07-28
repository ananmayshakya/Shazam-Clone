import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RangeHashLookup } from "../src/browser/range-lookup.js";
import { packRecordWord, RECORD_BYTE_LENGTH } from "../src/fingerprint/record.js";
import { buildShardedIndex } from "../src/fingerprint/shardIndex.js";
import { InMemoryHashIndex } from "../src/node/hashIndex.js";

interface Entry {
  hash: number;
  trackId: number;
  frameOffset: number;
}

function makeRecords(entries: Entry[]): Uint8Array {
  const buffer = new Uint8Array(entries.length * RECORD_BYTE_LENGTH);
  const view = new DataView(buffer.buffer);
  entries.forEach((e, i) => {
    const offset = i * RECORD_BYTE_LENGTH;
    view.setUint32(offset, e.hash >>> 0, true);
    view.setUint32(offset + 4, packRecordWord(e.trackId, e.frameOffset), true);
  });
  return buffer;
}

interface ServerHandle {
  url: string;
  server: Server;
  requestCount: () => number;
}

function startRangeServer(
  data: Uint8Array,
  opts: {
    ignoreRange?: boolean;
    lieGzip?: boolean;
    corrupt?: (chunk: Buffer, start: number) => Buffer;
  } = {},
): Promise<ServerHandle> {
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    const rangeHeader = req.headers.range;
    if (!rangeHeader || opts.ignoreRange === true) {
      res.writeHead(200, { "Content-Length": String(data.length) });
      res.end(Buffer.from(data));
      return;
    }
    const match = /bytes=(\d+)-(\d+)/.exec(rangeHeader);
    if (!match) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), data.length - 1);
    let chunk: Buffer = Buffer.from(data.subarray(start, end + 1));
    if (opts.corrupt) {
      chunk = opts.corrupt(chunk, start);
    }
    const headers: Record<string, string> = {
      "Content-Range": `bytes ${String(start)}-${String(end)}/${String(data.length)}`,
      "Content-Length": String(chunk.length),
    };
    if (opts.lieGzip === true) {
      headers["Content-Encoding"] = "gzip";
    }
    res.writeHead(206, headers);
    res.end(chunk);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${String(port)}/index.sharded.bin`,
        server,
        requestCount: () => requestCount,
      });
    });
  });
}

let handle: ServerHandle | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  if (handle) {
    await new Promise<void>((resolve) => {
      handle!.server.close(() => {
        resolve();
      });
    });
    handle = null;
  }
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

// InMemoryHashIndex.load() reads from a file path; write the same plain
// records to a temp file so the equivalence test drives both lookups off
// identical bytes.
async function writePlainIndexFile(records: Uint8Array): Promise<string> {
  tempDir = await mkdtemp(path.join(tmpdir(), "range-lookup-test-"));
  const filePath = path.join(tempDir, "index.bin");
  await writeFile(filePath, Buffer.from(records));
  return filePath;
}

describe("RangeHashLookup", () => {
  it("returns identical results to InMemoryHashIndex for a small dataset", async () => {
    const entries: Entry[] = [
      { hash: 5, trackId: 1, frameOffset: 10 },
      { hash: 5, trackId: 2, frameOffset: 20 },
      { hash: 7, trackId: 3, frameOffset: 30 },
      { hash: 9, trackId: 4, frameOffset: 40 },
    ];
    const records = makeRecords(entries);
    const sharded = buildShardedIndex(records);
    handle = await startRangeServer(sharded);

    const inMemory = await InMemoryHashIndex.load(await writePlainIndexFile(records));
    const ranged = await RangeHashLookup.load([handle.url]);

    for (const hash of [5, 7, 9, 6, 1000]) {
      expect(await ranged.get(hash)).toEqual(inMemory.get(hash));
    }
  });

  it("finds a hash whose duplicate run spans a block boundary", async () => {
    // Records 1020..1029 all share one hash, straddling the block boundary at
    // record index 1024 (SPARSE_INTERVAL): block 0 ends with some of them,
    // block 1 starts with the rest.
    const entries: Entry[] = [];
    for (let i = 0; i < 1020; i += 1) {
      entries.push({ hash: i, trackId: 0, frameOffset: 0 });
    }
    const targetHash = 1020;
    for (let i = 0; i < 10; i += 1) {
      entries.push({ hash: targetHash, trackId: 100 + i, frameOffset: i });
    }
    for (let i = 0; i < 500; i += 1) {
      entries.push({ hash: targetHash + 1 + i, trackId: 0, frameOffset: 0 });
    }

    const records = makeRecords(entries);
    const sharded = buildShardedIndex(records);
    handle = await startRangeServer(sharded);

    const expected = entries
      .filter((e) => e.hash === targetHash)
      .map((e) => e.trackId)
      .sort((a, b) => a - b);

    const ranged = await RangeHashLookup.load([handle.url]);
    const got = (await ranged.get(targetHash)).map((r) => r.trackId).sort((a, b) => a - b);
    expect(got).toEqual(expected);
    expect(got.length).toBe(10);
  });

  it("prefetch coalesces requests and warms the cache so get() makes no further requests", async () => {
    const entries: Entry[] = Array.from({ length: 5000 }, (_, i) => ({
      hash: i,
      trackId: 0,
      frameOffset: 0,
    }));
    const records = makeRecords(entries);
    const sharded = buildShardedIndex(records);
    handle = await startRangeServer(sharded);

    const ranged = await RangeHashLookup.load([handle.url]);
    const requestsAfterLoad = handle.requestCount();

    const stats = await ranged.prefetch([10, 20, 30, 4990]); // first three share a block; last is far away
    expect(stats.requestCount).toBeGreaterThan(0);
    expect(stats.requestCount).toBeLessThan(4); // coalesced, not one request per hash

    const requestsAfterPrefetch = handle.requestCount();
    await ranged.get(10);
    await ranged.get(20);
    await ranged.get(4990);
    expect(handle.requestCount()).toBe(requestsAfterPrefetch); // all served from cache

    expect(requestsAfterPrefetch).toBeGreaterThan(requestsAfterLoad);
  });

  it("throws if the server ignores the Range header (returns 200)", async () => {
    const records = makeRecords([{ hash: 1, trackId: 1, frameOffset: 0 }]);
    const sharded = buildShardedIndex(records);
    handle = await startRangeServer(sharded, { ignoreRange: true });

    await expect(RangeHashLookup.load([handle.url])).rejects.toThrow(/status 200/);
  });

  it("throws on a non-identity Content-Encoding", async () => {
    const records = makeRecords(
      Array.from({ length: 2000 }, (_, i) => ({ hash: i, trackId: 0, frameOffset: 0 })),
    );
    const sharded = buildShardedIndex(records);
    handle = await startRangeServer(sharded, { lieGzip: true });

    await expect(RangeHashLookup.load([handle.url])).rejects.toThrow(/Content-Encoding/);
  });

  it("throws the monotonicity integrity error when a block's bytes are corrupted", async () => {
    const entries: Entry[] = Array.from({ length: 2000 }, (_, i) => ({
      hash: i,
      trackId: 0,
      frameOffset: 0,
    }));
    const records = makeRecords(entries);
    const sharded = buildShardedIndex(records);

    handle = await startRangeServer(sharded, {
      corrupt: (chunk) => {
        // Only corrupt full-block record fetches (header and sparse-table
        // fetches are a few dozen bytes), by forcing the last record's hash
        // in the chunk down to 0 — every other record in this dataset has a
        // hash far above 0, so this always breaks the sort-order invariant.
        if (chunk.length > 1000) {
          chunk.writeUInt32LE(0, chunk.length - RECORD_BYTE_LENGTH);
        }
        return chunk;
      },
    });

    const ranged = await RangeHashLookup.load([handle.url]);
    // Lands in the second block (records 1024-1999), which is >1000 bytes and
    // gets corrupted above regardless of which hash is being looked up.
    await expect(ranged.get(1500)).rejects.toThrow(/integrity violation/);
  });
});
