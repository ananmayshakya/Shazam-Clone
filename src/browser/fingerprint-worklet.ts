import { resample } from "../fingerprint/resample.js";
import { computeSpectrogram } from "../fingerprint/spectrogram.js";
import { findPeaks } from "../fingerprint/peaks.js";
import { generateHashes, unpackHash, type HashEntry } from "../fingerprint/hash.js";
import * as fpParams from "../fingerprint/params.js";

// Longest capture window the recognizer will ever ask for (see recognizer.ts's
// MAX_MATCH_SECONDS=12), plus headroom. Fixes the ring buffer's size so the
// constructor is the only place that allocates it.
const MAX_CAPTURE_SECONDS = 13;
// How often (in captured seconds) to recompute the fingerprint over the
// accumulated buffer and post the result. Once per second, not once per
// 128-sample callback — see the module comment below.
const ANALYSIS_INTERVAL_SECONDS = 1;

// Bins the downsampled spectrogram is reduced to for display. Posting the
// full ~513-bin spectrum every analysis tick is plenty small already (this is
// a once-a-second batch, not a per-frame message), but the renderer doesn't
// need spectral resolution finer than a screen has pixels for.
const DISPLAY_BIN_COUNT = 128;

export interface VisualPeak {
  frameIndex: number;
  binIndex: number;
}

export interface ConstellationPair {
  anchorFrameIndex: number;
  anchorBinIndex: number;
  targetFrameIndex: number;
  targetBinIndex: number;
}

// Everything the live spectrogram/constellation/histogram visuals need for
// the frames analysed since the previous message. `spectrumDb` is frame-major
// flattened (frame 0's DISPLAY_BIN_COUNT bins, then frame 1's, ...) so it can
// cross postMessage as a single typed array instead of an array of arrays.
// `binIndex` on peaks/pairs is in the *original* (undownsampled) spectrogram
// bin space, so the renderer can compute exact frequencies for them.
export interface VisualBatch {
  firstFrameIndex: number;
  frameCount: number;
  displayBinCount: number;
  originalBinCount: number;
  spectrumDb: Float32Array;
  peaks: VisualPeak[];
  constellationPairs: ConstellationPair[];
}

export interface WorkletHashesMessage {
  type: "hashes";
  capturedSeconds: number;
  hashes: HashEntry[];
  visual: VisualBatch;
}

// Averages contiguous runs of the original magnitude bins into
// DISPLAY_BIN_COUNT buckets and converts to dB. Plain linear grouping in bin
// space — the renderer is responsible for placing each bucket on a log
// frequency axis, not this downsampling step.
function downsampleFrameToDb(magnitudes: Float32Array, out: Float32Array): void {
  const binCount = magnitudes.length;
  for (let i = 0; i < DISPLAY_BIN_COUNT; i += 1) {
    const lo = Math.floor((i * binCount) / DISPLAY_BIN_COUNT);
    const hi = Math.max(lo + 1, Math.floor(((i + 1) * binCount) / DISPLAY_BIN_COUNT));
    let sum = 0;
    let n = 0;
    for (let b = lo; b < hi && b < binCount; b += 1) {
      sum += magnitudes[b] as number;
      n += 1;
    }
    const avg = n > 0 ? sum / n : 0;
    // +1e-6 keeps log10 finite for a silent bin; floors out around -120dB.
    out[i] = 20 * Math.log10(avg + 1e-6);
  }
}

// Runs on the audio rendering thread with a hard 128-sample deadline per
// process() call. The two allocating steps below are deliberately kept out of
// the per-callback path:
//
// 1. The ring buffer is preallocated once, here, at construction time. Every
//    process() call after that only copies into it (TypedArray#set / #subarray
//    are view/copy operations, not allocations) and does index bookkeeping.
//
// 2. The resample -> spectrogram -> peaks -> hashes pipeline is NOT
//    allocation-free — each stage allocates its own typed arrays. That cost is
//    paid at most once per ANALYSIS_INTERVAL_SECONDS (i.e. on roughly 1
//    callback out of every ~344 at 44100Hz/128 samples), not on every
//    callback. A single callback that also happens to run this pass can still,
//    in principle, miss the 128-sample deadline — that tension is inherent to
//    reusing the unchanged DSP core on the audio thread and is called out in
//    tracking/known_issues.md rather than papered over with an invented
//    guarantee.
//
// The pipeline stages are called directly (not through fingerprint()) so the
// spectrogram and peaks computed for hashing can also be reused for the
// visuals, instead of computing the spectrogram twice per tick. This is the
// same exported functions fingerprint() itself calls, in the same order, with
// the same params — not a reimplementation.
class FingerprintProcessor extends AudioWorkletProcessor {
  private readonly ringBuffer: Float32Array;
  private readonly maxSamples: number;
  private readonly analysisIntervalSamples: number;
  private writeIndex = 0;
  private lastAnalysisSampleCount = 0;
  private lastPostedFrameCount = 0;
  private stopped = false;

