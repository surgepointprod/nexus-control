import { describe, it, expect } from "vitest";
import { resolveName, suggest, planTakes, parseClipboard, fillDown, pasteEntries, reverseName, parseConfigCell, NameState } from "../web/src/routing.js";

const P = (port: number) => ({ t: "p" as const, port });
const st: NameState = { levels: ["V", "A1", "A2"], size: { sources: 64, dests: 32 },
  vsources: [
    { id: 1, name: "CAM 1", levels: { 0: P(0), 1: P(0), 2: P(0) } }, { id: 2, name: "CAM 2", levels: { 0: P(1), 1: P(1) } },
    { id: 3, name: "VT 1", levels: { 0: P(2) } }, { id: 4, name: "MIC 1", levels: { 1: P(9) } },
    { id: 8, name: "MIC 4", levels: { 1: P(3) } },
    { id: 7, name: "PGM", kind: "virtual", levels: { 0: { t: "v" as const, id: 2 }, 1: { t: "v" as const, id: 8 }, 2: { t: "v" as const, id: 4, level: 1 } } }],
  vdests: [{ id: 10, name: "MON 1", levels: { 0: 0, 1: 0, 2: 0 } }, { id: 11, name: "REC", levels: { 0: 4, 1: 4 } }] };

describe("grid name resolution", () => {
  it("resolves virtual source names only (case/space-insensitive, optional @)", () => {
    expect(resolveName(" cam  2 ", st)).toMatchObject({ ok: true, target: { t: "v", id: 2 } });
    expect(resolveName("@PGM", st)).toMatchObject({ ok: true, target: { t: "v", id: 7 } });
    expect((resolveName("3", st) as any).error).toMatch(/Ultrix number.*Sources/);
  });
  it("gives a clear error with suggestions for invalid names", () => {
    const r = resolveName("CAM 9", st); expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/unknown source "CAM 9".*did you mean CAM 1, CAM 2/);
  });
  it("type-ahead ranks prefix before substring", () => {
    expect(suggest("ca", st).map((s) => s.label)).toEqual(["CAM 1", "CAM 2"]);
    expect(suggest("1", st).map((s) => s.label)).toEqual(["CAM 1", "VT 1", "MIC 1"]);
    expect(suggest("p", st)[0]).toMatchObject({ label: "PGM", kind: "vs" });
    expect(suggest("cam", st)[0]).toMatchObject({ label: "CAM 1", kind: "src" });
  });
  it("maps tally back to virtual names; direct mapping preferred, VS→VS next, else #n unmapped", () => {
    expect(reverseName(st, 0, 1)).toMatchObject({ name: "CAM 2", unmapped: false });
    expect(reverseName(st, 1, 3)).toMatchObject({ name: "MIC 4" }); // the logical source, not the virtual that uses it
    expect(reverseName(st, 2, 9)).toMatchObject({ name: "PGM" }); // reachable only via PGM's MIC 1.A1 override
    expect(reverseName(st, 2, 1)).toEqual({ name: "#2", unmapped: true });
    expect(reverseName(st, 0, -1).name).toBe("—");
  });
  it("validates configuration cells", () => {
    expect(parseConfigCell("sources", "12", st)).toEqual({ ok: true, value: "12" });
    expect((parseConfigCell("sources", "cam 1", st) as any).error).toMatch(/Virtual Sources/);
    expect(parseConfigCell("virtuals", "cam 1", st, 7)).toEqual({ ok: true, value: "CAM 1" });
    expect(parseConfigCell("virtuals", "mic 1.a1", st, 7)).toEqual({ ok: true, value: "MIC 1.A1" });
    expect((parseConfigCell("virtuals", "12", st, 7) as any).error).toMatch(/source name/);
    expect((parseConfigCell("virtuals", "CAM 9", st, 7) as any).error).toMatch(/unknown source/);
    expect((parseConfigCell("virtuals", "PGM", st, 7) as any).error).toMatch(/itself/);
    expect((parseConfigCell("dests", "33", st) as any).error).toMatch(/out of range \(1–32\)/);
    expect((parseConfigCell("dests", "MON", st) as any).error).toMatch(/not a destination number/);
  });
});

describe("batching entries into takes", () => {
  it("merges levels of the same VD+VS; the all-levels column takes the VS on all levels", () => {
    const r = planTakes([{ dest: 10, col: 0, text: "CAM 1" }, { dest: 10, col: 2, text: "cam 1" }, { dest: 11, col: "all", text: "PGM" }], st);
    expect(r).toEqual({ ok: true, takes: [{ vdest: 10, vsource: 1, levels: [0, 2] }, { vdest: 11, vsource: 7 }] });
  });
  it("rejects the whole batch if any name is invalid or either side lacks that level", () => {
    const r = planTakes([{ dest: 10, col: 0, text: "CAM 1" }, { dest: 10, col: 0, text: "nope" }, { dest: 10, col: 2, text: "CAM 2" }, { dest: 11, col: 2, text: "CAM 1" }], st);
    expect(r.ok).toBe(false);
    expect((r as any).errors.map((e: any) => e.error)).toEqual([expect.stringMatching(/unknown/), "CAM 2 has no A2 source", "REC has no A2 destination"]);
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
