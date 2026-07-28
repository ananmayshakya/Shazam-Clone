import type { Spectrogram } from "./spectrogram.js";

export interface Peak {
  frameIndex: number;
  binIndex: number;
  magnitude: number;
}

export interface PeaksParams {
  sampleRateHz: number;
  fftSize: number;
  hopSize: number;
  peakNeighbourhoodBins: number;
  peakNeighbourhoodFrames: number;
  targetPeaksPerSecond: number;
  bandEdgesHz: readonly number[];
}

// A bin is a local maximum if it strictly dominates every other bin in the
// surrounding neighbourhoodFrames x neighbourhoodBins rectangle. Strict
// comparison (never an absolute threshold) is what lets the same peak survive
// a volume change: doubling every sample doubles every magnitude but changes
// no ordering.
function findLocalMaxima(spectrogram: Spectrogram, params: PeaksParams): Peak[] {
  const { frames, frameCount, binCount } = spectrogram;
  const halfFrames = Math.floor(params.peakNeighbourhoodFrames / 2);
  const halfBins = Math.floor(params.peakNeighbourhoodBins / 2);

  const maxima: Peak[] = [];
  for (let f = 0; f < frameCount; f += 1) {
    const frame = frames[f] as Float32Array;
    for (let b = 0; b < binCount; b += 1) {
      const magnitude = frame[b] as number;
      let isPeak = true;

      for (let df = -halfFrames; isPeak && df <= halfFrames; df += 1) {
        const nf = f + df;
        if (nf < 0 || nf >= frameCount) {
          continue;
        }
        const neighbourFrame = frames[nf] as Float32Array;
        for (let db = -halfBins; db <= halfBins; db += 1) {
          if (df === 0 && db === 0) {
            continue;
          }
          const nb = b + db;
          if (nb < 0 || nb >= binCount) {
            continue;
          }
          if ((neighbourFrame[nb] as number) >= magnitude) {
            isPeak = false;
            break;
          }
        }
      }

      if (isPeak) {
        maxima.push({ frameIndex: f, binIndex: b, magnitude });
      }
    }
  }
  return maxima;
}

// Converts a frequency in Hz to the nearest spectrogram bin index, clamped to
// the range that actually exists in a spectrogram built with this fftSize.
function hzToBinIndex(hz: number, fftSize: number, sampleRateHz: number, binCount: number): number {
  const bin = Math.round((hz * fftSize) / sampleRateHz);
  return Math.min(Math.max(bin, 0), binCount - 1);
}

// Raw local maxima cluster in loud passages and vanish in quiet ones. Keeping
// only the strongest targetPeaksPerSecond/bandCount maxima per band per
// one-second time slice spreads selection evenly across both time and
// frequency, so a quiet intro still contributes peaks and a dense chorus
// doesn't drown out the high-frequency bins that carry most of the
// discriminative information.
function applyDensityControl(maxima: Peak[], params: PeaksParams, binCount: number): Peak[] {
  const bandEdges = params.bandEdgesHz;
  const bandCount = bandEdges.length - 1;
  const bandBinEdges = bandEdges.map((hz) => hzToBinIndex(hz, params.fftSize, params.sampleRateHz, binCount));
  const perBandCap = Math.max(1, Math.round(params.targetPeaksPerSecond / bandCount));

  function bandOf(binIndex: number): number {
    for (let i = 0; i < bandCount; i += 1) {
      const lo = bandBinEdges[i] as number;
      const hi = bandBinEdges[i + 1] as number;
      const isLastBand = i === bandCount - 1;
      if (binIndex >= lo && (binIndex < hi || (isLastBand && binIndex <= hi))) {
        return i;
      }
    }
    return bandCount - 1;
  }

  const groups = new Map<string, Peak[]>();
  for (const peak of maxima) {
    const timeSlice = Math.floor((peak.frameIndex * params.hopSize) / params.sampleRateHz);
    const band = bandOf(peak.binIndex);
    const key = `${timeSlice}:${band}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [peak]);
    } else {
      group.push(peak);
    }
  }

  const kept: Peak[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.magnitude - a.magnitude);
    for (let i = 0; i < Math.min(perBandCap, group.length); i += 1) {
      kept.push(group[i] as Peak);
    }
  }
  return kept;
}

// Finds constellation peaks in a spectrogram: local maxima in a time-frequency
// neighbourhood, density-capped per frequency band per second so the result
// is neither swamped by loud passages nor empty during quiet ones.
export function findPeaks(spectrogram: Spectrogram, params: PeaksParams): Peak[] {
  const maxima = findLocalMaxima(spectrogram, params);
  const kept = applyDensityControl(maxima, params, spectrogram.binCount);
  kept.sort((a, b) => a.frameIndex - b.frameIndex || a.binIndex - b.binIndex);
  return kept;
}
