# Accuracy benchmark

Sample: 300 FMA tracks for accuracy, 100 held-out FMA tracks for false-positive testing (held out by excluding their own records from every index lookup — equivalent to not indexing them at all).
Query lengths: 2, 3, 5, 10s. Random offsets, uniformly sampled, seeded.
Params at time of this run: targetPeaksPerSecond=30, fanout=5, matchMinScore=5, matchMinConfidence=2.

## Top-1 accuracy by degradation and query length

| Degradation | 2s | 3s | 5s | 10s |
| --- | --- | --- | --- | --- |
| clean | 96.3% (289/300) | 97.7% (293/300) | 98.7% (296/300) | 99.3% (298/300) |
| noise-white-20db | 96.7% (290/300) | 98.0% (294/300) | 99.0% (297/300) | 99.3% (298/300) |
| noise-white-10db | 94.7% (284/300) | 98.3% (295/300) | 99.0% (297/300) | 99.7% (299/300) |
| noise-white-5db | 93.3% (280/300) | 96.7% (290/300) | 98.3% (295/300) | 99.3% (298/300) |
| noise-white-0db | 89.3% (268/300) | 96.0% (288/300) | 98.7% (296/300) | 99.3% (298/300) |
| noise-pink-20db | 96.3% (289/300) | 97.0% (291/300) | 98.7% (296/300) | 99.3% (298/300) |
| noise-pink-10db | 93.0% (279/300) | 96.7% (290/300) | 98.0% (294/300) | 99.0% (297/300) |
| noise-pink-5db | 89.7% (269/300) | 94.7% (284/300) | 97.0% (291/300) | 98.7% (296/300) |
| noise-pink-0db | 75.7% (227/300) | 81.7% (245/300) | 94.3% (283/300) | 96.7% (290/300) |
| codec-128kbps | 96.0% (288/300) | 98.3% (295/300) | 98.7% (296/300) | 99.0% (297/300) |
| codec-64kbps | 95.0% (285/300) | 98.0% (294/300) | 98.7% (296/300) | 99.7% (299/300) |
| codec-32kbps | 94.3% (283/300) | 98.7% (296/300) | 99.3% (298/300) | 99.3% (298/300) |
| timestretch+2pct | 94.7% (284/300) | 94.0% (282/300) | 95.7% (287/300) | 97.0% (291/300) |
| timestretch-2pct | 95.7% (287/300) | 94.7% (284/300) | 92.0% (276/300) | 93.0% (279/300) |
| volume-10pct | 96.3% (289/300) | 97.7% (293/300) | 98.7% (296/300) | 99.3% (298/300) |
| combined-64kbps-pink10db | 93.0% (279/300) | 95.7% (287/300) | 98.0% (294/300) | 99.0% (297/300) |

## False-positive rate

5773/6400 holdout trials produced a confident match against a track not in the index: 90.20%.

## Errored trials

11/25600 trials failed to fingerprint and are counted as misses (not false positives, not correct matches) in the tables above. Full reasons in results.json.
- 11x: hash component out of range

## Match latency

Median match() wall-clock time across all 25600 trials: 18.20ms.
