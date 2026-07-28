import { describe, expect, it } from "vitest";
import { computeSpectrogram } from "../src/fingerprint/spectrogram.js";

describe("computeSpectrogram", () => {
  it("matches the expected frame count formula", () => {
    const fftSize = 1024;
    const hopSize = 256;
    const sampleCount = 44100;
    const samples = new Float32Array(sampleCount);

    const { frameCount } = computeSpectrogram(samples, { fftSize, hopSize });
    const expected = Math.floor((sampleCount - fftSize) / hopSize) + 1;
    expect(frameCount).toBe(expected);
  });

  it("drops the final partial frame instead of zero-padding it", () => {
    const fftSize = 8;
    const hopSize = 4;
    // 13 samples: full frames at 0 and 4 (covering [0,8) and [4,12)); a frame
    // at 8 would need samples [8,16), which does not exist.
    const samples = new Float32Array(13).fill(1);

    const { frameCount } = computeSpectrogram(samples, { fftSize, hopSize });
    expect(frameCount).toBe(2);
  });

  it("returns one magnitude bin per frequency 0..fftSize/2", () => {
    const fftSize = 64;
    const hopSize = 16;
    const samples = new Float32Array(256);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = Math.sin((2 * Math.PI * 5 * i) / fftSize);
    }

    const { frames, binCount } = computeSpectrogram(samples, { fftSize, hopSize });
    expect(binCount).toBe(fftSize / 2 + 1);
    for (const frame of frames) {
      expect(frame.length).toBe(binCount);
    }
  });

  it("returns zero frames when the input is shorter than fftSize", () => {
    const { frameCount, frames } = computeSpectrogram(new Float32Array(10), {
      fftSize: 1024,
      hopSize: 256,
    });
    expect(frameCount).toBe(0);
    expect(frames).toHaveLength(0);
  });
});
