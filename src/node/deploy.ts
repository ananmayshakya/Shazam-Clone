import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

// Assembles the exact GitHub Pages payload into site/ (git-ignored): the
// Vite build output plus the two large artifacts Vite never touches
// (index.sharded.bin, catalog/tracks.json). Never runs git — the caller
// commits/pushes site/'s contents to the gh-pages branch by hand.
const root = process.cwd();
const distDir = path.join(root, "dist");
const siteDir = path.join(root, "site");

console.log("Cleaning dist/assets (stale hashed bundles from prior builds)...");
rmSync(path.join(distDir, "assets"), { recursive: true, force: true });

console.log("Running npm run build (tsc --noEmit + vite build)...");
execSync("npm run build", { stdio: "inherit", cwd: root });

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

console.log("Assembling site/ ...");
rmSync(siteDir, { recursive: true, force: true });
mkdirSync(siteDir, { recursive: true });

// Vite build output: index.html + assets/. Explicitly not index.bin, the
// unsharded intermediate that only the Node CLI tools (benchmark, identify)
// read — shipping it would double the deploy size for no browser benefit.
cpSync(path.join(distDir, "index.html"), path.join(siteDir, "index.html"));
cpSync(path.join(distDir, "assets"), path.join(siteDir, "assets"), { recursive: true });
cpSync(shardedIndexPath, path.join(siteDir, "index.sharded.bin"));
mkdirSync(path.join(siteDir, "catalog"), { recursive: true });
cpSync(tracksJsonPath, path.join(siteDir, "catalog", "tracks.json"));

// Without this, GitHub Pages runs Jekyll over the output and silently drops
// any file or folder starting with "_" (none exist today, but Vite's own
// chunking scheme can produce them, and there is no reason to depend on that
// never happening).
writeFileSync(path.join(siteDir, ".nojekyll"), "");

const sizeMB = (p: string): string => (statSync(p).size / (1024 * 1024)).toFixed(1);
console.log("---");
console.log(`site/index.sharded.bin: ${sizeMB(path.join(siteDir, "index.sharded.bin"))} MB`);
console.log(`site/catalog/tracks.json: ${sizeMB(path.join(siteDir, "catalog", "tracks.json"))} MB`);
console.log("site/ is ready. Push its contents to the gh-pages branch — see the handover commands.");
