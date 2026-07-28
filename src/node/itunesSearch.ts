import type { ItunesSearchResponse } from "./itunesManifest.js";

const SEARCH_ENDPOINT = "https://itunes.apple.com/search";

// Thrown for HTTP 403/429 specifically, so callers can distinguish
// rate-limiting from a genuine failure and back off instead of giving up.
export class ItunesRateLimitError extends Error {
  constructor(public readonly status: number) {
    super(`iTunes Search API returned ${String(status)}`);
    this.name = "ItunesRateLimitError";
  }
}

export async function searchItunes(term: string): Promise<ItunesSearchResponse> {
  const url = new URL(SEARCH_ENDPOINT);
  url.searchParams.set("term", term);
  url.searchParams.set("media", "music");
  url.searchParams.set("entity", "song");
  url.searchParams.set("limit", "5");
  url.searchParams.set("country", "US");

  const response = await fetch(url);
  if (response.status === 403 || response.status === 429) {
    throw new ItunesRateLimitError(response.status);
  }
  if (!response.ok) {
    throw new Error(`iTunes Search API request failed: ${String(response.status)} ${response.statusText}`);
  }
  return (await response.json()) as ItunesSearchResponse;
}
