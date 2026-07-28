import type { HashEntry } from "./hash.js";
import type { PackedRecord } from "./record.js";

// An in-memory implementation of this backs the Node build tools; a second
// one backed by HTTP range requests against the sharded index backs the
// browser. The matcher below
// only ever calls `get`, so it cannot tell which it is talking to. `get` may
// return synchronously (in-memory) or a Promise (network) — the matcher
// awaits either way.
export interface HashLookup {
  get(hash: number): PackedRecord[] | Promise<PackedRecord[]>;
}

export interface MatchParams {
  minScore: number;
  minConfidence: number;
}

export interface MatchResult {
  trackId: number;
  score: number;
  confidence: number;
}

export interface HistogramBucket {
  offsetDelta: number;
  count: number;
}

// A track's full offset-delta histogram, kept regardless of whether it clears
// the match thresholds — a rejected candidate's flat histogram is exactly
// what proves the algorithm isn't just guessing.
export interface CandidateHistogram {
  trackId: number;
  bestOffsetDelta: number;
  bestCount: number;
  confidence: number;
  histogram: HistogramBucket[];
}

export interface MatchWithCandidates {
  results: MatchResult[];
  candidates: CandidateHistogram[];
}

// Shared core of offset-histogram voting: for every trackId any query hash
// hit, bucket hit counts by (trackId, offsetDelta). A true match's peaks
// agree on one offsetDelta — the query and the indexed track are the same
// audio, just starting at different points, so every matching hash pair sits
// at the same time offset from each other. Hash collisions from unrelated
// tracks land at essentially random offsets and spread thinly across many
// buckets. Counting raw hash hits instead of finding this coherent spike is
// the standard way to get this kind of matching wrong — two tracks that
// merely share a lot of individual hashes would look identical to a track
// that actually matches.
async function buildBuckets(
  queryHashes: readonly HashEntry[],
  lookup: HashLookup,
): Promise<Map<number, Map<number, number>>> {
  const buckets = new Map<number, Map<number, number>>();

  for (const query of queryHashes) {
    const records = await lookup.get(query.hash);
    for (const record of records) {
      let trackBuckets = buckets.get(record.trackId);
      if (trackBuckets === undefined) {
        trackBuckets = new Map<number, number>();
        buckets.set(record.trackId, trackBuckets);
      }
      const offsetDelta = record.frameOffset - query.frameIndex;
      trackBuckets.set(offsetDelta, (trackBuckets.get(offsetDelta) ?? 0) + 1);
    }
  }
  return buckets;
}

// Reduces one track's raw offset buckets to its winning offset, a confidence
// score (winning count over the noise floor of its other buckets), and the
// full histogram for display.
function summarizeCandidate(trackId: number, trackBuckets: Map<number, number>): CandidateHistogram {
  let bestOffsetDelta = 0;
  let bestCount = 0;
  for (const [offsetDelta, count] of trackBuckets) {
    if (count > bestCount) {
      bestCount = count;
      bestOffsetDelta = offsetDelta;
    }
  }

  const otherCounts: number[] = [];
  const histogram: HistogramBucket[] = [];
  for (const [offsetDelta, count] of trackBuckets) {
    histogram.push({ offsetDelta, count });
    if (offsetDelta !== bestOffsetDelta) {
      otherCounts.push(count);
    }
  }
  histogram.sort((a, b) => a.offsetDelta - b.offsetDelta);

  const mean =
    otherCounts.length > 0 ? otherCounts.reduce((a, b) => a + b, 0) / otherCounts.length : 0;
  const variance =
    otherCounts.length > 0
      ? otherCounts.reduce((acc, c) => acc + (c - mean) ** 2, 0) / otherCounts.length
      : 0;
  const noiseFloor = mean + 2 * Math.sqrt(variance);
  // noiseFloor is 0 when a track has no buckets besides its winner — an
  // uncontested single spike. bestCount / 0 is +Infinity in IEEE 754
  // (bestCount is always > 0 here), which correctly reads as maximum
  // confidence rather than NaN.
  const confidence = bestCount / noiseFloor;

  return { trackId, bestOffsetDelta, bestCount, confidence, histogram };
}

// Offset-histogram voting: returns only the tracks that clear both
// thresholds, sorted by descending score. See buildBuckets for the algorithm.
export async function match(
  queryHashes: readonly HashEntry[],
  lookup: HashLookup,
  params: MatchParams,
): Promise<MatchResult[]> {
  const buckets = await buildBuckets(queryHashes, lookup);
  const results: MatchResult[] = [];
  for (const [trackId, trackBuckets] of buckets) {
    const candidate = summarizeCandidate(trackId, trackBuckets);
    if (candidate.bestCount >= params.minScore && candidate.confidence >= params.minConfidence) {
      results.push({ trackId: candidate.trackId, score: candidate.bestCount, confidence: candidate.confidence });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

// Same voting pass as match(), but also returns the full offset histogram for
// the top few candidate tracks by raw hit count — including ones that don't
// clear the thresholds. Built for the live offset-histogram visualisation:
// watching a flat scatter fail to spike is as informative as watching one
// lock in.
export async function matchWithCandidates(
  queryHashes: readonly HashEntry[],
  lookup: HashLookup,
  params: MatchParams,
  topCandidateCount = 5,
): Promise<MatchWithCandidates> {
  const buckets = await buildBuckets(queryHashes, lookup);
  const candidates = [...buckets.entries()]
    .map(([trackId, trackBuckets]) => summarizeCandidate(trackId, trackBuckets))
    .sort((a, b) => b.bestCount - a.bestCount);

  const results: MatchResult[] = candidates
    .filter((c) => c.bestCount >= params.minScore && c.confidence >= params.minConfidence)
    .map((c) => ({ trackId: c.trackId, score: c.bestCount, confidence: c.confidence }))
    .sort((a, b) => b.score - a.score);

  return { results, candidates: candidates.slice(0, topCandidateCount) };
}
