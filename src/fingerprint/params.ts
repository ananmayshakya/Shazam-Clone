// Single home for every tunable DSP constant. Nothing outside this file may
// hardcode them.

// Hz. All audio is resampled to this rate before analysis. 4x decimation from a
// typical 44.1 kHz source, keeping 0-5512 Hz (Nyquist), which covers where most
// musically-identifying energy lives while quartering the FFT/hash workload.
export const targetSampleRateHz = 11025;

// Samples. STFT window length: 92.9 ms at 11025 Hz, giving 10.77 Hz per bin —
// fine enough to separate constellation peaks without an excessive frame count.
export const fftSize = 1024;

// Samples. Distance between successive STFT frames: 23.2 ms at 11025 Hz, a 75%
// overlap with fftSize that keeps peak timing localized despite the Hann taper.
export const hopSize = 256;

// Bins. +/-4 bins either side of a candidate; a peak must dominate roughly
// 97 Hz of spectrum around it (10.77 Hz per bin at fftSize=1024).
export const peakNeighbourhoodBins = 9;

// Frames. +/-4 frames either side of a candidate, about 93 ms at hopSize=256 —
// wide enough that the same transient doesn't register as two peaks.
export const peakNeighbourhoodFrames = 9;

// Peaks per second, summed across all bands. THE tuning knob: too low starves
// the matcher of votes, too high drowns the index in noise-sensitive hashes.
// Measured by sweeping 15/20/25/30/40/50 on a representative track subset:
// accuracy stayed 98-100% throughout, but false-positive rate rose steeply
// with density (roughly 10% at 15 up to 82% at 50) — denser hashing means
// more coincidental cross-track hash collisions. 20 gives the best accuracy
// among the lower-false-positive end of that curve.
export const targetPeaksPerSecond = 20;

// Hz. Band boundaries used to spread peak selection across the spectrum so
// bass energy doesn't crowd out the higher frequencies that carry most of the
// discriminative information. Five bands, roughly logarithmic spacing.
export const bandEdgesHz = [0, 250, 520, 1450, 3500, 5512];

// Frames. Minimum anchor-to-target gap for a hash pair, about 46 ms — keeps a
// peak from pairing with its own spectral smear.
export const targetZoneMinFrames = 2;

// Frames. Maximum anchor-to-target gap for a hash pair, about 1.5 s.
export const targetZoneMaxFrames = 64;

// Hash pairs generated per anchor peak. Measured by sweeping 3/5/8 at the
// chosen peak density: false-positive rate rose sharply with fanout (6% at 3
// up to 56% at 8) for a 1-point accuracy gain, so the lowest value tested is
// the better tradeoff.
export const fanout = 3;

// Minimum vote count in a track's winning (trackId, offsetDelta) bucket for
// the match to be reported at all. Measured to be too permissive at this
// value: a benchmark against queries excluded from the index found the
// majority still produced a confident "match" by chance. Not yet retuned;
// raising this (and/or matchMinConfidence below) is the next lever to pull.
export const matchMinScore = 5;

// Minimum ratio of the winning bucket's count to the noise floor of that
// track's other buckets (mean + 2 stdDev) — see match.ts. Same caveat as
// matchMinScore above: measured too permissive, not yet retuned.
export const matchMinConfidence = 2;
