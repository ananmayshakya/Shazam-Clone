import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { FingerprintParams } from "../fingerprint/index.js";
import { fingerprint } from "../fingerprint/index.js";
import { match } from "../fingerprint/match.js";
import * as params from "../fingerprint/params.js";
import { loadFmaTrackIdMap } from "./catalogTrackIds.js";
import { resolveFmaDataDir } from "./dataDir.js";
import { decodeToFloat32Mono, DECODE_SAMPLE_RATE_HZ } from "./decodeAudio.js";
import { addNoiseAtSnr } from "./degrade.js";
import { fmaRelativePath } from "./fmaManifest.js";
import { InMemoryHashIndex } from "./hashIndex.js";
import { mulberry32, shuffle } from "./rng.js";
import { buildSubsetIndex, type SubsetEntry } from "./sweepBuildIndex.js";

const SUBSET_SEED = 990727;
const SUBSET_SIZE = Number(process.env["SWEEP_SUBSET_SIZE"] ?? 1000);
const HOLDOUT_SIZE = Number(process.env["SWEEP_HOLDOUT_SIZE"] ?? 100); // out of the subset — the rest are indexed
const ACCURACY_TEST_SIZE = Number(process.env["SWEEP_ACCURACY_SIZE"] ?? 100); // sampled from the indexed portion
const QUERY_LENGTH_S = 5;
const SNR_DB = 10;

const DENSITY_VALUES = [15, 20, 25, 30, 40, 50];
const FANOUT_VALUES = [3, 5, 8];

const baseFingerprintParams: Omit<FingerprintParams, "targetPeaksPerSecond" | "fanout"> = {
  targetSampleRateHz: params.targetSampleRateHz,
  fftSize: params.fftSize,
  hopSize: params.hopSize,
  peakNeighbourhoodBins: params.peakNeighbourhoodBins,
  peakNeighbourhoodFrames: params.peakNeighbourhoodFrames,
  bandEdgesHz: params.bandEdgesHz,
  targetZoneMinFrames: params.targetZoneMinFrames,
  targetZoneMaxFrames: params.targetZoneMaxFrames,
};

const matchParams = { minScore: params.matchMinScore, minConfidence: params.matchMinConfidence };

interface SweepPoint {
  label: string;
  targetPeaksPerSecond: number;
  fanout: number;
  accuracy: number;
  accuracyCorrect: number;
  accuracyTotal: number;
  falsePositiveRate: number;
  falsePositiveCount: number;
  falsePositiveTotal: number;
  indexSizeBytes: number;
  failedTrackCount: number;
}

