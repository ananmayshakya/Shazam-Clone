import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { fingerprint, type FingerprintParams } from "../fingerprint/index.js";
import { match } from "../fingerprint/match.js";
import * as params from "../fingerprint/params.js";
import { RangeHashLookup } from "../browser/range-lookup.js";
import { loadFmaTrackIdMap } from "./catalogTrackIds.js";
import { resolveFmaDataDir } from "./dataDir.js";
import { decodeToFloat32Mono, DECODE_SAMPLE_RATE_HZ } from "./decodeAudio.js";
import { fmaRelativePath } from "./fmaManifest.js";
import { InMemoryHashIndex } from "./hashIndex.js";
import { mulberry32, shuffle } from "./rng.js";

const fingerprintParams: FingerprintParams = {
  targetSampleRateHz: params.targetSampleRateHz,
  fftSize: params.fftSize,
  hopSize: params.hopSize,
  peakNeighbourhoodBins: params.peakNeighbourhoodBins,
  peakNeighbourhoodFrames: params.peakNeighbourhoodFrames,
  targetPeaksPerSecond: params.targetPeaksPerSecond,
  bandEdgesHz: params.bandEdgesHz,
  targetZoneMinFrames: params.targetZoneMinFrames,
  targetZoneMaxFrames: params.targetZoneMaxFrames,
  fanout: params.fanout,
};
const matchParams = { minScore: params.matchMinScore, minConfidence: params.matchMinConfidence };

const SAMPLE_SEED = 20260727;
const CLIP_COUNT = 20;
const QUERY_LENGTH_S = 5;

// Serves dist/index.sharded.bin over HTTP exactly like a static host would:
// honors Range, returns 206 + Content-Range, never compresses. This is a
// local stand-in for GitHub Pages to verify RangeHashLookup's own logic
// (block lookup, coalescing, integrity checking) end-to-end against the real
// production index. It does NOT stand in for Task 0's live-CDN gzip check —
// that requires an actual GitHub Pages deployment and is reported separately.
async function serveShardedIndex(filePath: string, fileSize: number): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Length": String(fileSize) });
      res.end();
      return;
    }
    const rangeHeader = req.headers.range;
    if (!rangeHeader) {
      res.writeHead(200, { "Content-Length": String(fileSize) });
      readFile(filePath).then((buf) => res.end(buf)).catch(() => {
        res.destroy();
      });
      return;
    }
    const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader);
    if (!m) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), fileSize - 1);
    readFile(filePath)
      .then((buf) => {
        const chunk = buf.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Range": `bytes ${String(start)}-${String(end)}/${String(fileSize)}`,
          "Content-Length": String(chunk.length),
        });
        res.end(chunk);
      })
      .catch(() => {
        res.destroy();
      });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    url: `http://127.0.0.1:${String(port)}/index.sharded.bin`,
    close: () => new Promise<void>((resolve) => server.close(() => { resolve(); })),
  };
}

async function main(): Promise<void> {
  const shardedPath = path.join(process.cwd(), "dist", "index.sharded.bin");
  const plainPath = path.join(process.cwd(), "dist", "index.bin");
  const tracksPath = path.join(process.cwd(), "catalog", "tracks.json");

  const shardedStat = await stat(shardedPath);

  console.log("Loading in-memory index, sharded index (via local HTTP server), and catalog...");
  const server = await serveShardedIndex(shardedPath, shardedStat.size);
  const [inMemory, ranged, tracksJson, fmaTrackIdMap] = await Promise.all([
    InMemoryHashIndex.load(plainPath),
    RangeHashLookup.load([server.url]),
    readFile(tracksPath, "utf8").then((t) => JSON.parse(t) as { trackId: number; source: string }[]),
    loadFmaTrackIdMap(),
  ]);

  const indexedFmaTrackIds = new Set(tracksJson.filter((t) => t.source === "fma").map((t) => t.trackId));
  const candidateTrackIds = [...fmaTrackIdMap.keys()].filter((id) => indexedFmaTrackIds.has(id));
  const sample = shuffle(candidateTrackIds, mulberry32(SAMPLE_SEED)).slice(0, CLIP_COUNT);
  console.log(`Testing ${String(sample.length)} clips (${String(QUERY_LENGTH_S)}s each) of ${String(candidateTrackIds.length)} indexed FMA tracks`);

  const fmaDataDir = resolveFmaDataDir();
  let mismatches = 0;
  let firstQueryStats: { bytesTransferred: number; requestCount: number; hashCount: number } | null = null;

  for (const [i, trackId] of sample.entries()) {
    const record = fmaTrackIdMap.get(trackId);
    if (!record) {
      throw new Error(`no fma catalog record for trackId ${String(trackId)}`);
    }
    const relative = fmaRelativePath(record.trackId);
    const audioPath = path.join(fmaDataDir, "fma_small", ...relative.split("/"));
    const fullSamples = await decodeToFloat32Mono(audioPath);

    const offsetRng = mulberry32(trackId);
    const durationS = fullSamples.length / DECODE_SAMPLE_RATE_HZ;
    const maxOffsetS = Math.max(0, durationS - QUERY_LENGTH_S);
    const offsetS = maxOffsetS > 0 ? offsetRng() * maxOffsetS : 0;
    const startSample = Math.floor(offsetS * DECODE_SAMPLE_RATE_HZ);
    const lengthSamples = Math.min(
      Math.floor(QUERY_LENGTH_S * DECODE_SAMPLE_RATE_HZ),
      fullSamples.length - startSample,
    );
    const excerpt = fullSamples.slice(startSample, startSample + lengthSamples);

    const hashes = fingerprint(excerpt, DECODE_SAMPLE_RATE_HZ, fingerprintParams);

    const resultsInMemory = await match(hashes, inMemory, matchParams);

    const prefetchStats = await ranged.prefetch(hashes.map((h) => h.hash));
    if (i === 0) {
      firstQueryStats = { ...prefetchStats, hashCount: hashes.length };
    }
    const resultsRanged = await match(hashes, ranged, matchParams);

    const same = JSON.stringify(resultsInMemory) === JSON.stringify(resultsRanged);
    if (!same) {
      mismatches += 1;
      console.error(`  MISMATCH trackId=${String(trackId)}`);
      console.error(`    in-memory: ${JSON.stringify(resultsInMemory)}`);
      console.error(`    ranged:    ${JSON.stringify(resultsRanged)}`);
    } else {
      console.log(`  OK trackId=${String(trackId)}: top match ${JSON.stringify(resultsRanged[0] ?? null)}`);
    }
  }

  console.log("---");
  console.log(`${String(sample.length - mismatches)}/${String(sample.length)} clips: identical results between InMemoryHashIndex and RangeHashLookup`);
  if (firstQueryStats) {
    console.log(
      `First query (trackId=${String(sample[0])}): ${String(firstQueryStats.hashCount)} hashes, ` +
        `${String(firstQueryStats.bytesTransferred)} bytes transferred, ${String(firstQueryStats.requestCount)} requests`,
    );
  }

  await server.close();

  if (mismatches > 0) {
    console.error(`FAILED: ${String(mismatches)} mismatches`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
