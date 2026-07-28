import { parseCsv } from "./csv.js";

// raw_tracks.csv is a normal single-header CSV (unlike tracks.csv). It carries
// each track's actual freemusicarchive.org URL, which tracks.csv does not —
// used so the manifest's source URL is real data, never constructed from a
// guessed pattern.
export function parseTrackUrls(csvText: string): Map<string, string> {
  const rows = parseCsv(csvText);
  const header = rows[0];
  if (!header) {
    throw new Error("raw_tracks.csv has no header row");
  }
  const idCol = header.indexOf("track_id");
  const urlCol = header.indexOf("track_url");
  if (idCol === -1 || urlCol === -1) {
    throw new Error("raw_tracks.csv is missing track_id or track_url column");
  }

  const urls = new Map<string, string>();
  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r];
    if (!row || row.length <= 1) {
      continue;
    }
    const trackId = row[idCol];
    const url = row[urlCol];
    if (trackId && url) {
      urls.set(trackId, url);
    }
  }
  return urls;
}
