# Shazam clone

A browser-based audio fingerprinting demo — hold a phone or laptop mic near a speaker and it
identifies which of 8,474 tracks is playing, from about five seconds of noisy audio. **[Live
demo →](https://ananmayshakya.github.io/Shazam-Clone/)**

## How it works

The recognizer implements the classic Shazam algorithm (Wang, 2003) end to end, with no
third-party recognition API and no backend: everything from spectrogram to final match happens
in the browser, against a static index file fetched over HTTP.

Incoming audio is resampled to 11025 Hz and run through a hand-written radix-2 FFT to build a
spectrogram — 1024-sample windows, 256-sample hop, 75% overlap. From that spectrogram the pipeline
picks local-maxima "peaks": time/frequency points that dominate a small neighbourhood around them,
capped per second and spread across five frequency bands so bass content doesn't crowd out everything
else. These peaks form a constellation map, and they're the only part of the signal that survives —
loud enough to punch through noise, and (mostly) stable under compression and mild pitch/time
drift.

Each peak is then paired with a handful of nearby peaks ahead of it in time, and every pair is
packed into a single 28-bit hash: the anchor's frequency bin, the target's frequency bin, and the
time delta between them. A hash collision between a live recording and a catalog track is strong
evidence they're the same audio, because the (frequency, frequency, delta) triple is unlikely to
recur by chance but highly likely to survive time-shifting and noise, since it only depends on the
*relative* position of two loud points.

Matching is a voting scheme: every hash in the query looks up the catalog tracks that share it, and
each hit casts a vote for `(candidateTrack, timeOffset)`. A real match produces one dominant time
offset — because a fixed portion of the same recording shares one consistent shift — while random
hash collisions scatter across every offset. The track with the largest vote spike, at high enough
confidence relative to its own noise floor, wins.

## Results

Measured on 300 sampled FMA tracks (accuracy) and 100 held-out FMA tracks never present in the
index (false-positive rate), across four query lengths and sixteen degradations — clean audio,
white and pink noise at four SNR levels, three MP3 bitrates, ±2% time-stretch, a volume cut, and
one combined codec+noise case. 25,600 trials total.

| Degradation | 2s | 3s | 5s | 10s |
| --- | --- | --- | --- | --- |
| clean | 96.3% | 97.7% | 98.7% | 99.3% |
| white noise, 20dB SNR | 96.7% | 98.0% | 99.0% | 99.3% |
| white noise, 10dB SNR | 94.7% | 98.3% | 99.0% | 99.7% |
| white noise, 5dB SNR | 93.3% | 96.7% | 98.3% | 99.3% |
| white noise, 0dB SNR | 89.3% | 96.0% | 98.7% | 99.3% |
| pink noise, 20dB SNR | 96.3% | 97.0% | 98.7% | 99.3% |
| pink noise, 10dB SNR | 93.0% | 96.7% | 98.0% | 99.0% |
| pink noise, 5dB SNR | 89.7% | 94.7% | 97.0% | 98.7% |
| pink noise, 0dB SNR | 75.7% | 81.7% | 94.3% | 96.7% |
| MP3 128kbps | 96.0% | 98.3% | 98.7% | 99.0% |
| MP3 64kbps | 95.0% | 98.0% | 98.7% | 99.7% |
| MP3 32kbps | 94.3% | 98.7% | 99.3% | 99.3% |
| time-stretch +2% | 94.7% | 94.0% | 95.7% | 97.0% |
| time-stretch -2% | 95.7% | 94.7% | 92.0% | 93.0% |
| volume -10% | 96.3% | 97.7% | 98.7% | 99.3% |
| MP3 64kbps + pink noise 10dB | 93.0% | 95.7% | 98.0% | 99.0% |

Median match latency: 18.2ms. Time-stretch is consistently the weakest case, which matches how
this class of algorithm is expected to behave — the hash space assumes a fixed playback rate.

**False-positive rate: 90.2%** (5,773 of 6,400 holdout trials against tracks genuinely absent from
the index returned a confident match). This is a real, measured weakness, not glossed over: the
matcher's confidence threshold was left at its untuned placeholder value while the peak-density and
fanout parameters that *do* have a tuned, measured tradeoff (below) were the ones this project's
benchmark sweep covered. Tightening `matchMinScore`/`matchMinConfidence` in
[`src/fingerprint/params.ts`](src/fingerprint/params.ts) is the direct next step and is the known,
open gap in this project rather than a hidden one.

The two hashing parameters that *were* swept (peak density and fanout, on a 900-track subset)
traded accuracy against false-positive rate directly — denser hashing produces more coincidental
cross-track collisions:

| targetPeaksPerSecond | accuracy | false-positive rate |
| --- | --- | --- |
| 15 | 98% | 10% |
| 20 | 100% | 28% |
| 25 | 100% | 37% |
| 30 | 100% | 54% |
| 40 | 100% | 76% |
| 50 | 99% | 82% |

| fanout | accuracy | false-positive rate |
| --- | --- | --- |
| 3 | 99% | 6% |
| 5 | 100% | 28% |
| 8 | 100% | 56% |

The shipped index uses `targetPeaksPerSecond=20, fanout=3` — the best accuracy/false-positive
tradeoff actually measured, not the single highest-accuracy point.

## Limitations

- **Commercial tracks only match their indexed ~30-second preview window.** The catalog's ~500
  commercial tracks are fingerprinted from Apple's public preview clips, not the full song — usually
  the chorus or hook. Playing a verse or bridge that falls outside that window will not match.
- **Time-stretched audio degrades badly**, as the results table above shows. This is a known
  limitation of classical hash-based fingerprinting, which assumes a fixed relationship between
  frequency bins and time deltas.
- **The false-positive rate is high** (see Results) — the matcher will confidently misidentify
  audio that isn't in the catalog at all more often than it should. This demo prioritizes showing
  the algorithm working end to end over a production-grade confidence threshold.
- **The catalog is fixed at build time.** Recognizing a new track means re-fingerprinting it into
  the index; there's no live ingestion path.

## Architecture

There is no backend. Fingerprinting and matching both run entirely client-side: the catalog is
pre-processed offline into a single sorted binary index (~121MB, ~15.1 million 8-byte hash
records), served as a static file, and the browser reads only the byte ranges it needs via HTTP
range requests rather than downloading the whole thing.

The most deliberate decision in the project is that **one TypeScript module does the fingerprinting
on both sides** — the same `fingerprint()` function runs under Node to build the index and inside
an AudioWorklet to process live microphone audio. Audio has to be fingerprinted twice: once
offline over the whole catalog, once live over a few seconds of mic input. If those two
implementations differ even slightly — a different window function, a rounding difference in
resampling, a frame-alignment off-by-one — the peaks land in different spectrogram bins, hash
overlap collapses to zero, and the demo just silently never matches anything, with no error to
point at. Sharing one module across both environments makes that class of bug structurally
impossible rather than something to test for.

The live-capture path runs on a dedicated `AudioWorklet` thread rather than the main thread, since
the main thread is also busy with rendering and would otherwise cause the DSP to drop audio frames
under load. The worklet's hot path never allocates — every buffer is preallocated up front — because
it has a hard 128-sample deadline per callback.

## Attribution

The 7,973 Creative Commons tracks in the catalog come from the [Free Music Archive](https://freemusicarchive.org)
`fma_small` dataset; each track's licence is shown alongside its result. The ~500 commercial tracks
stream their preview audio directly from Apple's CDN via the iTunes Search API, with a store link
shown for each — no commercial audio is stored or redistributed, only the fingerprint hashes
derived from it.

## Running it locally

```bash
npm install
npm test
npm run dev
```

`npm run build` produces a production build in `dist/`. The fingerprint index itself
(`dist/index.bin`, `dist/index.sharded.bin`) and the catalog metadata (`catalog/tracks.json`) are
built separately via `npm run build:index` and `npm run write:index` and are not part of the
repository — see the scripts in `package.json` for the full ingest → fingerprint → index pipeline.

## Deploying to GitHub Pages

`dist/index.sharded.bin` is ~115MB — over GitHub's 100MB hard per-file git push limit (a
server-side pre-receive hook, not a Pages-specific quirk; git LFS doesn't help either, since Pages
serves the raw LFS pointer file instead of resolving it). A GitHub Release asset was tried instead
and rejected: Release assets don't send `Access-Control-Allow-Origin`, so a cross-origin Range
fetch from the Pages origin fails CORS entirely (confirmed via `curl` — no ACAO header on the GET
or the Range GET, and an OPTIONS preflight against `github.com` 404s).

The fix that's actually in place: `npm run deploy:prepare` (`src/node/deploy.ts`) splits
`index.sharded.bin` into same-origin part files under 80MB each
(`index.sharded.part0.bin`, `index.sharded.part1.bin`, ...; currently 2 parts at ~57.7MB) and bakes
their filenames into the build via the `VITE_INDEX_FILENAMES` env var. In the browser,
`src/browser/range-lookup.ts`'s `RangeHashLookup` treats the index as one logical byte range spread
across however many part files there are — it `HEAD`s each part to learn its length, builds a
cumulative offset table, and for every logical `[start, end]` range request fans out to whichever
part file(s) it overlaps (almost always exactly one) and concatenates the results. Locally
(`npm run dev` / plain `npm run build`), `VITE_INDEX_FILENAMES` is unset and the app falls back to
a single `index.sharded.bin`, so this is invisible outside the Pages deploy path. Verified against
the real 116MB index in this repo: `npx tsc --noEmit`, `npx vitest run tests/range-lookup.test.ts`
(includes multi-part-aware cases), and `npm run verify:range` (single-part, against the real
index) all pass; the 2-part split was additionally checked byte-for-byte against the unsplit file
and against 8 real tracks' top-match results.

To publish:

```bash
npm run deploy:prepare   # rebuilds dist/, assembles site/ (git-ignored) with the split index
```

`site/` is a disposable, separate git repository (gitignored from this repo) — `deploy:prepare`
deletes and recreates the whole directory every run, including any `.git` inside it. If `site/`
isn't already a git repo (first time, or after a `deploy:prepare` wiped it), re-init it:

```bash
cd site
git init
git checkout -b gh-pages
git add -A
git commit -m "deploy site"
git remote add origin https://github.com/ananmayshakya/Shazam-Clone.git
git push -f origin gh-pages
```

If `site/` is already on `gh-pages` with a remote configured, just `git add -A && git commit -m
"..." && git push -f origin gh-pages`.

Then, one-time only: repo Settings → Pages → Source: "Deploy from a branch" → Branch: `gh-pages`,
folder `/ (root)` → Save. Site is served at `https://ananmayshakya.github.io/Shazam-Clone/`.

**Post-deploy checklist:**
- Page loads, no console errors, no 404s on assets or on either `index.sharded.part*.bin`.
- DevTools Network tab: requests to the part files return 206 with `Content-Range` and no
  `Content-Encoding` header (GitHub Pages/Fastly can briefly mis-serve gzip on a fresh publish —
  check twice, it settles within a minute).
- "Start listening" triggers an HTTPS mic-permission prompt; one mic ID and one file-upload ID
  both succeed.
- Works on a phone.

If the catalog grows enough that even an 80MB target part starts landing close to 100MB (e.g. more
than ~2.3x today's catalog), lower `TARGET_PART_BYTES` in `src/node/deploy.ts` — it re-splits
automatically based on the current file size, no other code changes needed.
