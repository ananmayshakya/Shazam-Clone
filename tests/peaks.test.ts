import { describe, expect, it } from "vitest";
import { findPeaks, type PeaksParams } from "../src/fingerprint/peaks.js";
import type { Spectrogram } from "../src/fingerprint/spectrogram.js";

function makeSpectrogram(grid: number[][]): Spectrogram {
  const frames = grid.map((row) => new Float32Array(row));
  const binCount = grid[0]?.length ?? 0;
  return { frames, frameCount: frames.length, binCount };
}

const noDensityCulling: Pick<PeaksParams, "targetPeaksPerSecond" | "bandEdgesHz"> = {
  targetPeaksPerSecond: 1000,
  bandEdgesHz: [0, 1_000_000],
};

describe("findPeaks", () => {
  it("finds exactly the known local maximum in a synthetic spectrogram", () => {
    const grid = [
      [1, 1, 1, 1, 1, 1],
      [1, 1, 1, 2, 1, 1],
      [1, 1, 1, 9, 1, 1],
      [1, 1, 1, 2, 1, 1],
      [1, 1, 1, 1, 1, 1],
    ];
    const params: PeaksParams = {
      sampleRateHz: 1000,
      fftSize: 10,
      hopSize: 10,
      peakNeighbourhoodBins: 3,
      peakNeighbourhoodFrames: 3,
      ...noDensityCulling,
    };

    const peaks = findPeaks(makeSpectrogram(grid), params);
    expect(peaks).toEqual([{ frameIndex: 2, binIndex: 3, magnitude: 9 }]);
  });

  it("rejects a flat plateau: no neighbour may tie the candidate", () => {
    const grid = [
      [5, 5, 5],
      [5, 5, 5],
      [5, 5, 5],
    ];
    const params: PeaksParams = {
      sampleRateHz: 1000,
      fftSize: 4,
      hopSize: 10,
      peakNeighbourhoodBins: 3,
      peakNeighbourhoodFrames: 3,
      ...noDensityCulling,
    };
    expect(findPeaks(makeSpectrogram(grid), params)).toEqual([]);
  });

  it("caps peaks per band per second to targetPeaksPerSecond / bandCount", () => {
    // Single frame, isolated spikes at bins 2, 6, 10, 14, 18 (gap >= 2 so
    // neighbourhoods don't overlap), all in one band and one time slice.
    const bins = new Array(21).fill(0);
    const spikes: Record<number, number> = { 2: 5, 6: 9, 10: 3, 14: 7, 18: 1 };
    for (const [bin, magnitude] of Object.entries(spikes)) {
      bins[Number(bin)] = magnitude;
    }
    const grid = [bins];
    const params: PeaksParams = {
      sampleRateHz: 100,
      fftSize: 20,
      hopSize: 10,
      peakNeighbourhoodBins: 3,
      peakNeighbourhoodFrames: 3,
      targetPeaksPerSecond: 2,
      bandEdgesHz: [0, 1_000_000],
    };

    const peaks = findPeaks(makeSpectrogram(grid), params);
    expect(peaks).toEqual([
      { frameIndex: 0, binIndex: 6, magnitude: 9 },
      { frameIndex: 0, binIndex: 14, magnitude: 7 },
    ]);
  });

  it("returns peaks sorted by frameIndex then binIndex", () => {
    const grid = [
      [0, 0, 0, 0, 0],
      [0, 9, 0, 9, 0],
      [0, 0, 0, 0, 0],
    ];
    const params: PeaksParams = {
      sampleRateHz: 1000,
      fftSize: 8,
      hopSize: 10,
      peakNeighbourhoodBins: 3,
      peakNeighbourhoodFrames: 3,
      ...noDensityCulling,
    };
    const peaks = findPeaks(makeSpectrogram(grid), params);
    expect(peaks.map((p) => [p.frameIndex, p.binIndex])).toEqual([
      [1, 1],
      [1, 3],
    ]);
  });
});
