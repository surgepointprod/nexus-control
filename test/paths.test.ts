// Tie-line path finding across routers (pure: fake routers with a tally table and lock list).
import { describe, it, expect } from "vitest";
import { SignalFlow, type PathRouter, type Tie } from "../src/routers/paths.js";

function fake(id: number, name: string, levels = ["V", "A1"], dests = 16) {
  const tally = new Map<string, number>(); const locks = new Set<number>();
  const r: PathRouter & { set(l: number, d: number, s: number): void; lock(d: number): void } = {
    id, name, levels, dests,
    tally: (l, d) => tally.get(`${l}:${d}`) ?? -1,
    held: (d) => (locks.has(d) ? "locked by bob" : null),
    set: (l, d, s) => { tally.set(`${l}:${d}`, s); },
    lock: (d) => { locks.add(d); },
  };
  return r;
}
let tid = 0;
const tie = (fromRouter: number, fromDest: number, toRouter: number, toSrc: number, levels = ["V"], name?: string): Tie => ({ id: ++tid, name: name ?? `T${tid}`, fromRouter, fromDest, toRouter, toSrc, levels });
const apply = (rs: Map<number, any>, hops: { router: number; level: number; dest: number; src: number; reuse: boolean }[]) => { for (const h of hops) if (!h.reuse) rs.get(h.router).set(h.level, h.dest, h.src); };