async function evaluate(
  label: string,
  fpParams: FingerprintParams,
  indexEntries: SubsetEntry[],
  accuracyEntries: SubsetEntry[],
  holdoutEntries: SubsetEntry[],
  outPath: string,
): Promise<SweepPoint> {
  console.log(`\n=== ${label} ===`);
  const buildResult = await buildSubsetIndex(indexEntries, fpParams, outPath);
  console.log(
    `  built: ${String(buildResult.recordCount)} records, ${String(buildResult.fileSizeBytes)} bytes, ` +
      `${String(buildResult.failedTrackIds.length)} failed`,
  );
  const index = await InMemoryHashIndex.load(outPath);

  let correct = 0;
  for (const entry of accuracyEntries) {
    const full = await decodeToFloat32Mono(entry.audioPath);
    const offsetRng = mulberry32(fnv1a(`sweep-acc-offset:${String(entry.trackId)}`));
    const durationS = full.length / DECODE_SAMPLE_RATE_HZ;
    const maxOffsetS = Math.max(0, durationS - QUERY_LENGTH_S);
    const offsetS = maxOffsetS > 0 ? offsetRng() * maxOffsetS : 0;
    const start = Math.floor(offsetS * DECODE_SAMPLE_RATE_HZ);
    const length = Math.min(Math.floor(QUERY_LENGTH_S * DECODE_SAMPLE_RATE_HZ), full.length - start);
    const excerpt = full.slice(start, start + length);
    const noisy = addNoiseAtSnr(excerpt, SNR_DB, "white", fnv1a(`sweep-acc-noise:${String(entry.trackId)}`));
    // See benchmark.ts's runOneTrial: a peak on the Nyquist bin can overflow
    // hash.ts's 9-bit field. One skipped query must not abort the sweep.
    try {
      const hashes = fingerprint(noisy, DECODE_SAMPLE_RATE_HZ, fpParams);
      const results = await match(hashes, index, matchParams);
      if (results[0]?.trackId === entry.trackId) {
        correct += 1;
      }
    } catch {
      // counts as a miss, not a crash
    }
  }

  let falsePositives = 0;
  for (const entry of holdoutEntries) {
    const full = await decodeToFloat32Mono(entry.audioPath);
    const offsetRng = mulberry32(fnv1a(`sweep-fp-offset:${String(entry.trackId)}`));
    const durationS = full.length / DECODE_SAMPLE_RATE_HZ;
    const maxOffsetS = Math.max(0, durationS - QUERY_LENGTH_S);
    const offsetS = maxOffsetS > 0 ? offsetRng() * maxOffsetS : 0;
    const start = Math.floor(offsetS * DECODE_SAMPLE_RATE_HZ);
    const length = Math.min(Math.floor(QUERY_LENGTH_S * DECODE_SAMPLE_RATE_HZ), full.length - start);
    const excerpt = full.slice(start, start + length);
    try {
      const hashes = fingerprint(excerpt, DECODE_SAMPLE_RATE_HZ, fpParams);
      const results = await match(hashes, index, matchParams);
      if (results.length > 0) {
        falsePositives += 1;
      }
    } catch {
      // counts as no-match, not a crash
    }
  }

  const point: SweepPoint = {
    label,
    targetPeaksPerSecond: fpParams.targetPeaksPerSecond,
    fanout: fpParams.fanout,
    accuracy: (correct / accuracyEntries.length) * 100,
    accuracyCorrect: correct,
    accuracyTotal: accuracyEntries.length,
    falsePositiveRate: (falsePositives / holdoutEntries.length) * 100,
    falsePositiveCount: falsePositives,
    falsePositiveTotal: holdoutEntries.length,
    indexSizeBytes: buildResult.fileSizeBytes,
    failedTrackCount: buildResult.failedTrackIds.length,
  };
  console.log(
    `  accuracy=${point.accuracy.toFixed(1)}% (${String(correct)}/${String(accuracyEntries.length)}) ` +
      `fp=${point.falsePositiveRate.toFixed(1)}% (${String(falsePositives)}/${String(holdoutEntries.length)}) ` +
      `size=${String(point.indexSizeBytes)}B`,
  );
  return point;
}

