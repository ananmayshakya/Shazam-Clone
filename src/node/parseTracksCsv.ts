import { parseCsv } from "./csv.js";

// tracks.csv uses three header rows: a top-level group name, a sub-field
// name, and a row that only labels column 0 ("track_id"). A normal
// single-row CSV parse produces garbage column names, so headers are built
// by joining the first two rows instead.
const GROUP_ROW = 0;
const FIELD_ROW = 1;
const HEADER_ROW_COUNT = 3;

export interface FmaTrackRow {
  trackId: string;
  title: string;
  artistName: string;
  genreTop: string;
  license: string;
  subset: string;
}

function buildColumnIndex(groupRow: string[], fieldRow: string[]): Map<string, number> {
  const index = new Map<string, number>();
  index.set("track_id", 0);
  for (let col = 1; col < groupRow.length; col += 1) {
    const group = groupRow[col];
    const field = fieldRow[col];
    if (group && field) {
      index.set(`${group}.${field}`, col);
    }
  }
  return index;
}

function requireColumn(index: Map<string, number>, name: string): number {
  const col = index.get(name);
  if (col === undefined) {
    throw new Error(`tracks.csv is missing expected column "${name}"`);
  }
  return col;
}

// Parses tracks.csv into one row per track, covering the full metadata set
// (not just the fma_small subset — callers filter on `subset`).
export function parseTracksCsv(csvText: string): FmaTrackRow[] {
  const rows = parseCsv(csvText);
  if (rows.length <= HEADER_ROW_COUNT) {
    throw new Error("tracks.csv has fewer rows than expected header rows");
  }

  const groupRow = rows[GROUP_ROW];
  const fieldRow = rows[FIELD_ROW];
  if (!groupRow || !fieldRow) {
    throw new Error("tracks.csv is missing its header rows");
  }
  const columnIndex = buildColumnIndex(groupRow, fieldRow);

  const titleCol = requireColumn(columnIndex, "track.title");
  const artistCol = requireColumn(columnIndex, "artist.name");
  const genreTopCol = requireColumn(columnIndex, "track.genre_top");
  const licenseCol = requireColumn(columnIndex, "track.license");
  const subsetCol = requireColumn(columnIndex, "set.subset");

  const result: FmaTrackRow[] = [];
  for (let r = HEADER_ROW_COUNT; r < rows.length; r += 1) {
    const row = rows[r];
    if (!row || row.length <= 1) {
      continue;
    }
    const trackId = row[0];
    if (!trackId) {
      continue;
    }
    result.push({
      trackId,
      title: row[titleCol] ?? "",
      artistName: row[artistCol] ?? "",
      genreTop: row[genreTopCol] ?? "",
      license: row[licenseCol] ?? "",
      subset: row[subsetCol] ?? "",
    });
  }
  return result;
}
