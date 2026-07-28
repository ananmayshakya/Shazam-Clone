import { describe, expect, it } from "vitest";
import { fmaRelativePath } from "../src/node/fmaManifest.js";

describe("fmaRelativePath", () => {
  it("pads to 6 digits and nests under the first 3", () => {
    expect(fmaRelativePath("2")).toBe("000/000002.mp3");
    expect(fmaRelativePath("140")).toBe("000/000140.mp3");
    expect(fmaRelativePath("123456")).toBe("123/123456.mp3");
  });
});
