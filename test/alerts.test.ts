import { describe, it, expect } from "vitest";
import { levelRanges } from "../src/engine/alerts.js";
const N = ["V", ...Array.from({ length: 16 }, (_, i) => `A${i + 1}`)];
describe("levelRanges", () => {
  it("collapses consecutive levels, never across V/A", () => {
    expect(levelRanges([0, 1, 2, 3], N)).toBe("V, A1–A3");
    expect(levelRanges([1, 2, 5, 7, 8, 9], N)).toBe("A1, A2, A5, A7–A9");
    expect(levelRanges([16, 0, 0], N)).toBe("V, A16");
  });
});
