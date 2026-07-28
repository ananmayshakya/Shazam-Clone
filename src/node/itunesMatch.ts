import type { ItunesSearchResult } from "./itunesManifest.js";

// Titles/collections containing these are never real studio recordings by
// the requested artist, even when the artist/title text otherwise matches —
// fingerprinting one under the original's name would be a silent wrong
// answer at query time.
const REJECT_PATTERN =
  /karaoke|tribute|in the style of|made popular by|instrumental version/i;

// Lowercases and strips punctuation and bracketed suffixes (e.g.
// "(Remastered 2011)", "[Live]") so "Hey Ya!" and "Hey Ya" compare equal.
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[([][^)\]]*[)\]]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isRejectedResult(result: ItunesSearchResult): boolean {
  return REJECT_PATTERN.test(result.trackName) || REJECT_PATTERN.test(result.collectionName ?? "");
}

function artistMatches(wantedArtist: string, resultArtist: string): boolean {
  const normalizedWanted = normalizeForMatch(wantedArtist);
  const normalizedResult = normalizeForMatch(resultArtist);
  return (
    normalizedWanted === normalizedResult ||
    normalizedResult.includes(normalizedWanted) ||
    normalizedWanted.includes(normalizedResult)
  );
}

// Picks the first API result (results arrive ranked by relevance) whose
// title matches exactly after normalization and whose artist matches or
// contains the requested one — loose enough for "feat." credits, strict
// enough to refuse a same-title song by an unrelated artist.
export function pickBestMatch(
  wanted: { artist: string; title: string },
  results: readonly ItunesSearchResult[],
): ItunesSearchResult | null {
  const wantedTitle = normalizeForMatch(wanted.title);
  for (const result of results) {
    if (isRejectedResult(result)) {
      continue;
    }
    if (normalizeForMatch(result.trackName) !== wantedTitle) {
      continue;
    }
    if (!artistMatches(wanted.artist, result.artistName)) {
      continue;
    }
    return result;
  }
  return null;
}
