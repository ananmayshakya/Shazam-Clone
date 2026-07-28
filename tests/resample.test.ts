import { describe, expect, it } from "vitest";
import { resample } from "../src/fingerprint/resample.js";
import { FFT, magnitudeSpectrum } from "../src/fingerprint/fft.js";
import { hannWindow } from "../src/fingerprint/window.js";

function sineWave(freqHz: number, sampleRateHz: number, durationSeconds: number): Float32Array {
  const length = Math.floor(sampleRateHz * durationSeconds);
  const signal = new Float32Array(length);
  for (let n = 0; n < length; n += 1) {
    signal[n] = Math.sin((2 * Math.PI * freqHz * n) / sampleRateHz);
  }
  return signal;
}

// Runs a Hann-windowed FFT on the first `fftSize` samples and returns the
// magnitude spectrum for bins 0..fftSize/2.
function spectrumOf(signal: Float32Array, fftSize: number): Float32Array {
  const window = hannWindow(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  for (let n = 0; n < fftSize; n += 1) {
    re[n] = (signal[n] as number) * (window[n] as number);
  }
  const fft = new FFT(fftSize);
  fft.forward(re, im);
  const out = new Float32Array(fftSize / 2 + 1);
  magnitudeSpectrum(re, im, out);
  return out;
}

function peakBin(spectrum: Float32Array): number {
  let peak = 0;
  for (let i = 1; i < spectrum.length; i += 1) {
    if ((spectrum[i] as number) > (spectrum[peak] as number)) {
      peak = i;
    }
  }
  return peak;
}

describe("resample", () => {
  it("keeps a 1 kHz sine peaking at 1 kHz after 48000 -> 11025", () => {
    const fromRate = 48000;
    const toRate = 11025;
    const fftSize = 2048;
    const input = sineWave(1000, fromRate, 1);
    const output = resample(input, fromRate, toRate);

    const spectrum = spectrumOf(output, fftSize);
    const bin = peakBin(spectrum);
    const freqHz = (bin * toRate) / fftSize;
    expect(freqHz).toBeGreaterThan(950);
    expect(freqHz).toBeLessThan(1050);
  });

  it("attenuates a 7 kHz sine instead of aliasing it to 4025 Hz", () => {
    const fromRate = 48000;
    const toRate = 11025;
    const fftSize = 2048;

    const input = sineWave(7000, fromRate, 1);
    const output = resample(input, fromRate, toRate);
    const spectrum = spectrumOf(output, fftSize);

    const aliasFreqHz = 4025;
    const aliasBin = Math.round((aliasFreqHz * fftSize) / toRate);
    const aliasMagnitude = spectrum[aliasBin] as number;

    // Calibrate against a same-amplitude sine that legitimately survives the
    // resample (see the 1 kHz test above): if the low-pass had failed and the
    // 7 kHz energy aliased straight down to 4025 Hz undamped, it would produce
    // a peak of comparable size to this one.
    const referenceOutput = resample(sineWave(1000, fromRate, 1), fromRate, toRate);
    const referenceSpectrum = spectrumOf(referenceOutput, fftSize);
    const referencePeak = Math.max(...referenceSpectrum);

    expect(aliasMagnitude).toBeLessThan(referencePeak * 0.01);
  });

  it("resamples an arbitrary source rate, not just 44100", () => {
    const output = resample(sineWave(500, 32000, 0.1), 32000, 11025);
    expect(output.length).toBeGreaterThan(0);
  });
});
