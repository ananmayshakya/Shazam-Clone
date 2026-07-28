import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ItunesCatalogRecord } from "./itunesManifest.js";
import { pickBestMatch } from "./itunesMatch.js";
import { ItunesRateLimitError, searchItunes } from "./itunesSearch.js";
import { validateTrack } from "./validateTrack.js";

const REQUEST_SPACING_MS = 3_500;
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 60_000;
const PROGRESS_INTERVAL = 25;

interface WantedTrack {
  artist: string;
  title: string;
}

interface CheckpointEntry {
  status: "matched" | "skipped";
  reason?: string;
  record?: ItunesCatalogRecord;
}

type Checkpoint = Record<string, CheckpointEntry>;

function checkpointKey(track: WantedTrack): string {
  return `${track.artist}::${track.title}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function loadCheckpoint(checkpointPath: string): Promise<Checkpoint> {
  if (!existsSync(checkpointPath)) {
    return {};
  }
  return JSON.parse(await readFile(checkpointPath, "utf8")) as Checkpoint;
}

async function saveCheckpoint(checkpointPath: string, checkpoint: Checkpoint): Promise<void> {
  await writeFile(checkpointPath, JSON.stringify(checkpoint, null, 2), "utf8");
}

// Queries the API with exponential backoff on 403/429. Returns null if all
// retries are exhausted, so the caller can skip this one track and move on
// rather than aborting the whole run.
async function searchWithBackoff(term: string): Promise<Awaited<ReturnType<typeof searchItunes>> | null> {
  let backoffMs = INITIAL_BACKOFF_MS;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await searchItunes(term);
    } catch (err) {
      if (!(err instanceof ItunesRateLimitError) || attempt === MAX_RETRIES) {
        if (err instanceof ItunesRateLimitError) {
          return null;
        }
        throw err;
      }
      console.log(
        `  rate limited (status ${String(err.status)}), backing off ${String(backoffMs / 1000)}s (attempt ${String(
          attempt + 1,
        )}/${String(MAX_RETRIES)})`,
      );
      await sleep(backoffMs);
      backoffMs *= 2;
    }
  }
  return null;
}

function inferExtension(previewUrl: string): string {
  const ext = path.extname(new URL(previewUrl).pathname);
  return ext.length > 0 ? ext : ".m4a";
}

async function appendKnownIssues(lines: string[]): Promise<void> {
  if (lines.length === 0) {
    return;
  }
  const trackingDir = path.join(process.cwd(), "..", "shazam-AI", "tracking");
  const filePath = path.join(trackingDir, "known_issues.md");
  const existing = existsSync(filePath) ? await readFile(filePath, "utf8") : "# Known issues\n";
  const header = `\n## iTunes ingest skips (${new Date().toISOString()})\n\n`;
  const body = lines.map((line) => `- ${line}`).join("\n") + "\n";
  await writeFile(filePath, existing + header + body, "utf8");
}

