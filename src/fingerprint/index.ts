import { resample } from "./resample.js";
import { computeSpectrogram } from "./spectrogram.js";
import { findPeaks } from "./peaks.js";
import { generateHashes, type HashEntry } from "./hash.js";

export interface FingerprintParams {
  targetSampleRateHz: number;
  fftSize: number;
  hopSize: number;
  peakNeighbourhoodBins: number;
  peakNeighbourhoodFrames: number;
  targetPeaksPerSecond: number;
  bandEdgesHz: readonly number[];
  targetZoneMinFrames: number;
  targetZoneMaxFrames: number;
  fanout: number;
}

// The one and only fingerprinting pipeline: resample -> spectrogram -> peaks
// -> hashes. Both the Node index builder and the browser query path call
// this same function, so the two can never drift apart.
export function fingerprint(
  samples: Float32Array,
  sampleRateHz: number,
  params: FingerprintParams,
): HashEntry[] {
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
  return generateHashes(peaks, {
    targetZoneMinFrames: params.targetZoneMinFrames,
    targetZoneMaxFrames: params.targetZoneMaxFrames,
    fanout: params.fanout,
  });
}
