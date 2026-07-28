import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fingerprint, type FingerprintParams } from "../fingerprint/index.js";
import * as params from "../fingerprint/params.js";
import { RECORD_BYTE_LENGTH, packRecordWord } from "../fingerprint/record.js";
import { resolveFmaDataDir } from "./dataDir.js";
import { decodeToFloat32Mono, DECODE_SAMPLE_RATE_HZ } from "./decodeAudio.js";
import { fmaRelativePath, type FmaCatalogRecord } from "./fmaManifest.js";
import type { ItunesCatalogRecord } from "./itunesManifest.js";
import { runPool } from "./pool.js";

const PROGRESS_INTERVAL = 100;
const CHECKPOINT_INTERVAL = 500;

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

// Identifies which fingerprinting params a checkpoint was built under. If
// params.ts changes and the builder reruns, a stale checkpoint would
// otherwise silently mix hashes from two different parameter sets into one
// "sorted" index.
function paramsFingerprint(): string {
  return createHash("sha256").update(JSON.stringify(fingerprintParams)).digest("hex").slice(0, 16);
}

interface CatalogEntry {
  trackId: number;
  source: "fma" | "itunes";
  title: string;
  artist: string;
  license: string;
  previewUrl?: string;
  trackViewUrl?: string;
  artworkUrl100?: string;
  fmaTrackId?: string;
}

type CheckpointStatus =
  | { status: "done"; recordCount: number }
  | { status: "failed"; reason: string };

interface Checkpoint {
  paramsFingerprint: string;
  tracks: Record<number, CheckpointStatus>;
}

async function loadCatalog(): Promise<CatalogEntry[]> {
  const catalogDir = path.join(process.cwd(), "catalog");
  const fmaRecords = JSON.parse(
    await readFile(path.join(catalogDir, "fma.json"), "utf8"),
  ) as FmaCatalogRecord[];
  const itunesRecords = JSON.parse(
    await readFile(path.join(catalogDir, "itunes.json"), "utf8"),
  ) as ItunesCatalogRecord[];

  fmaRecords.sort((a, b) => Number(a.trackId) - Number(b.trackId));
  itunesRecords.sort((a, b) => Number(a.trackId) - Number(b.trackId));

  const entries: CatalogEntry[] = [];
  let trackId = 0;
  for (const r of fmaRecords) {
    entries.push({
      trackId,
      source: "fma",
      title: r.title,
      artist: r.artist,
      license: r.license,
      fmaTrackId: r.trackId,
    });
    trackId += 1;
  }
  for (const r of itunesRecords) {
    entries.push({
      trackId,
      source: "itunes",
      title: r.title,
      artist: r.artist,
      // These are commercial preview clips, not CC-licensed like the FMA
      // half of the catalog; no per-track licence data was collected because
      // none was fetched from Apple's API.
      license: "All rights reserved (iTunes preview clip)",
      previewUrl: r.previewUrl,
      trackViewUrl: r.trackViewUrl,
      artworkUrl100: r.artworkUrl100,
    });
    trackId += 1;
  }
  return entries;
}

async function loadCheckpoint(checkpointPath: string, currentFingerprint: string): Promise<Checkpoint> {
  if (!existsSync(checkpointPath)) {
    return { paramsFingerprint: currentFingerprint, tracks: {} };
  }
  const raw = JSON.parse(await readFile(checkpointPath, "utf8")) as Checkpoint;
  if (raw.paramsFingerprint !== currentFingerprint) {
    console.log(
      `Checkpoint was built under different fingerprint params (${raw.paramsFingerprint} vs ${currentFingerprint}) — discarding and starting over.`,
    );
    return { paramsFingerprint: currentFingerprint, tracks: {} };
  }
  return raw;
}

async function saveCheckpoint(checkpointPath: string, checkpoint: Checkpoint): Promise<void> {
  await writeFile(checkpointPath, JSON.stringify(checkpoint), "utf8");
}

