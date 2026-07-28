// Taps on each side of the sinc kernel's centre; 129 taps total. Ample
// stopband attenuation for this use without an unreasonable convolution cost.
const halfTapCount = 64;

// Resamples `input` from `fromRateHz` to `toRateHz`. Must accept an arbitrary
// input rate — browser AudioContext commonly runs at 48000, and some devices
// use 32000 or 16000, so a hardcoded 4:1 decimation would silently produce a
// pitch-shifted spectrogram that matches nothing.
//
// The low-pass filter runs before the rate change. Skipping it folds energy
// above the new Nyquist back down as aliasing, scattering false peaks through
// the spectrogram — the system still half-works, so this bug hides and just
// makes accuracy quietly bad.
export function resample(
  input: Float32Array,
  fromRateHz: number,
  toRateHz: number,
): Float32Array {
  if (input.length === 0) {
    return new Float32Array(0);
  }

  const cutoffHz = 0.45 * toRateHz;
  const kernel = buildLowPassKernel(cutoffHz, fromRateHz);
  const filtered = convolveSame(input, kernel);

  const ratio = toRateHz / fromRateHz;
  const outputLength = Math.floor((input.length - 1) * ratio) + 1;
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i / ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, filtered.length - 1);
    const frac = pos - left;
    const leftSample = filtered[left] as number;
    const rightSample = filtered[right] as number;
    output[i] = leftSample + (rightSample - leftSample) * frac;
  }
  return output;
}

// Windowed-sinc low-pass FIR, normalised to unity DC gain. Blackman window
// keeps sidelobes well down without needing a longer kernel.
function buildLowPassKernel(cutoffHz: number, sampleRateHz: number): Float32Array {
  const tapCount = halfTapCount * 2 + 1;
  const kernel = new Float32Array(tapCount);
  const fc = cutoffHz / sampleRateHz;
  const m = halfTapCount * 2;

  let sum = 0;
  for (let i = 0; i < tapCount; i += 1) {
    const n = i - halfTapCount;
    const sincValue = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const blackman =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * i) / m) +
      0.08 * Math.cos((4 * Math.PI * i) / m);
    const value = sincValue * blackman;
    kernel[i] = value;
    sum += value;
  }

  for (let i = 0; i < tapCount; i += 1) {
    kernel[i] = (kernel[i] as number) / sum;
  }
  return kernel;
}

// "Same"-length convolution: output has the same length as `signal`, with the
// kernel's centre tap aligned to each output sample. Out-of-range taps read as
// zero (implicit zero-padding at the edges).
function convolveSame(signal: Float32Array, kernel: Float32Array): Float32Array {
  const half = (kernel.length - 1) / 2;
  const output = new Float32Array(signal.length);
  for (let i = 0; i < signal.length; i += 1) {
    let acc = 0;
    for (let k = 0; k < kernel.length; k += 1) {
      const signalIndex = i + k - half;
      if (signalIndex >= 0 && signalIndex < signal.length) {
        acc += (signal[signalIndex] as number) * (kernel[k] as number);
      }
    }
    output[i] = acc;
  }
  return output;
}
