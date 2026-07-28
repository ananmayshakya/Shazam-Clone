import { describe, expect, it } from "vitest";
import { hannWindow } from "../src/fingerprint/window.js";

describe("hannWindow", () => {
  it("tapers to zero at both edges and peaks at the centre", () => {
    const window = hannWindow(65);
    expect(window[0]).toBeCloseTo(0, 6);
    expect(window[64] as number).toBeCloseTo(0, 6);
    expect(window[32] as number).toBeCloseTo(1, 6);
  });

  it("returns the same cached array instance for repeated lengths", () => {
    const a = hannWindow(256);
    const b = hannWindow(256);
    expect(a).toBe(b);
  });

  it("produces a different window for a different length", () => {
    const a = hannWindow(128);
    const b = hannWindow(129);
    expect(a).not.toBe(b);
    expect(a.length).toBe(128);
    expect(b.length).toBe(129);
  });
});