function fnv1a(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

async function main(): Promise<void> {
  const tracksPath = path.join(process.cwd(), "catalog", "tracks.json");
  const [tracksJson, fmaTrackIdMap] = await Promise.all([
    readFile(tracksPath, "utf8").then((t) => JSON.parse(t) as { trackId: number; source: string }[]),
    loadFmaTrackIdMap(),
  ]);
  const indexedFmaTrackIds = new Set(tracksJson.filter((t) => t.source === "fma").map((t) => t.trackId));
  const candidateTrackIds = [...fmaTrackIdMap.keys()].filter((id) => indexedFmaTrackIds.has(id));

  const shuffled = shuffle(candidateTrackIds, mulberry32(SUBSET_SEED));
  const subset = shuffled.slice(0, SUBSET_SIZE);
  const holdoutIds = subset.slice(0, HOLDOUT_SIZE);
  const indexedIds = subset.slice(HOLDOUT_SIZE);
  const accuracyIds = shuffle(indexedIds, mulberry32(SUBSET_SEED + 1)).slice(0, ACCURACY_TEST_SIZE);

  const fmaDataDir = resolveFmaDataDir();
  const toEntry = (trackId: number): SubsetEntry => {
    const record = fmaTrackIdMap.get(trackId);
    if (!record) throw new Error(`no fma record for ${String(trackId)}`);
    const audioPath = path.join(fmaDataDir, "fma_small", ...fmaRelativePath(record.trackId).split("/"));
    return { trackId, audioPath };
  };

  const indexEntries = indexedIds.map(toEntry);
  const accuracyEntries = accuracyIds.map(toEntry);
  const holdoutEntries = holdoutIds.map(toEntry);

  console.log(
    `Subset: ${String(indexEntries.length)} indexed, ${String(accuracyEntries.length)} accuracy queries, ` +
      `${String(holdoutEntries.length)} holdout queries. Query length ${String(QUERY_LENGTH_S)}s @ ${String(SNR_DB)}dB white noise.`,
  );

  const scratchDir = path.join(process.cwd(), "data", "sweep-scratch");
  const points: SweepPoint[] = [];

  console.log("\n--- Peak density sweep ---");
  for (const density of DENSITY_VALUES) {
    const fpParams: FingerprintParams = { ...baseFingerprintParams, targetPeaksPerSecond: density, fanout: params.fanout };
    const outPath = path.join(scratchDir, `density-${String(density)}.bin`);
    const point = await evaluate(`density=${String(density)}`, fpParams, indexEntries, accuracyEntries, holdoutEntries, outPath);
    points.push(point);
    await rm(outPath, { force: true });
  }

  const eligibleDensity = points.filter((p) => p.falsePositiveRate < 1);
  const bestDensityPoint =
    eligibleDensity.length > 0
      ? eligibleDensity.reduce((a, b) => (b.accuracy > a.accuracy ? b : a))
      : points.reduce((a, b) => (b.accuracy > a.accuracy ? b : a));
  const bestDensity = bestDensityPoint.targetPeaksPerSecond;
  console.log(
    `\nBest density: ${String(bestDensity)} (${eligibleDensity.length > 0 ? "met <1% FP" : "NONE met <1% FP — picked highest accuracy anyway, flag this"})`,
  );

  console.log("\n--- Fanout sweep (at best density) ---");
  const fanoutPoints: SweepPoint[] = [];
  for (const fanout of FANOUT_VALUES) {
    const fpParams: FingerprintParams = { ...baseFingerprintParams, targetPeaksPerSecond: bestDensity, fanout };
    const outPath = path.join(scratchDir, `fanout-${String(fanout)}.bin`);
    const point = await evaluate(`fanout=${String(fanout)}`, fpParams, indexEntries, accuracyEntries, holdoutEntries, outPath);
    points.push(point);
    fanoutPoints.push(point);
    await rm(outPath, { force: true });
  }

  const eligibleFanout = fanoutPoints.filter((p) => p.falsePositiveRate < 1);
  const bestFanoutPoint =
    eligibleFanout.length > 0
      ? eligibleFanout.reduce((a, b) => (b.accuracy > a.accuracy ? b : a))
      : fanoutPoints.reduce((a, b) => (b.accuracy > a.accuracy ? b : a));
  const bestFanout = bestFanoutPoint.fanout;

  console.log(
    `\nBest fanout: ${String(bestFanout)} (${eligibleFanout.length > 0 ? "met <1% FP" : "NONE met <1% FP — picked highest accuracy anyway, flag this"})`,
  );
  console.log(`\nChosen: targetPeaksPerSecond=${String(bestDensity)}, fanout=${String(bestFanout)}`);

  const benchmarkDir = path.join(process.cwd(), "benchmark");
  await writeFile(
    path.join(benchmarkDir, "sweep_results.json"),
    JSON.stringify({ points, chosen: { targetPeaksPerSecond: bestDensity, fanout: bestFanout } }, null, 2),
    "utf8",
  );
  console.log("\nWrote benchmark/sweep_results.json");
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
