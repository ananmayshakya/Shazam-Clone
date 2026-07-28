import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveFmaDataDir } from "./dataDir.js";
import { fmaRelativePath, type FmaCatalogRecord } from "./fmaManifest.js";
import { parseTracksCsv } from "./parseTracksCsv.js";
import { parseTrackUrls } from "./parseRawTracksCsv.js";
import { runPool } from "./pool.js";
import { validateTrack } from "./validateTrack.js";

const PROGRESS_INTERVAL = 250;

interface RejectedTrack {
  trackId: string;
  reason: string;
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function appendKnownIssues(lines: string[]): Promise<void> {
  if (lines.length === 0) {
    return;
  }
  const trackingDir = path.join(process.cwd(), "..", "shazam-AI", "tracking");
  const filePath = path.join(trackingDir, "known_issues.md");
  const existing = existsSync(filePath) ? await readFile(filePath, "utf8") : "# Known issues\n";
  const header = `\n## FMA validation rejects (${new Date().toISOString()})\n\n`;
  const body = lines.map((line) => `- ${line}`).join("\n") + "\n";
  await writeFile(filePath, existing + header + body, "utf8");
}

async function main(): Promise<void> {
  const dataDir = resolveFmaDataDir();
  const metadataDir = path.join(dataDir, "fma_metadata");
  const audioDir = path.join(dataDir, "fma_small");

  if (!existsSync(metadataDir) || !existsSync(audioDir)) {
    console.error(`HARD STOP: expected data at ${dataDir}`);
    console.error(`  ${path.join(metadataDir, "tracks.csv")}`);
    console.error(`  ${audioDir}\\000\\, 001\\, ...`);
    process.exitCode = 1;
    return;
  }

  console.log(`Reading metadata from ${metadataDir}`);
  const tracksCsvText = await readFile(path.join(metadataDir, "tracks.csv"), "utf8");
  const allTracks = parseTracksCsv(tracksCsvText);
  const smallTracks = allTracks.filter((t) => t.subset === "small");
  console.log(`tracks.csv: ${allTracks.length} total rows, ${smallTracks.length} in the "small" subset`);

  const rawTracksCsvText = await readFile(path.join(metadataDir, "raw_tracks.csv"), "utf8");
  const trackUrls = parseTrackUrls(rawTracksCsvText);

  const rejected: RejectedTrack[] = [];
  const candidates = smallTracks.filter((t) => {
    if (!t.license) {
      rejected.push({ trackId: t.trackId, reason: "empty license field in tracks.csv" });
      return false;
    }
    if (!t.title) {
      rejected.push({ trackId: t.trackId, reason: "empty title field in tracks.csv" });
      return false;
    }
    if (!t.artistName) {
      rejected.push({ trackId: t.trackId, reason: "empty artist name field in tracks.csv" });
      return false;
    }
    return true;
  });

  const concurrency = os.cpus().length;
  console.log(`Validating ${candidates.length} tracks with ffmpeg, concurrency=${String(concurrency)}`);

  let completed = 0;
  const startedAt = Date.now();
  const records: FmaCatalogRecord[] = [];

  await runPool(candidates, concurrency, async (track) => {
    const relativePath = fmaRelativePath(track.trackId);
    const absolutePath = path.join(audioDir, ...relativePath.split("/"));

    if (!existsSync(absolutePath) || statSync(absolutePath).size === 0) {
      rejected.push({ trackId: track.trackId, reason: `missing or empty file at ${relativePath}` });
    } else {
      const result = await validateTrack(absolutePath);
      if (!result.ok) {
        rejected.push({ trackId: track.trackId, reason: result.reason ?? "unknown validation failure" });
      } else {
        const sha256 = await sha256File(absolutePath);
        records.push({
          source: "fma",
          trackId: track.trackId,
          title: track.title,
          artist: track.artistName,
          genre: track.genreTop,
          license: track.license,
          sourceUrl: trackUrls.get(track.trackId) ?? "",
          durationSeconds: result.durationSeconds ?? 0,
          sha256,
        });
      }
    }

    completed += 1;
    if (completed % PROGRESS_INTERVAL === 0 || completed === candidates.length) {
      const elapsedSeconds = (Date.now() - startedAt) / 1000;
      console.log(
        `  ${String(completed)}/${String(candidates.length)} validated (${elapsedSeconds.toFixed(1)}s elapsed)`,
      );
    }
  });

  records.sort((a, b) => Number(a.trackId) - Number(b.trackId));

  const noUrlCount = records.filter((r) => r.sourceUrl === "").length;
  if (noUrlCount > 0) {
    console.log(`Note: ${String(noUrlCount)} valid records have no track_url in raw_tracks.csv`);
  }

  const catalogDir = path.join(process.cwd(), "catalog");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "fma.json"), JSON.stringify(records, null, 2), "utf8");

  const rejectLines = rejected
    .sort((a, b) => Number(a.trackId) - Number(b.trackId))
    .map((r) => `track ${r.trackId}: ${r.reason}`);
  await appendKnownIssues(rejectLines);

  const wallClockSeconds = (Date.now() - startedAt) / 1000;
  console.log("---");
  console.log(`Valid tracks written to catalog/fma.json: ${String(records.length)}`);
  console.log(`Rejected: ${String(rejected.length)}`);
  console.log(`Wall clock for validation: ${wallClockSeconds.toFixed(1)}s`);

  const genreCounts = new Map<string, number>();
  for (const r of records) {
    genreCounts.set(r.genre, (genreCounts.get(r.genre) ?? 0) + 1);
  }
  console.log("Genre spread:");
  for (const [genre, count] of [...genreCounts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${genre}: ${String(count)}`);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