  constructor() {
    super();
    this.maxSamples = Math.ceil(MAX_CAPTURE_SECONDS * sampleRate);
    this.ringBuffer = new Float32Array(this.maxSamples);
    this.analysisIntervalSamples = Math.round(ANALYSIS_INTERVAL_SECONDS * sampleRate);
    this.port.onmessage = (event: MessageEvent<{ type: string }>): void => {
      if (event.data.type === "stop") {
        this.stopped = true;
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) {
      return false;
    }
    const channel = inputs[0]?.[0];
    if (channel === undefined || channel.length === 0) {
      return true;
    }

    if (this.writeIndex < this.maxSamples) {
      const spaceLeft = this.maxSamples - this.writeIndex;
      const toCopy = Math.min(spaceLeft, channel.length);
      this.ringBuffer.set(toCopy === channel.length ? channel : channel.subarray(0, toCopy), this.writeIndex);
      this.writeIndex += toCopy;
    }

    const reachedCap = this.writeIndex >= this.maxSamples;
    if (this.writeIndex - this.lastAnalysisSampleCount >= this.analysisIntervalSamples || reachedCap) {
      this.lastAnalysisSampleCount = this.writeIndex;
      const captured = this.ringBuffer.subarray(0, this.writeIndex);

      const resampled = resample(captured, sampleRate, fpParams.targetSampleRateHz);
      const spectrogram = computeSpectrogram(resampled, {
        fftSize: fpParams.fftSize,
        hopSize: fpParams.hopSize,
      });
      const peaks = findPeaks(spectrogram, {
        sampleRateHz: fpParams.targetSampleRateHz,
        fftSize: fpParams.fftSize,
        hopSize: fpParams.hopSize,
        peakNeighbourhoodBins: fpParams.peakNeighbourhoodBins,
        peakNeighbourhoodFrames: fpParams.peakNeighbourhoodFrames,
        targetPeaksPerSecond: fpParams.targetPeaksPerSecond,
        bandEdgesHz: fpParams.bandEdgesHz,
      });
      const hashes = generateHashes(peaks, {
        targetZoneMinFrames: fpParams.targetZoneMinFrames,
        targetZoneMaxFrames: fpParams.targetZoneMaxFrames,
        fanout: fpParams.fanout,
      });

      const firstFrameIndex = this.lastPostedFrameCount;
      const newFrameCount = spectrogram.frameCount - firstFrameIndex;
      const spectrumDb = new Float32Array(Math.max(0, newFrameCount) * DISPLAY_BIN_COUNT);
      for (let f = 0; f < newFrameCount; f += 1) {
        downsampleFrameToDb(
          spectrogram.frames[firstFrameIndex + f] as Float32Array,
          spectrumDb.subarray(f * DISPLAY_BIN_COUNT, (f + 1) * DISPLAY_BIN_COUNT),
        );
      }

      const newPeaks: VisualPeak[] = [];
      for (const peak of peaks) {
        if (peak.frameIndex >= firstFrameIndex) {
          newPeaks.push({ frameIndex: peak.frameIndex, binIndex: peak.binIndex });
        }
      }

      const constellationPairs: ConstellationPair[] = [];
      for (const h of hashes) {
        if (h.frameIndex >= firstFrameIndex) {
          const { anchorBin, targetBin, frameDelta } = unpackHash(h.hash);
          constellationPairs.push({
            anchorFrameIndex: h.frameIndex,
            anchorBinIndex: anchorBin,
            targetFrameIndex: h.frameIndex + frameDelta,
            targetBinIndex: targetBin,
          });
        }
      }

      this.lastPostedFrameCount = spectrogram.frameCount;

      const message: WorkletHashesMessage = {
        type: "hashes",
        capturedSeconds: this.writeIndex / sampleRate,
        hashes,
        visual: {
          firstFrameIndex,
          frameCount: Math.max(0, newFrameCount),
          displayBinCount: DISPLAY_BIN_COUNT,
          originalBinCount: spectrogram.binCount,
          spectrumDb,
          peaks: newPeaks,
          constellationPairs,
        },
      };
      this.port.postMessage(message);
    }

    return !reachedCap;
  }
}

registerProcessor("fingerprint-processor", FingerprintProcessor);