async function appendKnownIssues(lines: string[]): Promise<void> {
  if (lines.length === 0) {
    return;
  }
  const trackingDir = path.join(process.cwd(), "..", "shazam-AI", "tracking");
  const filePath = path.join(trackingDir, "known_issues.md");
  const existing = existsSync(filePath) ? await readFile(filePath, "utf8") : "# Known issues\n";
  const header = `\n## Index build decode failures (${new Date().toISOString()})\n\n`;
  const body = lines.map((line) => `- ${line}`).join("\n") + "\n";
  await writeFile(filePath, existing + header + body, "utf8");
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const currentFingerprint = paramsFingerprint();

  const dataDir = path.join(process.cwd(), "data");
  const scratchDir = path.join(dataDir, "build-index-scratch");
  const itunesTempDir = path.join(dataDir, "build-index-itunes-tmp");
  const checkpointPath = path.join(dataDir, "build-index-checkpoint.json");
  await mkdir(scratchDir, { recursive: true });
  await mkdir(itunesTempDir, { recursive: true });

  console.log("Loading catalog...");
  const entries = await loadCatalog();
  console.log(`${String(entries.length)} tracks total (fma + itunes)`);

  const checkpoint = await loadCheckpoint(checkpointPath, currentFingerprint);
  const alreadyResolved = Object.keys(checkpoint.tracks).length;
  console.log(`${String(alreadyResolved)} tracks already resolved from checkpoint`);

  const fmaDataDir = resolveFmaDataDir();
  const newFailureLines: string[] = [];
  let completed = 0;

  const concurrency = os.cpus().length;
  console.log(`Fingerprinting with concurrency=${String(concurrency)}`);

  await runPool(entries, concurrency, async (entry) => {
    if (checkpoint.tracks[entry.trackId]) {
      completed += 1;
      return;
    }

    let audioPath: string;
    let cleanupPath: string | null = null;
    try {
      if (entry.source === "fma") {
        const relative = fmaRelativePath(entry.fmaTrackId as string);
        audioPath = path.join(fmaDataDir, "fma_small", ...relative.split("/"));
      } else {
        const previewUrl = entry.previewUrl as string;
        const ext = path.extname(new URL(previewUrl).pathname) || ".m4a";
        audioPath = path.join(itunesTempDir, `${String(entry.trackId)}${ext}`);
        cleanupPath = audioPath;
        const response = await fetch(previewUrl);
        if (!response.ok) {
          throw new Error(`preview download failed: HTTP ${String(response.status)}`);
        }
        await writeFile(audioPath, Buffer.from(await response.arrayBuffer()));
      }

      const samples = await decodeToFloat32Mono(audioPath);
      const hashes = fingerprint(samples, DECODE_SAMPLE_RATE_HZ, fingerprintParams);

      const recordBuffer = Buffer.allocUnsafe(hashes.length * RECORD_BYTE_LENGTH);
      for (let i = 0; i < hashes.length; i += 1) {
        const offset = i * RECORD_BYTE_LENGTH;
        recordBuffer.writeUInt32LE(hashes[i]!.hash >>> 0, offset);
        recordBuffer.writeUInt32LE(packRecordWord(entry.trackId, hashes[i]!.frameIndex), offset + 4);
      }
      await writeFile(path.join(scratchDir, `${String(entry.trackId)}.bin`), recordBuffer);

      checkpoint.tracks[entry.trackId] = { status: "done", recordCount: hashes.length };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      checkpoint.tracks[entry.trackId] = { status: "failed", reason };
      newFailureLines.push(
        `track ${String(entry.trackId)} (${entry.source} ${entry.artist} - ${entry.title}): ${reason}`,
      );
    } finally {
      if (cleanupPath !== null && existsSync(cleanupPath)) {
        await rm(cleanupPath);
      }
    }

    completed += 1;
    if (completed % PROGRESS_INTERVAL === 0 || completed === entries.length) {
      const elapsedSeconds = (Date.now() - startedAt) / 1000;
      console.log(
        `  ${String(completed)}/${String(entries.length)} fingerprinted (${elapsedSeconds.toFixed(1)}s elapsed)`,
      );
    }
    if (completed % CHECKPOINT_INTERVAL === 0) {
      await saveCheckpoint(checkpointPath, checkpoint);
    }
  });

  await saveCheckpoint(checkpointPath, checkpoint);
  await appendKnownIssues(newFailureLines);

  const doneEntries = entries.filter((e) => checkpoint.tracks[e.trackId]?.status === "done");
  const failedCount = entries.length - doneEntries.length;

  console.log("---");
  console.log(`Decoded+fingerprinted: ${String(doneEntries.length)}, failed: ${String(failedCount)}`);
  console.log("Assembling sorted index...");

  let totalRecords = 0;
  for (const e of doneEntries) {
    const status = checkpoint.tracks[e.trackId];
    if (status && status.status === "done") {
      totalRecords += status.recordCount;
    }
  }

  // Build a combined 64-bit sort key per record with hash in the high 32 bits
  // and the packed (trackId, frameOffset) word in the low 32 bits, so a plain
  // ascending numeric sort produces "sorted by hash, then by packed value" in
  // one pass. This key layout is deliberately NOT the on-disk byte layout —
  // the file needs hash in the first 4 bytes (see record.ts), which as a
  // little-endian 64-bit read would put hash in the LOW bits and sort on the
  // wrong field. The final write below re-splits each sorted key back into
  // the required byte order.
  const sortKeys = new BigUint64Array(totalRecords);
  let cursor = 0;
  for (const e of doneEntries) {
    const recordBuffer = await readFile(path.join(scratchDir, `${String(e.trackId)}.bin`));
    const recordCount = recordBuffer.length / RECORD_BYTE_LENGTH;
    for (let i = 0; i < recordCount; i += 1) {
      const offset = i * RECORD_BYTE_LENGTH;
      const hash = recordBuffer.readUInt32LE(offset);
      const packed = recordBuffer.readUInt32LE(offset + 4);
      sortKeys[cursor] = (BigInt(hash) << 32n) | BigInt(packed);
      cursor += 1;
    }
  }

  sortKeys.sort();

  const outputBuffer = Buffer.allocUnsafe(totalRecords * RECORD_BYTE_LENGTH);
  for (let i = 0; i < totalRecords; i += 1) {
    const key = sortKeys[i] as bigint;
    const hash = Number(key >> 32n);
    const packed = Number(key & 0xffffffffn);
    const offset = i * RECORD_BYTE_LENGTH;
    outputBuffer.writeUInt32LE(hash, offset);
    outputBuffer.writeUInt32LE(packed, offset + 4);
  }

  let sorted = true;
  for (let i = 1; i < totalRecords; i += 1) {
    if (outputBuffer.readUInt32LE(i * RECORD_BYTE_LENGTH) < outputBuffer.readUInt32LE((i - 1) * RECORD_BYTE_LENGTH)) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    console.error("HARD STOP: output records are not globally sorted by hash after sort.");
    process.exitCode = 1;
    return;
  }

  const distDir = path.join(process.cwd(), "dist");
  await mkdir(distDir, { recursive: true });
  const indexPath = path.join(distDir, "index.bin");
  await writeFile(indexPath, outputBuffer);

  const tracksOut = doneEntries.map((e) => {
    const base = {
      trackId: e.trackId,
      title: e.title,
      artist: e.artist,
      license: e.license,
      source: e.source,
    };
    if (e.source === "itunes") {
      return {
        ...base,
        previewUrl: e.previewUrl,
        trackViewUrl: e.trackViewUrl,
        artworkUrl100: e.artworkUrl100,
      };
    }
    return base;
  });
  await writeFile(
    path.join(process.cwd(), "catalog", "tracks.json"),
    JSON.stringify(tracksOut, null, 2),
    "utf8",
  );

  const fileSizeBytes = statSync(indexPath).size;
  const wallClockSeconds = (Date.now() - startedAt) / 1000;

  console.log("---");
  console.log(`dist/index.bin: ${String(totalRecords)} records, ${String(fileSizeBytes)} bytes`);
  console.log(`Sorted by hash: ${String(sorted)}`);
  console.log(`catalog/tracks.json: ${String(tracksOut.length)} tracks`);
  console.log(`Wall clock: ${wallClockSeconds.toFixed(1)}s`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
