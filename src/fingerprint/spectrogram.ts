import { FFT, magnitudeSpectrum } from "./fft.js";
import { hannWindow } from "./window.js";

export interface SpectrogramParams {
  fftSize: number;
  hopSize: number;
}

export interface Spectrogram {
  frames: Float32Array[];
  frameCount: number;
  binCount: number;
}

// Slides a Hann-windowed frame of `fftSize` samples across `samples` in steps
// of `hopSize`, producing a magnitude spectrum per frame.
//
// Frame i covers time `i * hopSize / sampleRateHz` seconds, measured from the
// start of `samples` to the start of the frame. Every later phase (peak
// picking, hashing, matching) depends on this mapping — getting it wrong
// shifts every offset.
//
// The final partial frame is dropped rather than zero-padded: a padded frame
// would produce artificial peaks at the boundary.
export function computeSpectrogram(
  samples: Float32Array,
  params: SpectrogramParams,
): Spectrogram {
  const { fftSize, hopSize } = params;
  const binCount = fftSize / 2 + 1;
  const frameCount =
    samples.length < fftSize ? 0 : Math.floor((samples.length - fftSize) / hopSize) + 1;

  const window = hannWindow(fftSize);
  const fft = new FFT(fftSize);

  // Reused across frames; the FFT is destructive so each frame is copied in.
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);

  const frames: Float32Array[] = new Array(frameCount);
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    const start = frameIndex * hopSize;
    for (let n = 0; n < fftSize; n += 1) {
      re[n] = (samples[start + n] as number) * (window[n] as number);
      im[n] = 0;
    }
    fft.forward(re, im);

    const magnitudes = new Float32Array(binCount);
    magnitudeSpectrum(re, im, magnitudes);
    frames[frameIndex] = magnitudes;
  }

  return { frames, frameCount, binCount };
}
