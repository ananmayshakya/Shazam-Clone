import { describe, expect, it } from "vitest";
import { isRejectedResult, normalizeForMatch, pickBestMatch } from "../src/node/itunesMatch.js";
import type { ItunesSearchResult } from "../src/node/itunesManifest.js";

function result(overrides: Partial<ItunesSearchResult>): ItunesSearchResult {
  return {
    trackId: 1,
    trackName: "Song Title",
    artistName: "Some Artist",
    ...overrides,
  };
}

describe("normalizeForMatch", () => {
  it("lowercases and strips punctuation", () => {
    expect(normalizeForMatch("Hey Ya!")).toBe("hey ya");
  });

  it("strips bracketed suffixes", () => {
    expect(normalizeForMatch("Hey Ya (Remastered 2011)")).toBe("hey ya");
    expect(normalizeForMatch("Song Title [Live]")).toBe("song title");
  });
});

describe("isRejectedResult", () => {
  it("rejects karaoke and tribute versions", () => {
    expect(isRejectedResult(result({ trackName: "Hey Ya! (Karaoke Version)" }))).toBe(true);
    expect(isRejectedResult(result({ collectionName: "Made Popular By OutKast" }))).toBe(true);
  });

  it("does not reject a normal title", () => {
    expect(isRejectedResult(result({ trackName: "Hey Ya!" }))).toBe(false);
  });
});

describe("pickBestMatch", () => {
  it("matches on normalized title and artist", () => {
    const results = [result({ trackId: 42, trackName: "Hey Ya!", artistName: "OutKast" })];
    const match = pickBestMatch({ artist: "OutKast", title: "Hey Ya!" }, results);
    expect(match?.trackId).toBe(42);
  });

  it("accepts a featured-artist credit as a superset match", () => {
    const results = [
      result({ trackId: 7, trackName: "Despacito", artistName: "Luis Fonsi & Daddy Yankee" }),
    ];
    const match = pickBestMatch({ artist: "Luis Fonsi", title: "Despacito" }, results);
    expect(match?.trackId).toBe(7);
  });

  it("refuses a same-title cover by an unrelated artist", () => {
    const results = [result({ trackId: 99, trackName: "Hey Ya!", artistName: "Some Cover Band" })];
    const match = pickBestMatch({ artist: "OutKast", title: "Hey Ya!" }, results);
    expect(match).toBeNull();
  });

  it("skips rejected results even if title/artist match", () => {
    const results = [
      result({ trackId: 5, trackName: "Hey Ya! (Karaoke Version)", artistName: "OutKast" }),
    ];
    const match = pickBestMatch({ artist: "OutKast", title: "Hey Ya!" }, results);
    expect(match).toBeNull();
  });

  it("returns null when there are no results", () => {
    expect(pickBestMatch({ artist: "OutKast", title: "Hey Ya!" }, [])).toBeNull();
  });
});
