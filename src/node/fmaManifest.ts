export interface FmaCatalogRecord {
  source: "fma";
  trackId: string;
  title: string;
  artist: string;
  genre: string;
  license: string;
  sourceUrl: string;
  durationSeconds: number;
  sha256: string;
}

// FMA stores audio as fma_small/{first 3 digits of the zero-padded 6-digit
// ID}/{6-digit ID}.mp3 — confirmed against the actual directory listing.
export function fmaRelativePath(trackId: string): string {
  const padded = trackId.padStart(6, "0");
  return `${padded.slice(0, 3)}/${padded}.mp3`;
}
