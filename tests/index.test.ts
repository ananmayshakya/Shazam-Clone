import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { fingerprint, type FingerprintParams } from "../src/fingerprint/index.js";
import { findPeaks } from "../src/fingerprint/peaks.js";
import { computeSpectrogram } from "../src/fingerprint/spectrogram.js";
import { resample } from "../src/fingerprint/resample.js";
import * as params from "../src/fingerprint/params.js";
import { readWavFixture } from "./wavFixture.js";

const fixturePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "golden.wav",
);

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

// Deterministic LCG so noise-robustness tests don't flake between runs.
function makeLcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function addNoiseAtSnr(samples: Float32Array, snrDb: number, seed: number): Float32Array {
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i += 1) {
    sumSquares += (samples[i] as number) * (samples[i] as number);
  }
  const signalRms = Math.sqrt(sumSquares / samples.length);
  const noiseRms = signalRms / 10 ** (snrDb / 20);

  const rand = makeLcg(seed);
  const noisy = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    // Sum of 12 uniforms ~ approximates a Gaussian, centred by subtracting 6.
    let gaussian = 0;
    for (let k = 0; k < 12; k += 1) {
      gaussian += rand();
    }
    gaussian -= 6;
    noisy[i] = (samples[i] as number) + gaussian * noiseRms;
  }
  return noisy;
}

describe("fingerprint golden test", () => {
  it("matches the committed hash snapshot for the golden fixture", () => {
    const { samples, sampleRateHz } = readWavFixture(fixturePath);
    const hashes = fingerprint(samples, sampleRateHz, fingerprintParams);
    expect(hashes).toMatchSnapshot();
  });
});

describe("fingerprint amplitude invariance", () => {
  it("produces an identical hash list when every sample is scaled by 0.5", () => {
    const { samples, sampleRateHz } = readWavFixture(fixturePath);
    const scaled = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      scaled[i] = (samples[i] as number) * 0.5;
    }

    const original = fingerprint(samples, sampleRateHz, fingerprintParams);
    const halved = fingerprint(scaled, sampleRateHz, fingerprintParams);

    expect(halved).toEqual(original);
  });
});

describe("fingerprint noise robustness", () => {
  it("preserves at least 70% of hashes under 20dB SNR white noise", () => {
    const { samples, sampleRateHz } = readWavFixture(fixturePath);
    const noisy = addNoiseAtSnr(samples, 20, 0xbadc0de);

    const original = fingerprint(samples, sampleRateHz, fingerprintParams);
    const noisyHashes = new Set(fingerprint(noisy, sampleRateHz, fingerprintParams).map((h) => h.hash));

    const preserved = original.filter((h) => noisyHashes.has(h.hash)).length;
    const fraction = preserved / original.length;
    expect(fraction).toBeGreaterThanOrEqual(0.7);
  });
});

describe("peak density", () => {
  it("stays within +/-30% of targetPeaksPerSecond on the golden fixture", () => {
    const { samples, sampleRateHz } = readWavFixture(fixturePath);
    const resampled = resample(samples, sampleRateHz, params.targetSampleRateHz);
    const spectrogram = computeSpectrogram(resampled, {
      fftSize: params.fftSize,
      hopSize: params.hopSize,
    });
    const peaks = findPeaks(spectrogram, {
      sampleRateHz: params.targetSampleRateHz,
      fftSize: params.fftSize,
      hopSize: params.hopSize,
      peakNeighbourhoodBins: params.peakNeighbourhoodBins,
      peakNeighbourhoodFrames: params.peakNeighbourhoodFrames,
      targetPeaksPerSecond: params.targetPeaksPerSecond,
      bandEdgesHz: params.bandEdgesHz,
    });

    const durationSeconds = samples.length / sampleRateHz;
    const peaksPerSecond = peaks.length / durationSeconds;

    expect(peaksPerSecond).toBeGreaterThanOrEqual(params.targetPeaksPerSecond * 0.7);
    expect(peaksPerSecond).toBeLessThanOrEqual(params.targetPeaksPerSecond * 1.3);
  });
});
