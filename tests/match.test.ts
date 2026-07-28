import { describe, expect, it } from "vitest";
import { match, matchWithCandidates, type HashLookup } from "../src/fingerprint/match.js";
import type { HashEntry } from "../src/fingerprint/hash.js";
import type { PackedRecord } from "../src/fingerprint/record.js";

function fakeLookup(records: Map<number, PackedRecord[]>): HashLookup {
  return {
    get(hash: number): PackedRecord[] {
      return records.get(hash) ?? [];
    },
  };
}

describe("match", () => {
  it("picks the track whose hits agree on one offsetDelta over one with scattered hits", async () => {
    // Track 1: every hit lands at frameOffset = queryFrameIndex + 100 (coherent).
    // Track 2: same number of raw hits, but each at a different offsetDelta
    // (the pattern random hash collisions produce).
    const queryHashes: HashEntry[] = [
      { hash: 1, frameIndex: 0 },
      { hash: 2, frameIndex: 1 },
      { hash: 3, frameIndex: 2 },
      { hash: 4, frameIndex: 3 },
      { hash: 5, frameIndex: 4 },
      { hash: 6, frameIndex: 5 },
    ];
    const records = new Map<number, PackedRecord[]>([
      [1, [{ trackId: 1, frameOffset: 100 }, { trackId: 2, frameOffset: 50 }]],
      [2, [{ trackId: 1, frameOffset: 101 }, { trackId: 2, frameOffset: 60 }]],
      [3, [{ trackId: 1, frameOffset: 102 }, { trackId: 2, frameOffset: 70 }]],
      [4, [{ trackId: 1, frameOffset: 103 }, { trackId: 2, frameOffset: 80 }]],
      [5, [{ trackId: 1, frameOffset: 104 }, { trackId: 2, frameOffset: 90 }]],
      [6, [{ trackId: 1, frameOffset: 105 }, { trackId: 2, frameOffset: 200 }]],
    ]);

    const resolved = await match(queryHashes, fakeLookup(records), { minScore: 1, minConfidence: 0 });
    expect(resolved[0]?.trackId).toBe(1);
    expect(resolved[0]?.score).toBe(6);
    // track 2's hits scatter across 6 distinct offsets (best bucket count 1),
    // so its confidence is far lower than track 1's uncontested spike.
    const track2 = resolved.find((r) => r.trackId === 2);
    expect(track2).toBeDefined();
    expect((track2 as { confidence: number }).confidence).toBeLessThan(
      (resolved[0] as { confidence: number }).confidence,
    );
  });

  it("returns an empty list when nothing clears the thresholds", async () => {
    const queryHashes: HashEntry[] = [{ hash: 1, frameIndex: 0 }];
    const records = new Map<number, PackedRecord[]>([[1, [{ trackId: 9, frameOffset: 50 }]]]);

    const results = await match(queryHashes, fakeLookup(records), { minScore: 5, minConfidence: 0 });
    expect(results).toEqual([]);
  });

  it("returns an empty list for hashes with no candidates at all", async () => {
    const queryHashes: HashEntry[] = [{ hash: 1, frameIndex: 0 }];
    const results = await match(queryHashes, fakeLookup(new Map()), { minScore: 1, minConfidence: 0 });
    expect(results).toEqual([]);
  });

  it("awaits an async HashLookup the same as a sync one", async () => {
    const queryHashes: HashEntry[] = [
      { hash: 1, frameIndex: 0 },
      { hash: 2, frameIndex: 1 },
    ];
    const asyncLookup: HashLookup = {
      get(hash: number): Promise<PackedRecord[]> {
        return Promise.resolve(hash === 1 || hash === 2 ? [{ trackId: 5, frameOffset: hash + 99 }] : []);
      },
    };

    const results = await match(queryHashes, asyncLookup, { minScore: 1, minConfidence: 0 });
    expect(results).toEqual([{ trackId: 5, score: 2, confidence: Infinity }]);
  });

  it("sorts multiple accepted matches by descending score", async () => {
    const queryHashes: HashEntry[] = [
      { hash: 1, frameIndex: 0 },
      { hash: 2, frameIndex: 1 },
      { hash: 3, frameIndex: 2 },
    ];
    const records = new Map<number, PackedRecord[]>([
      [1, [{ trackId: 1, frameOffset: 10 }, { trackId: 2, frameOffset: 20 }]],
      [2, [{ trackId: 1, frameOffset: 11 }, { trackId: 2, frameOffset: 21 }]],
      [3, [{ trackId: 1, frameOffset: 12 }]],
    ]);

    const results = await match(queryHashes, fakeLookup(records), { minScore: 1, minConfidence: 0 });
    expect(results.map((r) => r.trackId)).toEqual([1, 2]);
    expect(results[0]?.score).toBe(3);
    expect(results[1]?.score).toBe(2);
  });
});

describe("matchWithCandidates", () => {
  it("returns the same accepted results as match()", async () => {
    const queryHashes: HashEntry[] = [
      { hash: 1, frameIndex: 0 },
      { hash: 2, frameIndex: 1 },
    ];
    const records = new Map<number, PackedRecord[]>([
      [1, [{ trackId: 1, frameOffset: 100 }]],
      [2, [{ trackId: 1, frameOffset: 101 }]],
    ]);

    const plain = await match(queryHashes, fakeLookup(records), { minScore: 1, minConfidence: 0 });
    const withCandidates = await matchWithCandidates(queryHashes, fakeLookup(records), {
      minScore: 1,
      minConfidence: 0,
    });
    expect(withCandidates.results).toEqual(plain);
  });

  it("includes a rejected track's flat histogram among the candidates", async () => {
    // Track 9's hits scatter across distinct offsets — never clears minScore=5,
    // so match() would omit it entirely, but its (flat) histogram should still
    // be visible for the "rejected match" visualisation.
    const queryHashes: HashEntry[] = [
      { hash: 1, frameIndex: 0 },
      { hash: 2, frameIndex: 1 },
      { hash: 3, frameIndex: 2 },
    ];
    const records = new Map<number, PackedRecord[]>([
      [1, [{ trackId: 9, frameOffset: 50 }]],
      [2, [{ trackId: 9, frameOffset: 61 }]],
      [3, [{ trackId: 9, frameOffset: 73 }]],
    ]);

    const { results, candidates } = await matchWithCandidates(queryHashes, fakeLookup(records), {
      minScore: 5,
      minConfidence: 0,
    });
    expect(results).toEqual([]);
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0]!;
    expect(candidate.trackId).toBe(9);
    expect(candidate.bestCount).toBe(1);
    expect(candidate.histogram).toHaveLength(3);
    expect(candidate.histogram.map((b) => b.count)).toEqual([1, 1, 1]);
  });

  it("caps the returned candidates at topCandidateCount, keeping the highest-scoring", async () => {
    const queryHashes: HashEntry[] = [
      { hash: 1, frameIndex: 0 },
      { hash: 2, frameIndex: 0 },
      { hash: 3, frameIndex: 0 },
    ];
    const records = new Map<number, PackedRecord[]>([
      [1, [{ trackId: 1, frameOffset: 10 }, { trackId: 2, frameOffset: 10 }, { trackId: 3, frameOffset: 10 }]],
      [2, [{ trackId: 1, frameOffset: 10 }, { trackId: 2, frameOffset: 10 }]],
      [3, [{ trackId: 1, frameOffset: 10 }]],
    ]);

    const { candidates } = await matchWithCandidates(
      queryHashes,
      fakeLookup(records),
      { minScore: 1, minConfidence: 0 },
      2,
    );
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.trackId)).toEqual([1, 2]);
  });
});
