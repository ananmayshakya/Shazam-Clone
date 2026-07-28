import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fingerprint, type FingerprintParams } from "../fingerprint/index.js";
import { match, type HashLookup } from "../fingerprint/match.js";
import type { PackedRecord } from "../fingerprint/record.js";
import * as params from "../fingerprint/params.js";
import { loadFmaTrackIdMap } from "./catalogTrackIds.js";
import { resolveFmaDataDir } from "./dataDir.js";
import { decodeToFloat32Mono, DECODE_SAMPLE_RATE_HZ } from "./decodeAudio.js";
import {
  addNoiseAtSnr,
  attenuateVolume,
  degradeCodecMp3,
  degradeTimeStretch,
} from "./degrade.js";
import { fmaRelativePath } from "./fmaManifest.js";
import { InMemoryHashIndex } from "./hashIndex.js";
import { runPool } from "./pool.js";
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
const ACCURACY_SAMPLE_SIZE = Number(process.env["BENCHMARK_ACCURACY_SAMPLE"] ?? 300);
const HOLDOUT_SIZE = Number(process.env["BENCHMARK_HOLDOUT_SAMPLE"] ?? 100);
const QUERY_LENGTHS_S = [2, 3, 5, 10];

// Wraps the production index but strips out records belonging to a given
// trackId. Filtering lookup results by trackId is mathematically equivalent
// to that track never having been fingerprinted into the index in the first
// place, because the matcher (match.ts) only ever consults per-hash lookup
// results and buckets them by trackId — so this gives a true "not in the
// index" holdout without a second multi-hour index build.
class ExcludingHashIndex implements HashLookup {
  constructor(
    private readonly inner: InMemoryHashIndex,
    private readonly excludedTrackId: number,
  ) {}

  get(hash: number): PackedRecord[] {
    return this.inner.get(hash).filter((r) => r.trackId !== this.excludedTrackId);
  }
}

interface Degradation {
  name: string;
  apply(samples: Float32Array, sampleRateHz: number, seed: number): Promise<Float32Array>;
}

