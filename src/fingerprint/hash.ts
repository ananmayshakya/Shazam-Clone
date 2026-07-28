import type { Peak } from "./peaks.js";

export interface HashParams {
  targetZoneMinFrames: number;
  targetZoneMaxFrames: number;
  fanout: number;
}

export interface HashEntry {
  hash: number;
  frameIndex: number;
}

const freqBinBits = 9;
const maxFreqBin = (1 << freqBinBits) - 1; // 511
const frameDeltaBits = 10;
const maxFrameDelta = (1 << frameDeltaBits) - 1; // 1023

// Packs an anchor/target peak pair and their frame delta into the 28-bit
// layout: bits 0-8 anchor bin, bits 9-17 target bin, bits 18-27 frame delta.
// Absolute time never appears in the hash — only the delta — which is what
// lets a clip recorded from anywhere in a track still match the index.
export function packHash(anchorBin: number, targetBin: number, frameDelta: number): number {
  if (anchorBin > maxFreqBin || targetBin > maxFreqBin || frameDelta > maxFrameDelta) {
    throw new Error(
      `hash component out of range: anchorBin=${anchorBin} targetBin=${targetBin} frameDelta=${frameDelta}`,
    );
  }
  return ((anchorBin | (targetBin << freqBinBits) | (frameDelta << (2 * freqBinBits))) >>> 0);
}

// Inverse of packHash. Exists for tests to verify the bit layout round-trips;
// the matcher only ever needs the packed form.
export function unpackHash(hash: number): { anchorBin: number; targetBin: number; frameDelta: number } {
  return {
    anchorBin: hash & maxFreqBin,
    targetBin: (hash >>> freqBinBits) & maxFreqBin,
    frameDelta: (hash >>> (2 * freqBinBits)) & maxFrameDelta,
  };
}

// Generates one hash per (anchor, target) constellation pair. For each anchor
// peak, looks ahead to the first `fanout` peaks whose frame delta falls
// within [targetZoneMinFrames, targetZoneMaxFrames] and emits a hash for
// each. `peaks` must already be sorted by frameIndex then binIndex, or the
// target-zone lookup silently pairs the wrong peaks.
export function generateHashes(peaks: Peak[], params: HashParams): HashEntry[] {
  const { targetZoneMinFrames, targetZoneMaxFrames, fanout } = params;
  const entries: HashEntry[] = [];

  for (let i = 0; i < peaks.length; i += 1) {
    const anchor = peaks[i] as Peak;
    let matched = 0;
    for (let j = i + 1; j < peaks.length && matched < fanout; j += 1) {
      const target = peaks[j] as Peak;
      const frameDelta = target.frameIndex - anchor.frameIndex;
      if (frameDelta > targetZoneMaxFrames) {
        break;
      }
      if (frameDelta < targetZoneMinFrames) {
        continue;
      }
      entries.push({
        hash: packHash(anchor.binIndex, target.binIndex, frameDelta),
        frameIndex: anchor.frameIndex,
      });
      matched += 1;
    }
  }
  return entries;
}
