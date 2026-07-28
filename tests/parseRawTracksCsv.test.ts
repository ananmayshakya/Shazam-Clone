import { describe, expect, it } from "vitest";
import { parseTrackUrls } from "../src/node/parseRawTracksCsv.js";

describe("parseTrackUrls", () => {
  it("maps track_id to track_url", () => {
    const csv =
      "track_id,album_id,track_url\n2,1,http://freemusicarchive.org/music/AWOL/track/\n";
    const urls = parseTrackUrls(csv);
    expect(urls.get("2")).toBe("http://freemusicarchive.org/music/AWOL/track/");
  });

  it("throws if track_id or track_url column is missing", () => {
    expect(() => parseTrackUrls("a,b\n1,2\n")).toThrow(/missing track_id or track_url/);
  });
});