const degradations: Degradation[] = [
  { name: "clean", apply: (s) => Promise.resolve(s) },
  { name: "noise-white-20db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 20, "white", seed)) },
  { name: "noise-white-10db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 10, "white", seed)) },
  { name: "noise-white-5db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 5, "white", seed)) },
  { name: "noise-white-0db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 0, "white", seed)) },
  { name: "noise-pink-20db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 20, "pink", seed)) },
  { name: "noise-pink-10db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 10, "pink", seed)) },
  { name: "noise-pink-5db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 5, "pink", seed)) },
  { name: "noise-pink-0db", apply: (s, _sr, seed) => Promise.resolve(addNoiseAtSnr(s, 0, "pink", seed)) },
  { name: "codec-128kbps", apply: (s, sr) => degradeCodecMp3(s, sr, 128) },
  { name: "codec-64kbps", apply: (s, sr) => degradeCodecMp3(s, sr, 64) },
  { name: "codec-32kbps", apply: (s, sr) => degradeCodecMp3(s, sr, 32) },
  { name: "timestretch+2pct", apply: (s, sr) => degradeTimeStretch(s, sr, 1.02) },
  { name: "timestretch-2pct", apply: (s, sr) => degradeTimeStretch(s, sr, 0.98) },
  { name: "volume-10pct", apply: (s) => Promise.resolve(attenuateVolume(s, 0.1)) },
  {
    name: "combined-64kbps-pink10db",
    apply: async (s, sr, seed) => degradeCodecMp3(addNoiseAtSnr(s, 10, "pink", seed), sr, 64),
  },
];

interface Trial {
  trackId: number;
  isHoldout: boolean;
  queryLengthS: number;
  degradation: string;
  offsetS: number;
  rank1Correct: boolean | null; // null for holdout trials — there is no "correct" track
  falsePositive: boolean | null; // null for accuracy trials
  topTrackId: number | null;
  score: number | null;
  confidence: number | null;
  margin: number | null;
  matchTimeMs: number;
  error: string | null;
}

function fnv1a(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

async function runOneTrial(args: {
  trackId: number;
  fullSamples: Float32Array;
  sampleRateHz: number;
  queryLengthS: number;
  degradation: Degradation;
  lookup: HashLookup;
  isHoldout: boolean;
}): Promise<Trial> {
  const { trackId, fullSamples, sampleRateHz, queryLengthS, degradation, lookup, isHoldout } = args;

  const durationS = fullSamples.length / sampleRateHz;
  const offsetRng = mulberry32(fnv1a(`offset:${String(trackId)}:${String(queryLengthS)}`));
  const maxOffsetS = Math.max(0, durationS - queryLengthS);
  const offsetS = maxOffsetS > 0 ? offsetRng() * maxOffsetS : 0;
  const startSample = Math.floor(offsetS * sampleRateHz);
  const lengthSamples = Math.min(Math.floor(queryLengthS * sampleRateHz), fullSamples.length - startSample);
  const excerpt = fullSamples.slice(startSample, startSample + lengthSamples);

  const base = { trackId, isHoldout, queryLengthS, degradation: degradation.name, offsetS };

  // A peak landing exactly on the Nyquist bin overflows hash.ts's 9-bit
  // frequency field and throws by design: hash.ts caps at bin 511, but the
  // spectrogram's Nyquist bin is index 512. Noise injection can push a peak
  // there even when the clean track never does.
  // One unlucky trial must not take down the other ~19,000 — caught here,
  // flagged, and skipped, same as build-index.ts does for decode failures.
  try {
    const degradeSeed = fnv1a(`degrade:${String(trackId)}:${String(queryLengthS)}:${degradation.name}`);
    const degraded = await degradation.apply(excerpt, sampleRateHz, degradeSeed);

    const hashes = fingerprint(degraded, sampleRateHz, fingerprintParams);
    const start = performance.now();
    const results = await match(hashes, lookup, matchParams);
    const matchTimeMs = performance.now() - start;

    const top = results[0];
    const runnerUp = results[1];
    const margin = top ? (runnerUp ? top.score / runnerUp.score : Number.POSITIVE_INFINITY) : null;

    return {
      ...base,
      rank1Correct: isHoldout ? null : top !== undefined && top.trackId === trackId,
      falsePositive: isHoldout ? results.length > 0 : null,
      topTrackId: top?.trackId ?? null,
      score: top?.score ?? null,
      confidence: top?.confidence ?? null,
      margin,
      matchTimeMs,
      error: null,
    };
  } catch (err) {
    return {
      ...base,
      rank1Correct: null,
      falsePositive: null,
      topTrackId: null,
      score: null,
      confidence: null,
      margin: null,
      matchTimeMs: NaN,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  const indexPath = path.join(process.cwd(), "dist", "index.bin");
  const tracksPath = path.join(process.cwd(), "catalog", "tracks.json");

  console.log("Loading index and catalog...");
  const [index, tracksJson, fmaTrackIdMap] = await Promise.all([
    InMemoryHashIndex.load(indexPath),
    readFile(tracksPath, "utf8").then((t) => JSON.parse(t) as { trackId: number; source: string }[]),
    loadFmaTrackIdMap(),
  ]);

  const indexedFmaTrackIds = new Set(
    tracksJson.filter((t) => t.source === "fma").map((t) => t.trackId),
  );
  const candidateTrackIds = [...fmaTrackIdMap.keys()].filter((id) => indexedFmaTrackIds.has(id));
  console.log(`${String(candidateTrackIds.length)} indexed FMA tracks available to sample from`);

  const shuffled = shuffle(candidateTrackIds, mulberry32(SAMPLE_SEED));
  const accuracySample = shuffled.slice(0, ACCURACY_SAMPLE_SIZE);
  const holdoutSample = shuffled.slice(ACCURACY_SAMPLE_SIZE, ACCURACY_SAMPLE_SIZE + HOLDOUT_SIZE);
  console.log(
    `Accuracy sample: ${String(accuracySample.length)} tracks. Holdout sample: ${String(holdoutSample.length)} tracks.`,
  );

  const fmaDataDir = resolveFmaDataDir();
  const jobs = [
    ...accuracySample.map((trackId) => ({ trackId, isHoldout: false })),
    ...holdoutSample.map((trackId) => ({ trackId, isHoldout: true })),
  ];

  const allTrials: Trial[] = [];
  let tracksDone = 0;
  const concurrency = os.cpus().length;
  console.log(`Running benchmark with concurrency=${String(concurrency)}`);

  const startedAt = Date.now();
  await runPool(jobs, concurrency, async ({ trackId, isHoldout }) => {
    const record = fmaTrackIdMap.get(trackId);
    if (!record) {
      throw new Error(`no fma catalog record for trackId ${String(trackId)}`);
    }
    const relative = fmaRelativePath(record.trackId);
    const audioPath = path.join(fmaDataDir, "fma_small", ...relative.split("/"));
    const fullSamples = await decodeToFloat32Mono(audioPath);
    const lookup: HashLookup = isHoldout ? new ExcludingHashIndex(index, trackId) : index;

    for (const queryLengthS of QUERY_LENGTHS_S) {
      for (const degradation of degradations) {
        const trial = await runOneTrial({
          trackId,
          fullSamples,
          sampleRateHz: DECODE_SAMPLE_RATE_HZ,
          queryLengthS,
          degradation,
          lookup,
          isHoldout,
        });
        allTrials.push(trial);
      }
    }

    tracksDone += 1;
    if (tracksDone % 20 === 0 || tracksDone === jobs.length) {
      const elapsedS = (Date.now() - startedAt) / 1000;
      console.log(`  ${String(tracksDone)}/${String(jobs.length)} tracks (${elapsedS.toFixed(1)}s elapsed)`);
    }
  });

  const benchmarkDir = path.join(process.cwd(), "benchmark");
  await mkdir(benchmarkDir, { recursive: true });
  await writeFile(path.join(benchmarkDir, "results.json"), JSON.stringify(allTrials, null, 2), "utf8");

  const summary = summarize(allTrials);
  await writeFile(path.join(benchmarkDir, "results.md"), summary, "utf8");

  console.log("---");
  console.log(`Wrote benchmark/results.json (${String(allTrials.length)} trials) and results.md`);
}

function summarize(trials: Trial[]): string {
  const accuracyTrials = trials.filter((t) => !t.isHoldout);
  const holdoutTrials = trials.filter((t) => t.isHoldout);

  const degradationNames = [...new Set(accuracyTrials.map((t) => t.degradation))];

  const lines: string[] = [];
  lines.push("# Accuracy benchmark");
  lines.push("");
  lines.push(
    `Sample: ${String(new Set(accuracyTrials.map((t) => t.trackId)).size)} FMA tracks for accuracy, ` +
      `${String(new Set(holdoutTrials.map((t) => t.trackId)).size)} held-out FMA tracks for false-positive testing ` +
      `(held out by excluding their own records from every index lookup — equivalent to not indexing them at all).`,
  );
  lines.push(`Query lengths: ${QUERY_LENGTHS_S.join(", ")}s. Random offsets, uniformly sampled, seeded.`);
  lines.push(
    `Params at time of this run: targetPeaksPerSecond=${String(params.targetPeaksPerSecond)}, ` +
      `fanout=${String(params.fanout)}, matchMinScore=${String(params.matchMinScore)}, ` +
      `matchMinConfidence=${String(params.matchMinConfidence)}.`,
  );
  lines.push("");
  lines.push("## Top-1 accuracy by degradation and query length");
  lines.push("");
  lines.push(`| Degradation | ${QUERY_LENGTHS_S.map((l) => `${String(l)}s`).join(" | ")} |`);
  lines.push(`| --- | ${QUERY_LENGTHS_S.map(() => "---").join(" | ")} |`);
  for (const name of degradationNames) {
    const cells = QUERY_LENGTHS_S.map((len) => {
      const subset = accuracyTrials.filter((t) => t.degradation === name && t.queryLengthS === len);
      const correct = subset.filter((t) => t.rank1Correct === true).length;
      return subset.length > 0 ? `${((correct / subset.length) * 100).toFixed(1)}% (${String(correct)}/${String(subset.length)})` : "not measured";
    });
    lines.push(`| ${name} | ${cells.join(" | ")} |`);
  }
  lines.push("");

  const fpCount = holdoutTrials.filter((t) => t.falsePositive === true).length;
  const fpRate = holdoutTrials.length > 0 ? (fpCount / holdoutTrials.length) * 100 : NaN;
  lines.push("## False-positive rate");
  lines.push("");
  lines.push(
    `${String(fpCount)}/${String(holdoutTrials.length)} holdout trials produced a confident match against a track not in the index: ${fpRate.toFixed(2)}%.`,
  );
  lines.push("");

  const errored = trials.filter((t) => t.error !== null);
  lines.push("## Errored trials");
  lines.push("");
  if (errored.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      `${String(errored.length)}/${String(trials.length)} trials failed to fingerprint and are counted as misses ` +
        `(not false positives, not correct matches) in the tables above. Full reasons in results.json.`,
    );
    const byReason = new Map<string, number>();
    for (const t of errored) {
      const key = (t.error ?? "").split(":")[0] ?? t.error ?? "unknown";
      byReason.set(key, (byReason.get(key) ?? 0) + 1);
    }
    for (const [reason, count] of byReason) {
      lines.push(`- ${String(count)}x: ${reason}`);
    }
  }
  lines.push("");

  const matchTimes = trials
    .filter((t) => t.error === null)
    .map((t) => t.matchTimeMs)
    .sort((a, b) => a - b);
  const median = matchTimes.length > 0 ? matchTimes[Math.floor(matchTimes.length / 2)] : NaN;
  lines.push("## Match latency");
  lines.push("");
  lines.push(`Median match() wall-clock time across all ${String(trials.length)} trials: ${(median as number).toFixed(2)}ms.`);
  lines.push("");

  return lines.join("\n");
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