describe("signal flow path finding", () => {
  it("same router: one hop; direct tie: two hops", () => {
    const vh = fake(2, "VH"), at = fake(3, "ATEM"); const rs = new Map<number, any>([[2, vh], [3, at]]);
    const f = new SignalFlow(rs, [tie(2, 11, 3, 4)]);
    expect(f.findPath({ srcRouter: 2, srcPort: 0, name: "V", dstRouter: 2, dstDest: 5 })).toEqual([{ router: 2, level: 0, dest: 5, src: 0, reuse: false }]);
    const p = f.findPath({ srcRouter: 2, srcPort: 2, name: "V", dstRouter: 3, dstDest: 0 });
    expect(p.map((h) => [h.router, h.dest, h.src])).toEqual([[2, 11, 2], [3, 0, 4]]);
  });
  it("multi-hop through a middle router, shortest path wins", () => {
    const a = fake(1, "A"), b = fake(2, "B"), c = fake(3, "C"); const rs = new Map<number, any>([[1, a], [2, b], [3, c]]);
    const ties = [tie(1, 0, 2, 0), tie(2, 0, 3, 0), tie(1, 1, 3, 1)];
    const f = new SignalFlow(rs, ties);
    expect(f.findPath({ srcRouter: 1, srcPort: 7, name: "V", dstRouter: 3, dstDest: 9 }).map((h) => h.router)).toEqual([1, 3]);
    const f2 = new SignalFlow(rs, ties.slice(0, 2));
    const p = f2.findPath({ srcRouter: 1, srcPort: 7, name: "V", dstRouter: 3, dstDest: 9 });
    expect(p.map((h) => [h.router, h.dest, h.src, h.tie ?? null])).toEqual([[1, 0, 7, ties[0].id], [2, 0, 0, ties[1].id], [3, 9, 0, null]]);
  });
  it("reuses a tie already carrying the source, picks a free tie otherwise, and reports exhaustion", () => {
    const a = fake(1, "A"), b = fake(2, "B"); const rs = new Map<number, any>([[1, a], [2, b]]);
    const t1 = tie(1, 10, 2, 0), t2 = tie(1, 11, 2, 1); const f = new SignalFlow(rs, [t1, t2]);
    // source 3 to B dest 0 → uses a tie; apply
    let p = f.findPath({ srcRouter: 1, srcPort: 3, name: "V", dstRouter: 2, dstDest: 0 }); apply(rs, p);
    expect(p[0].tie).toBe(t1.id);
    // same source to B dest 1 → reuse t1 (no new hop on A)
    p = f.findPath({ srcRouter: 1, srcPort: 3, name: "V", dstRouter: 2, dstDest: 1 }); apply(rs, p);
    expect(p[0]).toMatchObject({ tie: t1.id, reuse: true });
    // another source → t1 is busy (two users), so the free t2
    p = f.findPath({ srcRouter: 1, srcPort: 4, name: "V", dstRouter: 2, dstDest: 2 }); apply(rs, p);
    expect(p[0]).toMatchObject({ tie: t2.id, reuse: false });
    // a third source: both ties on air → no free path
    expect(() => f.findPath({ srcRouter: 1, srcPort: 5, name: "V", dstRouter: 2, dstDest: 3 })).toThrow(/no free tie line path.*T\d+ busy/);
    // re-routing the only user of t2 to something else may take t2 over (its user is the destination being routed)
    p = f.findPath({ srcRouter: 1, srcPort: 5, name: "V", dstRouter: 2, dstDest: 2 });
    expect(p[0]).toMatchObject({ tie: t2.id, reuse: false });
  });
  it("respects locks on the sending destination of a tie", () => {
    const a = fake(1, "A"), b = fake(2, "B"); const rs = new Map<number, any>([[1, a], [2, b]]);
    const t1 = tie(1, 10, 2, 0), t2 = tie(1, 11, 2, 1); const f = new SignalFlow(rs, [t1, t2]);
    a.lock(10);
    expect(f.findPath({ srcRouter: 1, srcPort: 3, name: "V", dstRouter: 2, dstDest: 0 })[0].tie).toBe(t2.id);
    a.lock(11);
    expect(() => f.findPath({ srcRouter: 1, srcPort: 3, name: "V", dstRouter: 2, dstDest: 0 })).toThrow(/locked by bob/);
    // a locked tie already carrying the source is still usable
    a.set(0, 10, 3);
    expect(f.findPath({ srcRouter: 1, srcPort: 3, name: "V", dstRouter: 2, dstDest: 0 })[0]).toMatchObject({ tie: t1.id, reuse: true });
  });
  it("levels are matched by name; origin follows ties upstream", () => {
    const at = fake(3, "ATEM", ["V", "A1", "A2"]), ux = fake(1, "Ultrix", ["V", "A1", "A2", "A3"]); const rs = new Map<number, any>([[1, ux], [3, at]]);
    const t = tie(3, 2, 1, 39, ["V", "A1", "A2"]); const f = new SignalFlow(rs, [t]);
    expect(f.findPath({ srcRouter: 3, srcPort: 5, name: "A2", dstRouter: 1, dstDest: 0 }).map((h) => h.level)).toEqual([2, 2]);
    expect(() => f.findPath({ srcRouter: 3, srcPort: 5, name: "A3", dstRouter: 1, dstDest: 0 })).toThrow(/ATEM has no level A3/);
    at.set(0, 2, 5);
    expect(f.origin(1, "V", 39)).toEqual({ router: 3, port: 5, ties: [t.id] });
    expect(f.origin(1, "A1", 39)).toEqual({ router: 3, port: -1, ties: [t.id] });
  });
  it("an unmapped output showing the tie source does not make the tie busy; one feeding another tie does", () => {
    const a = fake(1, "A"), b = fake(2, "B"), c = fake(3, "C"); const rs = new Map<number, any>([[1, a], [2, b], [3, c]]);
    (b as any).mapped = (_l: number, d: number) => d < 4;
    const t1 = tie(1, 0, 2, 7), t2 = tie(2, 9, 3, 0); const f = new SignalFlow(rs, [t1, t2]);
    a.set(0, 0, 1); b.set(0, 15, 7); // unmapped B output 16 shows the tie source
    expect(f.findPath({ srcRouter: 1, srcPort: 2, name: "V", dstRouter: 2, dstDest: 0 })[0]).toMatchObject({ tie: t1.id, reuse: false });
    b.set(0, 9, 7); // B output 10 feeds tie t2 onwards
    expect(() => f.findPath({ srcRouter: 1, srcPort: 2, name: "V", dstRouter: 2, dstDest: 0 })).toThrow(/busy/);
  });
  it("no path when no tie carries the level", () => {
    const a = fake(1, "A"), b = fake(2, "B"); const f = new SignalFlow(new Map<number, any>([[1, a], [2, b]]), [tie(1, 0, 2, 0, ["V"])]);
    expect(() => f.findPath({ srcRouter: 1, srcPort: 0, name: "A1", dstRouter: 2, dstDest: 0 })).toThrow(/no tie lines carry this level/);
  });
});
