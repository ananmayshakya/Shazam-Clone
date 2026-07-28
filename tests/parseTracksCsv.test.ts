import { describe, expect, it } from "vitest";
import { parseTracksCsv } from "../src/node/parseTracksCsv.js";

function fixtureCsv(): string {
  const groupRow =
    ",album,artist,set,set,track,track,track,track\n";
  const fieldRow =
    ",title,name,split,subset,genre_top,license,subset,title\n";
  const idRow = "track_id,,,,,,,,\n";
  const dataRow =
    '2,Ignored,Kurt Vile,training,small,Rock,"Attribution 3.0",small,"Some, Title"\n';
  return groupRow + fieldRow + idRow + dataRow;
}

describe("parseTracksCsv", () => {
  it("joins the two-row header and reads a data row", () => {
    const [row] = parseTracksCsv(fixtureCsv());
    expect(row).toEqual({
      trackId: "2",
      title: "Some, Title",
      artistName: "Kurt Vile",
      genreTop: "Rock",
      license: "Attribution 3.0",
      subset: "small",
    });
  });

  it("throws if an expected column is absent", () => {
    const brokenCsv = "a,b\nc,d\ne,f\n1,2\n";
    expect(() => parseTracksCsv(brokenCsv)).toThrow(/missing expected column/);
  });
});
