import { describe, expect, it } from "vitest";
import { packRecordWord, unpackRecordWord } from "../src/fingerprint/record.js";

describe("packRecordWord / unpackRecordWord", () => {
  it("round-trips arbitrary in-range values", () => {
    const cases: Array<[number, number]> = [
      [0, 0],
      [1, 1],
      [1_048_575, 4095],
      [42, 1000],
      [999_999, 17],
    ];
    for (const [trackId, frameOffset] of cases) {
      const word = packRecordWord(trackId, frameOffset);
      expect(unpackRecordWord(word)).toEqual({ trackId, frameOffset });
    }
  });

  it("throws when trackId exceeds 20 bits", () => {
    expect(() => packRecordWord(1_048_576, 0)).toThrow();
  });

  it("throws when frameOffset exceeds 12 bits", () => {
    expect(() => packRecordWord(0, 4096)).toThrow();
  });

  it("throws on negative components", () => {
    expect(() => packRecordWord(-1, 0)).toThrow();
    expect(() => packRecordWord(0, -1)).toThrow();
  });
});
