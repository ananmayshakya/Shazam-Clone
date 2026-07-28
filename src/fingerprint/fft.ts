// Iterative in-place radix-2 Cooley-Tukey FFT. No normalisation by 1/N is
// applied on the forward transform — peak picking only ever compares magnitudes
// against each other, so the scale factor is irrelevant, but callers must not
// mix this convention with a normalised one.
export class FFT {
  private readonly size: number;
  private readonly bitReversal: Uint32Array;
  // Twiddle factors for every stage, indexed the same way the butterfly loop
  // walks them, so `forward()` never computes a trig function at runtime.
  private readonly twiddleRe: Float32Array;
  private readonly twiddleIm: Float32Array;

  constructor(size: number) {
    if (size < 1 || (size & (size - 1)) !== 0) {
      throw new Error(`FFT size must be a power of two, got ${size}`);
    }
    this.size = size;
    this.bitReversal = computeBitReversal(size);

    // Half-length twiddle table shared by every stage; stage `s` (butterfly
    // span `half = 2^s`) reads it with a stride of `size / (2 * half)`.
    const half = size / 2;
    this.twiddleRe = new Float32Array(half);
    this.twiddleIm = new Float32Array(half);
    for (let k = 0; k < half; k += 1) {
      const angle = (-2 * Math.PI * k) / size;
      this.twiddleRe[k] = Math.cos(angle);
      this.twiddleIm[k] = Math.sin(angle);
    }
  }

  // In-place forward transform. Allocates nothing so it can run on the audio
  // worklet thread, where allocation causes dropouts.
  forward(re: Float32Array, im: Float32Array): void {
    const n = this.size;
    if (re.length !== n || im.length !== n) {
      throw new Error(`FFT expected arrays of length ${n}`);
    }

    const bitReversal = this.bitReversal;
    for (let i = 0; i < n; i += 1) {
      const j = bitReversal[i] as number;
      if (j > i) {
        const tempRe = re[i] as number;
        re[i] = re[j] as number;
        re[j] = tempRe;
        const tempIm = im[i] as number;
        im[i] = im[j] as number;
        im[j] = tempIm;
      }
    }

    const twiddleRe = this.twiddleRe;
    const twiddleIm = this.twiddleIm;
    for (let span = 1; span < n; span *= 2) {
      const stride = n / (2 * span);
      for (let start = 0; start < n; start += span * 2) {
        for (let k = 0; k < span; k += 1) {
          const twIndex = k * stride;
          const tRe = twiddleRe[twIndex] as number;
          const tIm = twiddleIm[twIndex] as number;
          const evenIndex = start + k;
          const oddIndex = evenIndex + span;

          const oddRe = re[oddIndex] as number;
          const oddIm = im[oddIndex] as number;
          const productRe = oddRe * tRe - oddIm * tIm;
          const productIm = oddRe * tIm + oddIm * tRe;

          const evenRe = re[evenIndex] as number;
          const evenIm = im[evenIndex] as number;
          re[evenIndex] = evenRe + productRe;
          im[evenIndex] = evenIm + productIm;
          re[oddIndex] = evenRe - productRe;
          im[oddIndex] = evenIm - productIm;
        }
      }
    }
  }
}

function computeBitReversal(size: number): Uint32Array {
  const bits = Math.log2(size);
  const table = new Uint32Array(size);
  for (let i = 0; i < size; i += 1) {
    let reversed = 0;
    let value = i;
    for (let b = 0; b < bits; b += 1) {
      reversed = (reversed << 1) | (value & 1);
      value >>= 1;
    }
    table[i] = reversed;
  }
  return table;
}

// Writes sqrt(re^2 + im^2) for bins 0..size/2 into `out`. Phase is discarded —
// only magnitude drives peak picking. `out` must have length size/2 + 1.
export function magnitudeSpectrum(
  re: Float32Array,
  im: Float32Array,
  out: Float32Array,
): void {
  const binCount = re.length / 2 + 1;
  for (let k = 0; k < binCount; k += 1) {
    const r = re[k] as number;
    const i = im[k] as number;
    out[k] = Math.sqrt(r * r + i * i);
  }
}
