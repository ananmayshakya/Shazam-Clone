import { describe, expect, it } from "vitest";
import { FFT, magnitudeSpectrum } from "../src/fingerprint/fft.js";

// Reference implementation used only to check the hand-written FFT. O(n^2) is
// fine here — it never runs outside this test file.
function naiveDft(
  re: Float32Array,
  im: Float32Array,
): { re: Float32Array; im: Float32Array } {
  const n = re.length;
  const outRe = new Float32Array(n);
  const outIm = new Float32Array(n);
  for (let k = 0; k < n; k += 1) {
    let sumRe = 0;
    let sumIm = 0;
    for (let t = 0; t < n; t += 1) {
      const angle = (-2 * Math.PI * k * t) / n;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const xr = re[t] as number;
      const xi = im[t] as number;
      sumRe += xr * cos - xi * sin;
      sumIm += xr * sin + xi * cos;
    }
    outRe[k] = sumRe;
    outIm[k] = sumIm;
  }
  return { re: outRe, im: outIm };
}

function relativeError(
  aRe: Float32Array,
  aIm: Float32Array,
  bRe: Float32Array,
  bIm: Float32Array,
): number {
  let diffNormSq = 0;
  let refNormSq = 0;
  for (let i = 0; i < aRe.length; i += 1) {
    const dr = (aRe[i] as number) - (bRe[i] as number);
    const di = (aIm[i] as number) - (bIm[i] as number);
    diffNormSq += dr * dr + di * di;
    const br = bRe[i] as number;
    const bi = bIm[i] as number;
    refNormSq += br * br + bi * bi;
  }
  return Math.sqrt(diffNormSq) / Math.sqrt(refNormSq);
}

function randomSignal(size: number): { re: Float32Array; im: Float32Array } {
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  for (let i = 0; i < size; i += 1) {
    re[i] = Math.random() * 2 - 1;
    im[i] = Math.random() * 2 - 1;
  }
  return { re, im };
}

describe("FFT vs naive DFT", () => {
  for (const size of [8, 64, 1024]) {
    it(`agrees with the DFT on random input, size ${size}`, () => {
      const fft = new FFT(size);
      for (let run = 0; run < 20; run += 1) {
        const { re, im } = randomSignal(size);
        const expected = naiveDft(re, im);
        fft.forward(re, im);
        const error = relativeError(re, im, expected.re, expected.im);
        expect(error).toBeLessThan(1e-4);
      }
    });
  }
});

describe("FFT known signals", () => {
  it("puts a pure sine at bin k at its maximum", () => {
    const size = 64;
    const k = 5;
    const re = new Float32Array(size);
    const im = new Float32Array(size);
    for (let n = 0; n < size; n += 1) {
      re[n] = Math.sin((2 * Math.PI * k * n) / size);
    }
    const fft = new FFT(size);
    fft.forward(re, im);

    const magnitudes = new Float32Array(size);
    for (let i = 0; i < size; i += 1) {
      const r = re[i] as number;
      const im2 = im[i] as number;
      magnitudes[i] = Math.sqrt(r * r + im2 * im2);
    }
    let maxBin = 0;
    for (let i = 1; i < size / 2; i += 1) {
      if ((magnitudes[i] as number) > (magnitudes[maxBin] as number)) {
        maxBin = i;
      }
    }
    expect(maxBin).toBe(k);
  });

  it("puts all energy in bin 0 for DC input", () => {
    const size = 32;
    const re = new Float32Array(size).fill(1);
    const im = new Float32Array(size);
    const fft = new FFT(size);
    fft.forward(re, im);

    expect(Math.abs(re[0] as number)).toBeCloseTo(size, 4);
    for (let i = 1; i < size; i += 1) {
      expect(Math.abs(re[i] as number)).toBeLessThan(1e-3);
      expect(Math.abs(im[i] as number)).toBeLessThan(1e-3);
    }
  });

  it("produces a flat magnitude spectrum for an impulse", () => {
    const size = 32;
    const re = new Float32Array(size);
    const im = new Float32Array(size);
    re[0] = 1;
    const fft = new FFT(size);
    fft.forward(re, im);

    for (let i = 0; i < size; i += 1) {
      const r = re[i] as number;
      const im2 = im[i] as number;
      const magnitude = Math.sqrt(r * r + im2 * im2);
      expect(magnitude).toBeCloseTo(1, 4);
    }
  });
});

describe("FFT construction", () => {
  it("throws on a non-power-of-two size", () => {
    expect(() => new FFT(100)).toThrow();
  });
});

describe("magnitudeSpectrum", () => {
  it("writes sqrt(re^2 + im^2) for bins 0..size/2", () => {
    const re = new Float32Array([3, 0, 0, 0]);
    const im = new Float32Array([4, 0, 0, 0]);
    const out = new Float32Array(3);
    magnitudeSpectrum(re, im, out);
    expect(out[0]).toBeCloseTo(5, 6);
  });
});

describe("FFT zero allocation", () => {
  it("does not grow the heap across repeated forward() calls", () => {
    const size = 1024;
    const fft = new FFT(size);
    const re = new Float32Array(size);
    const im = new Float32Array(size);
    for (let i = 0; i < size; i += 1) {
      re[i] = Math.random();
    }

    // Warm up the JIT before measuring.
    for (let i = 0; i < 1000; i += 1) {
      fft.forward(re, im);
    }

    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 1000; i += 1) {
      fft.forward(re, im);
    }
    const after = process.memoryUsage().heapUsed;

    // Generous threshold: this test only needs to catch forward() allocating
    // per-call buffers, not micro-manage GC noise.
    expect(after - before).toBeLessThan(5_000_000);
  });
});
