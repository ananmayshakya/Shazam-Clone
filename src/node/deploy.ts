import { execSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

// Assembles the exact GitHub Pages payload into site/ (git-ignored): the
// Vite build output plus the two large artifacts Vite never touches
// (index.sharded.bin, catalog/tracks.json). Never runs git — the caller
// commits/pushes site/'s contents to the gh-pages branch by hand.
//
// index.sharded.bin is split into same-origin part files under
// TARGET_PART_BYTES each, because a single file over GitHub's 100MB git push
// limit can't be committed at all. Serving it same-origin (rather than e.g. a
// GitHub Release asset) matters because Release assets don't send
// Access-Control-Allow-Origin, so a cross-origin Range fetch from Pages would
// fail CORS. VITE_INDEX_FILENAMES tells the built app the part filenames —
// see main.ts's INDEX_FILENAMES and range-lookup.ts's multi-part reader.
const TARGET_PART_BYTES = 80 * 1024 * 1024;

const root = process.cwd();
const distDir = path.join(root, "dist");
const siteDir = path.join(root, "site");

console.log("Cleaning dist/assets (stale hashed bundles from prior builds)...");
rmSync(path.join(distDir, "assets"), { recursive: true, force: true });

const shardedIndexPath = path.join(distDir, "index.sharded.bin");
const tracksJsonPath = path.join(root, "catalog", "tracks.json");
if (!existsSync(shardedIndexPath)) {
  throw new Error(
    `${shardedIndexPath} is missing. Run "npm run build:index" then "npm run write:index" first ` +
      "(the multi-hour fingerprinting build is not part of this script).",
  );
}
if (!existsSync(tracksJsonPath)) {
  throw new Error(`${tracksJsonPath} is missing. Run the catalog ingest steps first.`);
}

const shardedIndexBytes = statSync(shardedIndexPath).size;
const partCount = Math.max(1, Math.ceil(shardedIndexBytes / TARGET_PART_BYTES));
const partFilenames = Array.from(
  { length: partCount },
  (_, i) => (partCount === 1 ? "index.sharded.bin" : `index.sharded.part${String(i)}.bin`),
);

console.log(`Running npm run build (tsc --noEmit + vite build)...`);
execSync("npm run build", {
  stdio: "inherit",
  cwd: root,
  env: { ...process.env, VITE_INDEX_FILENAMES: partFilenames.join(",") },
});

console.log("Assembling site/ ...");
rmSync(siteDir, { recursive: true, force: true });
mkdirSync(siteDir, { recursive: true });

// Vite build output: index.html + assets/. Explicitly not index.bin, the
// unsharded intermediate that only the Node CLI tools (benchmark, identify)
// read — shipping it would double the deploy size for no browser benefit.
cpSync(path.join(distDir, "index.html"), path.join(siteDir, "index.html"));
cpSync(path.join(distDir, "assets"), path.join(siteDir, "assets"), { recursive: true });
mkdirSync(path.join(siteDir, "catalog"), { recursive: true });
cpSync(tracksJsonPath, path.join(siteDir, "catalog", "tracks.json"));

console.log(`Splitting index.sharded.bin (${String(shardedIndexBytes)} bytes) into ${String(partCount)} part(s)...`);
const shardedIndexBuffer = readFileSync(shardedIndexPath);
const partSize = Math.ceil(shardedIndexBytes / partCount);
for (let i = 0; i < partCount; i += 1) {
  const start = i * partSize;
  const end = Math.min(start + partSize, shardedIndexBytes);
  writeFileSync(path.join(siteDir, partFilenames[i]!), shardedIndexBuffer.subarray(start, end));
}

// Without this, GitHub Pages runs Jekyll over the output and silently drops
// any file or folder starting with "_" (none exist today, but Vite's own
// chunking scheme can produce them, and there is no reason to depend on that
// never happening).
writeFileSync(path.join(siteDir, ".nojekyll"), "");

const sizeMB = (p: string): string => (statSync(p).size / (1024 * 1024)).toFixed(1);
console.log("---");
for (const name of partFilenames) {
  console.log(`site/${name}: ${sizeMB(path.join(siteDir, name))} MB`);
}
console.log(`site/catalog/tracks.json: ${sizeMB(path.join(siteDir, "catalog", "tracks.json"))} MB`);
console.log("site/ is ready. Push its contents to the gh-pages branch — see the handover commands.");
