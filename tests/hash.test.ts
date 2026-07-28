import { describe, expect, it } from "vitest";
import { generateHashes, packHash, unpackHash } from "../src/fingerprint/hash.js";
import type { Peak } from "../src/fingerprint/peaks.js";

describe("packHash / unpackHash", () => {
  it("round-trips boundary values", () => {
    const cases: Array<[number, number, number]> = [
      [0, 0, 0],
      [511, 511, 1023],
      [0, 511, 1023],
      [511, 0, 0],
    ];
    for (const [anchorBin, targetBin, frameDelta] of cases) {
      const hash = packHash(anchorBin, targetBin, frameDelta);
      expect(hash).toBeGreaterThanOrEqual(0);
      expect(unpackHash(hash)).toEqual({ anchorBin, targetBin, frameDelta });
    }
  });

  it("throws rather than silently truncating an out-of-range component", () => {
    expect(() => packHash(512, 0, 0)).toThrow();
    expect(() => packHash(0, 512, 0)).toThrow();
    expect(() => packHash(0, 0, 1024)).toThrow();
  });
});

function peak(frameIndex: number, binIndex: number): Peak {
  return { frameIndex, binIndex, magnitude: 1 };
}

describe("generateHashes", () => {
  it("pairs each anchor with the first `fanout` peaks in its target zone", () => {
    const peaks: Peak[] = [
      peak(0, 1), // anchor
      peak(1, 2), // delta 1: below min (2), excluded
      peak(2, 3), // delta 2: match
      peak(3, 4), // delta 3: match (fanout reached at 2)
      peak(4, 5), // delta 4: in range but fanout already met
      peak(10, 6), // delta 10: above max (5), stops the scan
    ];

    const hashes = generateHashes(peaks, {
      targetZoneMinFrames: 2,
      targetZoneMaxFrames: 5,
      fanout: 2,
    });

    const fromAnchorZero = hashes.filter((h) => h.frameIndex === 0).map((h) => unpackHash(h.hash));
    expect(fromAnchorZero).toEqual([
      { anchorBin: 1, targetBin: 3, frameDelta: 2 },
      { anchorBin: 1, targetBin: 4, frameDelta: 3 },
    ]);
  });

  it("emits hashes even for an anchor with fewer than fanout targets available", () => {
    const peaks: Peak[] = [peak(0, 1), peak(2, 2)];
    const hashes = generateHashes(peaks, {
      targetZoneMinFrames: 2,
      targetZoneMaxFrames: 64,
      fanout: 5,
    });
    expect(hashes).toHaveLength(1);
    expect(unpackHash(hashes[0]!.hash)).toEqual({ anchorBin: 1, targetBin: 2, frameDelta: 2 });
  });

  it("emits nothing for an anchor whose only later peaks are out of the target zone", () => {
    const peaks: Peak[] = [peak(0, 1), peak(1, 2)];
    const hashes = generateHashes(peaks, {
      targetZoneMinFrames: 2,
      targetZoneMaxFrames: 64,
      fanout: 5,
    });
    expect(hashes).toEqual([]);
  });

  it("stores the anchor's frame as the hash's time offset, never an absolute pair of times", () => {
    const peaks: Peak[] = [peak(5, 1), peak(8, 2)];
    const hashes = generateHashes(peaks, {
      targetZoneMinFrames: 2,
      targetZoneMaxFrames: 64,
      fanout: 5,
    });
    expect(hashes).toEqual([{ hash: packHash(1, 2, 3), frameIndex: 5 }]);
  });
});
