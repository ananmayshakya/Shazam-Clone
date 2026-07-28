// Cache keyed by length: every frame in a spectrogram reuses the same window,
// and callers should not pay the cosine cost per frame.
const cache = new Map<number, Float32Array>();

// Hann window of `length` samples. Tapering frame edges to zero prevents the
// discontinuity at frame boundaries from leaking energy across all frequency
// bins, which would smear the peaks the fingerprint depends on.
export function hannWindow(length: number): Float32Array {
  const cached = cache.get(length);
  if (cached !== undefined) {
    return cached;
  }
  const window = new Float32Array(length);
  const denom = length - 1;
  for (let n = 0; n < length; n += 1) {
    window[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / denom));
  }
  cache.set(length, window);
  return window;
}
