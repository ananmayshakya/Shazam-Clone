import { describe, expect, it } from "vitest";
import { addNoiseAtSnr, attenuateVolume, degradeCodecMp3, degradeTimeStretch } from "../src/node/degrade.js";
import { readWavFixture } from "./wavFixture.js";

function rms(samples: Float32Array): number {
  let sumSquares = 0;
  for (const s of samples) sumSquares += s ** 2;
  return Math.sqrt(sumSquares / samples.length);
}

function makeTone(length: number): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 440 * i) / 11025) * 0.5;
  }
  return out;
}

describe("addNoiseAtSnr", () => {
  it("hits the requested SNR within tolerance, measured from actual RMS", () => {
    const signal = makeTone(11025);
    const signalRms = rms(signal);
    for (const snrDb of [20, 10, 5, 0]) {
      const noisy = addNoiseAtSnr(signal, snrDb, "white", 1);
      const noiseOnly = new Float32Array(signal.length);
      for (let i = 0; i < signal.length; i += 1) {
        noiseOnly[i] = (noisy[i] as number) - (signal[i] as number);
      }
      const measuredSnr = 20 * Math.log10(signalRms / rms(noiseOnly));
      expect(measuredSnr).toBeCloseTo(snrDb, 0);
    }
  });

  it("is deterministic for a fixed seed", () => {
    const signal = makeTone(4096);
    const a = addNoiseAtSnr(signal, 10, "pink", 42);
    const b = addNoiseAtSnr(signal, 10, "pink", 42);
    expect(a).toEqual(b);
  });

  it("differs across seeds", () => {
    const signal = makeTone(4096);
    const a = addNoiseAtSnr(signal, 10, "white", 1);
    const b = addNoiseAtSnr(signal, 10, "white", 2);
    expect(a).not.toEqual(b);
  });
});

describe("attenuateVolume", () => {
  it("scales RMS by the given factor", () => {
    const signal = makeTone(4096);
    const attenuated = attenuateVolume(signal, 0.1);
    expect(rms(attenuated)).toBeCloseTo(rms(signal) * 0.1, 4);
  });
});

describe("ffmpeg-backed degradations", () => {
  it("mp3 round-trip returns decodable audio of comparable length", async () => {
    const { samples, sampleRateHz } = readWavFixture("tests/fixtures/golden.wav");
    const degraded = await degradeCodecMp3(samples, sampleRateHz, 64);
    expect(degraded.length).toBeGreaterThan(0);
    expect(Math.abs(degraded.length - samples.length)).toBeLessThan(sampleRateHz * 0.5);
  });

  it("time stretch changes length in the expected direction", async () => {
    const { samples, sampleRateHz } = readWavFixture("tests/fixtures/golden.wav");
    const faster = await degradeTimeStretch(samples, sampleRateHz, 1.02);
    expect(faster.length).toBeLessThan(samples.length);
  });
});
