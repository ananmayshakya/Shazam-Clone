import { describe, expect, it } from "vitest";
import { parseCsv } from "../src/node/csv.js";

describe("parseCsv", () => {
  it("splits plain comma-separated rows", () => {
    expect(parseCsv("a,b,c\n1,2,3\n")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("keeps commas inside quoted fields", () => {
    expect(parseCsv('id,bio\n1,"hello, world"\n')).toEqual([
      ["id", "bio"],
      ["1", "hello, world"],
    ]);
  });

  it("unescapes doubled quotes inside quoted fields", () => {
    expect(parseCsv('id,note\n1,"she said ""hi"""\n')).toEqual([
      ["id", "note"],
      ["1", 'she said "hi"'],
    ]);
  });

  it("keeps newlines embedded inside quoted fields", () => {
    expect(parseCsv('id,note\n1,"line one\nline two"\n')).toEqual([
      ["id", "note"],
      ["1", "line one\nline two"],
    ]);
  });

  it("handles a trailing row with no final newline", () => {
    expect(parseCsv("a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("strips carriage returns from CRLF line endings", () => {
    expect(parseCsv("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
});
