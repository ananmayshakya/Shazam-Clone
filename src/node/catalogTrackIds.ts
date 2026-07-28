import { readFile } from "node:fs/promises";
import path from "node:path";

import type { FmaCatalogRecord } from "./fmaManifest.js";

// Reproduces build-index.ts's trackId assignment for the FMA half of the
// catalog (fma entries sorted by numeric trackId, indexed 0..N-1, before any
// iTunes entries are appended) so benchmark code can map an internal
// trackId back to the source file without touching build-index.ts.
export async function loadFmaTrackIdMap(): Promise<Map<number, FmaCatalogRecord>> {
  const catalogDir = path.join(process.cwd(), "catalog");
  const fmaRecords = JSON.parse(
    await readFile(path.join(catalogDir, "fma.json"), "utf8"),
  ) as FmaCatalogRecord[];
  fmaRecords.sort((a, b) => Number(a.trackId) - Number(b.trackId));

  const map = new Map<number, FmaCatalogRecord>();
  fmaRecords.forEach((record, i) => {
    map.set(i, record);
  });
  return map;
}
