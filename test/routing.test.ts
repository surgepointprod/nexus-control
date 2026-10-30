import { describe, it, expect } from "vitest";
import { resolveName, suggest, planTakes, parseClipboard, fillDown, pasteEntries } from "../web/src/routing.js";

const st = { levels: ["V", "A1", "A2"], names: { sources: ["CAM 1", "CAM 2", "VT 1", "MIC 1"] },
  vsources: [{ id: 7, name: "PGM", levels: { 0: { t: "p" as const, port: 0 }, 1: { t: "p" as const, port: 3 } } }] };

describe("grid name resolution", () => {
  it("resolves physical names (case/space-insensitive), numbers, and virtual sources", () => {
    expect(resolveName(" cam  2 ", st)).toMatchObject({ ok: true, target: { t: "p", port: 1 } });
    expect(resolveName("3", st)).toMatchObject({ ok: true, target: { t: "p", port: 2 } });
    expect(resolveName("pgm", st)).toMatchObject({ ok: true, target: { t: "v", id: 7 } });
    expect(resolveName("@PGM", st)).toMatchObject({ ok: true, target: { t: "v", id: 7 } });
  });
  it("gives a clear error with suggestions for invalid names", () => {
    const r = resolveName("CAM 9", st); expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/unknown source "CAM 9".*did you mean CAM 1, CAM 2/);
    expect((resolveName("99", st) as any).error).toMatch(/out of range/);
  });
  it("type-ahead ranks prefix before substring, includes virtual sources", () => {
    expect(suggest("ca", st).map((s) => s.label)).toEqual(["CAM 1", "CAM 2"]);
    expect(suggest("1", st).map((s) => s.label)).toEqual(["CAM 1", "VT 1", "MIC 1"]);
    expect(suggest("p", st)[0]).toMatchObject({ label: "PGM", kind: "vs" });
  });
});

describe("batching entries into takes", () => {
  it("merges levels of the same dest+source; all-levels column takes the VS on all its levels", () => {
    const r = planTakes([{ dest: 0, col: 0, text: "CAM 1" }, { dest: 0, col: 2, text: "cam 1" }, { dest: 1, col: "all", text: "PGM" }], st);
    expect(r).toEqual({ ok: true, takes: [{ dest: 0, source: { t: "p", port: 0 }, levels: [0, 2] }, { dest: 1, source: { t: "v", id: 7 } }] });
  });
  it("rejects the whole batch if any name is invalid, or a VS lacks that level", () => {
    const r = planTakes([{ dest: 0, col: 0, text: "CAM 1" }, { dest: 1, col: 0, text: "nope" }, { dest: 2, col: 2, text: "PGM" }], st);
    expect(r.ok).toBe(false); expect((r as any).errors.map((e: any) => e.error)).toEqual([expect.stringMatching(/unknown/), "PGM has no A2 level mapped"]);
  });
  it("paste and fill-down", () => {
    expect(parseClipboard("A\tB\r\nC\tD\n")).toEqual([["A", "B"], ["C", "D"]]);
    const rect = { dests: [3, 4, 5], cols: [0, 1] as any };
    expect(pasteEntries([["X"]], rect, [3, 4, 5], [0, 1])).toHaveLength(6);
    expect(pasteEntries([["A", "B"], ["C", "D"]], { dests: [4], cols: [1] }, [3, 4, 5], ["all", 0, 1, 2])).toEqual([
      { dest: 4, col: 1, text: "A" }, { dest: 4, col: 2, text: "B" }, { dest: 5, col: 1, text: "C" }, { dest: 5, col: 2, text: "D" }]);
    expect(fillDown(rect, (d, c) => `${d}/${c}`)).toEqual([
      { dest: 4, col: 0, text: "3/0" }, { dest: 5, col: 0, text: "3/0" }, { dest: 4, col: 1, text: "3/1" }, { dest: 5, col: 1, text: "3/1" }]);
  });
});
