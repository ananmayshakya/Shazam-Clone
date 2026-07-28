import { readFile } from "node:fs/promises";
import path from "node:path";

import { fingerprint, type FingerprintParams } from "../fingerprint/index.js";
import { match } from "../fingerprint/match.js";
import * as params from "../fingerprint/params.js";
import { decodeToFloat32Mono, DECODE_SAMPLE_RATE_HZ } from "./decodeAudio.js";
import { InMemoryHashIndex } from "./hashIndex.js";

const fingerprintParams: FingerprintParams = {
  targetSampleRateHz: params.targetSampleRateHz,
  fftSize: params.fftSize,
  hopSize: params.hopSize,
  peakNeighbourhoodBins: params.peakNeighbourhoodBins,
  peakNeighbourhoodFrames: params.peakNeighbourhoodFrames,
  targetPeaksPerSecond: params.targetPeaksPerSecond,
  bandEdgesHz: params.bandEdgesHz,
  targetZoneMinFrames: params.targetZoneMinFrames,
  targetZoneMaxFrames: params.targetZoneMaxFrames,
  fanout: params.fanout,
};

interface IndexedTrack {
  trackId: number;
  title: string;
  artist: string;
  license: string;
  source: "fma" | "itunes";
}

// CLI: fingerprints an audio file and matches it against dist/index.bin,
// printing ranked results. The benchmark harness drives this in bulk.
async function main(): Promise<void> {
  const audioPath = process.argv[2];
  if (!audioPath) {
    console.error("usage: identify.ts <audio-file>");
    process.exitCode = 1;
    return;
  }

  const indexPath = path.join(process.cwd(), "dist", "index.bin");
  const tracksPath = path.join(process.cwd(), "catalog", "tracks.json");

  const [index, tracks, samples] = await Promise.all([
    InMemoryHashIndex.load(indexPath),
    readFile(tracksPath, "utf8").then((text) => JSON.parse(text) as IndexedTrack[]),
    decodeToFloat32Mono(audioPath),
  ]);
  const tracksById = new Map(tracks.map((t) => [t.trackId, t]));

  const hashes = fingerprint(samples, DECODE_SAMPLE_RATE_HZ, fingerprintParams);
  const results = await match(hashes, index, {
    minScore: params.matchMinScore,
    minConfidence: params.matchMinConfidence,
  });

  if (results.length === 0) {
    console.log("no match");
    return;
  }

  for (const result of results) {
    const track = tracksById.get(result.trackId);
    const label = track ? `${track.artist} - ${track.title}` : `trackId ${String(result.trackId)}`;
    console.log(
      `score=${String(result.score)} confidence=${result.confidence.toFixed(2)}  ${label}`,
    );
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
