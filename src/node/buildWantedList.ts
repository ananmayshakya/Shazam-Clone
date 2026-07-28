import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { WANTED_TRACKS } from "./wantedTracks.js";

// Writes the editable {artist, title} seed list for the iTunes ingest, and
// prints the decade/genre spread so the user can review it before any
// network call is made.
async function main(): Promise<void> {
  const pairs = WANTED_TRACKS.map((t) => ({ artist: t.artist, title: t.title }));

  const catalogDir = path.join(process.cwd(), "catalog");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "wanted.json"), JSON.stringify(pairs, null, 2), "utf8");

  console.log(`Wrote ${String(pairs.length)} candidate tracks to catalog/wanted.json`);

  const byGenre = new Map<string, number>();
  const byDecade = new Map<string, number>();
  for (const t of WANTED_TRACKS) {
    byGenre.set(t.genre, (byGenre.get(t.genre) ?? 0) + 1);
    byDecade.set(t.decade, (byDecade.get(t.decade) ?? 0) + 1);
  }

  console.log("Genre spread:");
  for (const [genre, count] of [...byGenre.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${genre}: ${String(count)}`);
  }

  console.log("Decade spread:");
  for (const [decade, count] of [...byDecade.entries()].sort()) {
    console.log(`  ${decade}: ${String(count)}`);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
