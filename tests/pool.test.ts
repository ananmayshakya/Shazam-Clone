import { describe, expect, it } from "vitest";
import { runPool } from "../src/node/pool.js";

describe("runPool", () => {
  it("runs every item and preserves result order", async () => {
    const results = await runPool([1, 2, 3, 4, 5], 2, async (n) => n * 10);
    expect(results).toEqual([10, 20, 30, 40, 50]);
  });

  it("never exceeds the concurrency limit", async () => {
    let active = 0;
    let maxActive = 0;
    await runPool(Array.from({ length: 20 }, (_, i) => i), 3, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 1));
      active -= 1;
    });
    expect(maxActive).toBeLessThanOrEqual(3);
  });
});