async function main(): Promise<void> {
  const wantedPath = path.join(process.cwd(), "catalog", "wanted.json");
  if (!existsSync(wantedPath)) {
    console.error("HARD STOP: catalog/wanted.json does not exist. Run `npm run build:wanted` first.");
    process.exitCode = 1;
    return;
  }
  const wanted = JSON.parse(await readFile(wantedPath, "utf8")) as WantedTrack[];

  const dataDir = path.join(process.cwd(), "data");
  const scratchDir = path.join(dataDir, "itunes-scratch");
  const checkpointPath = path.join(dataDir, "itunes-checkpoint.json");
  await mkdir(scratchDir, { recursive: true });

  const checkpoint = await loadCheckpoint(checkpointPath);
  const alreadyResolved = Object.keys(checkpoint).length;
  console.log(`${String(wanted.length)} candidate tracks, ${String(alreadyResolved)} already resolved from checkpoint`);

  const seenTrackIds = new Set<string>();
  for (const entry of Object.values(checkpoint)) {
    if (entry.status === "matched" && entry.record) {
      seenTrackIds.add(entry.record.trackId);
    }
  }

  let processedThisRun = 0;
  const newSkipReasons: string[] = [];

  for (const track of wanted) {
    const key = checkpointKey(track);
    if (checkpoint[key]) {
      continue;
    }

    const term = `${track.artist} ${track.title}`;
    const response = await searchWithBackoff(term);

    if (response === null) {
      checkpoint[key] = { status: "skipped", reason: "rate limited after 3 retries" };
      newSkipReasons.push(`"${track.artist}" - "${track.title}": rate limited after 3 retries`);
    } else {
      const match = pickBestMatch(track, response.results);
      if (!match) {
        checkpoint[key] = { status: "skipped", reason: "no confident match in top 5 results" };
        newSkipReasons.push(`"${track.artist}" - "${track.title}": no confident match in top 5 results`);
      } else if (!match.previewUrl) {
        checkpoint[key] = { status: "skipped", reason: `no previewUrl (trackId ${String(match.trackId)})` };
        newSkipReasons.push(`"${track.artist}" - "${track.title}": matched trackId ${String(match.trackId)} but no previewUrl`);
      } else if (seenTrackIds.has(String(match.trackId))) {
        checkpoint[key] = {
          status: "skipped",
          reason: `duplicate of trackId ${String(match.trackId)} already matched via another wanted entry`,
        };
        newSkipReasons.push(`"${track.artist}" - "${track.title}": duplicate of already-matched trackId ${String(match.trackId)}`);
      } else {
        const extension = inferExtension(match.previewUrl);
        const scratchFile = path.join(scratchDir, `${String(match.trackId)}${extension}`);
        try {
          const previewResponse = await fetch(match.previewUrl);
          if (!previewResponse.ok) {
            throw new Error(`preview download failed: HTTP ${String(previewResponse.status)}`);
          }
          const buffer = Buffer.from(await previewResponse.arrayBuffer());
          await writeFile(scratchFile, buffer);

          const validation = await validateTrack(scratchFile);
          if (!validation.ok) {
            checkpoint[key] = { status: "skipped", reason: `preview invalid: ${validation.reason ?? "unknown"}` };
            newSkipReasons.push(`"${track.artist}" - "${track.title}": preview invalid: ${validation.reason ?? "unknown"}`);
          } else {
            const sha256 = await sha256File(scratchFile);
            const record: ItunesCatalogRecord = {
              source: "itunes",
              trackId: String(match.trackId),
              title: match.trackName,
              artist: match.artistName,
              genre: match.primaryGenreName ?? "",
              collectionName: match.collectionName ?? "",
              previewUrl: match.previewUrl,
              trackViewUrl: match.trackViewUrl ?? "",
              artworkUrl100: match.artworkUrl100 ?? "",
              durationSeconds: validation.durationSeconds ?? 0,
              sha256,
              fetchedAt: new Date().toISOString(),
            };
            checkpoint[key] = { status: "matched", record };
            seenTrackIds.add(record.trackId);
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          checkpoint[key] = { status: "skipped", reason };
          newSkipReasons.push(`"${track.artist}" - "${track.title}": ${reason}`);
        } finally {
          if (existsSync(scratchFile)) {
            await rm(scratchFile);
          }
        }
      }
    }

    await saveCheckpoint(checkpointPath, checkpoint);
    processedThisRun += 1;
    if (processedThisRun % PROGRESS_INTERVAL === 0) {
      console.log(`  ${String(processedThisRun)} processed this run (${String(Object.keys(checkpoint).length)}/${String(wanted.length)} total resolved)`);
    }

    await sleep(REQUEST_SPACING_MS);
  }

  const records = Object.values(checkpoint)
    .filter((e): e is CheckpointEntry & { record: ItunesCatalogRecord } => e.status === "matched" && e.record !== undefined)
    .map((e) => e.record)
    .sort((a, b) => Number(a.trackId) - Number(b.trackId));

  const catalogDir = path.join(process.cwd(), "catalog");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "itunes.json"), JSON.stringify(records, null, 2), "utf8");

  await appendKnownIssues(newSkipReasons);

  const remainingScratchFiles = existsSync(scratchDir) ? await readdir(scratchDir) : [];

  console.log("---");
  console.log(`Processed this run: ${String(processedThisRun)}`);
  console.log(`Matched records written to catalog/itunes.json: ${String(records.length)}`);
  const skippedCount = Object.values(checkpoint).filter((e) => e.status === "skipped").length;
  console.log(`Skipped (all runs): ${String(skippedCount)}`);
  console.log(`Scratch directory file count after run: ${String(remainingScratchFiles.length)}`);

  if (records.length > 0) {
    console.log("Spot-check (5 random records):");
    const shuffled = [...wanted].sort(() => Math.random() - 0.5);
    let shown = 0;
    for (const track of shuffled) {
      const entry = checkpoint[checkpointKey(track)];
      if (entry?.status === "matched" && entry.record && shown < 5) {
        console.log(
          `  requested "${track.artist}" - "${track.title}"  =>  resolved "${entry.record.artist}" - "${entry.record.title}"  (${entry.record.trackViewUrl})`,
        );
        shown += 1;
      }
      if (shown >= 5) {
        break;
      }
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
