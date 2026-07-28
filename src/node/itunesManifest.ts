export interface ItunesCatalogRecord {
  source: "itunes";
  trackId: string;
  title: string;
  artist: string;
  genre: string;
  collectionName: string;
  previewUrl: string;
  trackViewUrl: string;
  artworkUrl100: string;
  durationSeconds: number;
  sha256: string;
  fetchedAt: string;
}

// Raw shape of one hit from https://itunes.apple.com/search (fields we use;
// the API returns many more that we ignore).
export interface ItunesSearchResult {
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName?: string;
  previewUrl?: string;
  trackViewUrl?: string;
  artworkUrl100?: string;
  primaryGenreName?: string;
}

export interface ItunesSearchResponse {
  resultCount: number;
  results: ItunesSearchResult[];
}
