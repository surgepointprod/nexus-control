import { describe, it, expect, beforeEach } from "vitest";
import { Engine } from "../src/engine/engine.js";
import { Store } from "../src/engine/store.js";
import { importCsv, toCsv, parseCsv } from "../src/engine/csv.js";

class FakeRouter { sent: [number, number, number][] = []; engine?: Engine; auto = true;
  async connectXpt(l: number, d: number, s: number) { this.sent.push([l, d, s]); if (this.auto) queueMicrotask(() => this.engine!.onConnected(l, d, s)); } }

let r: FakeRouter, e: Engine, store: Store;
beforeEach(async () => {
  store = await Store.open(); r = new FakeRouter();
  e = new Engine(store, r, { sources: 32, dests: 32, levels: 17 }); r.engine = e; e.alertWindowMs = 2;
});
const tick = () => new Promise((res) => setTimeout(res, 5));

describe("engine", () => {
  it("has V + A1..A16 levels", () => { expect(e.levels).toHaveLength(17); expect(e.levels[0]).toBe("V"); expect(e.levels[16]).toBe("A16"); });

  it("takes a physical source on chosen levels and confirms", async () => {
    const res = e.take(3, { t: "p", port: 7 }, [0, 1], "u");
    expect(res.routed).toHaveLength(2); expect(e.pending.size).toBe(2);
    await tick(); expect(e.pending.size).toBe(0); expect(e.tally[0][3]).toBe(7);
  });

  it("virtual source take subscribes; repoint reroutes subscribers (diff only)", async () => {
    const cam = e.createVSource("CAM1", { 0: { t: "p", port: 1 }, 1: { t: "p", port: 2 } });
    e.take(5, { t: "v", id: cam.id }, undefined, "u"); e.take(6, { t: "v", id: cam.id }, [0], "u"); await tick();
    expect(e.subs.get("5:0")).toBe(cam.id); expect(e.subs.get("5:1")).toBe(cam.id); expect(e.subs.has("6:1")).toBe(false);
    r.sent = [];
    const out = e.repoint(cam.id, 0, { t: "p", port: 9 });
    expect(out.rerouted.map((x) => x.dest).sort()).toEqual([5, 6]);
    expect(r.sent).toEqual([[0, 5, 9], [0, 6, 9]]);
    await tick(); expect(e.tally[0][5]).toBe(9);
    r.sent = []; e.repoint(cam.id, 0, { t: "p", port: 9 }); expect(r.sent).toEqual([]);
  });

  it("nested virtual sources resolve and propagate repoints", async () => {
    const s0 = e.createVSource("S", { 0: { t: "p", port: 1 } });
    const a = e.createVSource("A", { 0: { t: "v", id: s0.id } });
    const b = e.createVSource("B", { 0: { t: "v", id: a.id } });
    expect(e.resolve(b.id, 0)).toBe(1);
    e.take(2, { t: "v", id: b.id }, [0], "u"); await tick(); r.sent = [];
    e.repoint(s0.id, 0, { t: "p", port: 4 });
    expect(r.sent).toEqual([[0, 2, 4]]);
  });

  it("take of a physical source breaks the subscription on those levels only", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 }, 1: { t: "p", port: 1 } });
    e.take(1, { t: "v", id: v.id }, undefined, "u"); await tick();
    e.take(1, { t: "p", port: 3 }, [0], "u");
    expect(e.subs.has("1:0")).toBe(false); expect(e.subs.get("1:1")).toBe(v.id);
  });

  it("All-levels takeV overwrites breakaways (physical, other VS, diverged, same source) and resends every level", async () => {
    const all = Object.fromEntries(e.levels.map((_, l) => [l, { t: "p" as const, port: 10 }]));
    const cam = e.createVSource("CAMX", all), other = e.createVSource("OTHER", { 3: { t: "p", port: 20 } });
    const d = e.createVDest("DX", Object.fromEntries(e.levels.map((_, l) => [l, 30])));
    e.takeV(d.id, cam.id, undefined, "u"); await tick();
    e.take(30, { t: "p", port: 7 }, [0], "u"); e.takeV(d.id, other.id, [3], "u"); await tick();
    e.onConnected(5, 30, 9); // out-of-band change → diverged
    r.sent = [];
    const res = e.takeV(d.id, cam.id, undefined, "u");
    expect(res.routed).toHaveLength(17); expect(r.sent).toHaveLength(17); // unconditional, even levels already on port 10
    await tick();
    for (let l = 0; l < 17; l++) { expect(e.tally[l][30]).toBe(10); expect(e.subs.get(`30:${l}`)).toBe(cam.id); }
    expect(e.diverged.size).toBe(0);
  });

  it("detects cycles and depth limit", () => {
    const s0 = e.createVSource("S", { 0: { t: "p", port: 1 } });
    const a = e.createVSource("A", { 0: { t: "v", id: s0.id } });
    const b = e.createVSource("B", { 0: { t: "v", id: a.id } });
    expect(() => e.repoint(a.id, 0, { t: "v", id: b.id })).toThrow(/cycle/);
    expect(() => e.repoint(a.id, 0, { t: "v", id: a.id })).toThrow(/cycle/);
    let prev = a.id; for (let i = 0; i < 6; i++) prev = e.createVSource("C" + i, { 0: { t: "v", id: prev } }).id;
    const deep = e.createVSource("D", {}, "system", "virtual");
    expect(() => e.repoint(deep.id, 0, { t: "v", id: prev })).toThrow(/deeper/);
  });

  it("locks block everyone, protects block other owners; repoint reports held", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 } });
    const d1 = e.createVDest("D1", { 0: 1 }), d2 = e.createVDest("D2", { 0: 2 }), other = e.createVSource("O", { 0: { t: "p", port: 5 } });
    e.takeV(d1.id, v.id, undefined, "alice"); e.takeV(d2.id, v.id, undefined, "alice"); await tick();
    e.setLock(d1.id, "lock", "alice"); e.setLock(d2.id, "protect", "alice");
    expect(e.takeV(d1.id, other.id, undefined, "alice").held).toHaveLength(1);
    expect(e.takeV(d2.id, other.id, undefined, "bob").held[0].reason).toMatch(/protected/);
    expect(e.takeV(d2.id, other.id, undefined, "alice").routed).toHaveLength(1); await tick();
    e.takeV(d2.id, v.id, undefined, "alice"); await tick();
    const out = e.repoint(v.id, 0, { t: "p", port: 8 }, "bob");
    expect(out.held.map((h) => h.dest).sort()).toEqual([1, 2]);
    expect(() => e.setLock(d1.id, "lock", "bob")).toThrow();
  });

  it("flags external-change divergence (policy flag) and supports reassert/release", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 } });
    e.take(4, { t: "v", id: v.id }, [0], "u"); await tick();
    const alerts: any[] = []; e.on("change", (c) => c.type === "alert" && alerts.push(c));
    e.onConnected(0, 4, 12); await tick();
    expect(e.diverged.has("4:0")).toBe(true); expect(e.subs.get("4:0")).toBe(v.id); expect(alerts).toHaveLength(1);
    e.resolveDivergence(4, 0, "reassert", "u"); await tick();
    expect(e.diverged.has("4:0")).toBe(false); expect(e.tally[0][4]).toBe(1);
    e.onConnected(0, 4, 13); e.resolveDivergence(4, 0, "release", "u"); expect(e.subs.has("4:0")).toBe(false);
  });

  it("follow policy drops the subscription on external change; dump resync flags divergence", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 } });
    e.take(4, { t: "v", id: v.id }, [0], "u"); e.take(5, { t: "v", id: v.id }, [0], "u"); await tick();
    e.onDump(0, 0, Array.from({ length: 32 }, (_, i) => (i === 5 ? 20 : i === 4 ? 1 : 0)));
    expect(e.diverged.has("5:0")).toBe(true); expect(e.diverged.has("4:0")).toBe(false);
    e.setPolicy("follow"); e.onConnected(0, 4, 3); expect(e.subs.has("4:0")).toBe(false);
  });

  it("raises an alert when a route is not confirmed in time", async () => {
    r.auto = false; e.confirmTimeoutMs = 20;
    const alerts: any[] = []; e.on("change", (c) => c.type === "alert" && alerts.push(c));
    e.take(0, { t: "p", port: 1 }, [0], "u");
    await new Promise((res) => setTimeout(res, 40));
    expect(alerts[0].message).toMatch(/not confirmed/);
  });

  it("persists vsources, subscriptions, locks and divergence to SQLite", async () => {
    const v = e.createVSource("PERSIST", { 0: { t: "p", port: 3 }, 2: { t: "p", port: 4 } });
    const vd = e.createVDest("MON 7", { 0: 7, 2: 7 });
    e.takeV(vd.id, v.id, undefined, "u"); e.setLock(vd.id, "protect", "u"); await tick();
    e.onConnected(2, 7, 9);
    const e2 = new Engine(store, r, { sources: 32, dests: 32, levels: 17 });
    expect(e2.vsources.get(v.id)?.levels[2]).toEqual({ t: "p", port: 4 });
    expect(e2.subs.get("7:0")).toBe(v.id); expect(e2.locks.get(vd.id)?.mode).toBe("protect"); expect(e2.vdests.get(vd.id)?.levels).toEqual({ 0: 7, 2: 7 }); expect(e2.diverged.has("7:2")).toBe(true);
    expect(e2.createVSource("NEXT").id).toBeGreaterThan(v.id);
  });
});

describe("virtual sources × virtual destinations", () => {
  it("maps each level through both mappings, skipping and reporting levels missing on either side", async () => {
    const cam = e.createVSource("CAM 1", { 0: { t: "p", port: 10 }, 1: { t: "p", port: 11 }, 2: { t: "p", port: 12 } });
    const mon = e.createVDest("MON A", { 0: 20, 1: 21, 3: 23 });
    const res = e.takeV(mon.id, cam.id, undefined, "u"); await tick();
    expect(res.routed).toEqual([{ level: 0, dest: 20, src: 10 }, { level: 1, dest: 21, src: 11 }]);
    expect(res.skipped.map((x) => x.reason)).toEqual(["MON A has no A2 destination", "CAM 1 has no A3 source"]);
    expect(e.tally[0][20]).toBe(10); expect(e.tally[1][21]).toBe(11);
    expect(e.subs.get("20:0")).toBe(cam.id); expect(e.subs.get("21:1")).toBe(cam.id);
    expect(e.takeV(mon.id, cam.id, [2], "u").skipped).toHaveLength(1);
  });

  it("a virtual source pointing at another virtual source still subscribes and follows repoints", async () => {
    const cam = e.createVSource("CAM", { 0: { t: "p", port: 1 } });
    const pgm = e.createVSource("PGM", { 0: { t: "v", id: cam.id } });
    const mon = e.createVDest("MON", { 0: 4 });
    e.takeV(mon.id, pgm.id, undefined, "u"); await tick(); expect(e.tally[0][4]).toBe(1);
    e.repoint(cam.id, 0, { t: "p", port: 2 }); await tick(); expect(e.tally[0][4]).toBe(2);
  });

  it("router size is configured (not discovered); out-of-range tallies are counted and alerted", async () => {
    const alerts: any[] = []; e.on("change", (c) => c.type === "alert" && alerts.push(c));
    e.onConnected(0, 40, 3); e.onDump(1, 30, [1, 2, 3]);
    expect(e.outOfRange.dests).toBe(2); expect(e.outOfRange.maxDest).toBe(40); expect(alerts).toHaveLength(1);
    e.setSize({ sources: 128, dests: 64 }); expect(e.tally[0]).toHaveLength(64);
    e.onConnected(0, 40, 100); expect(e.tally[0][40]).toBe(100);
    const vd = e.createVDest("X", { 0: 60 }); expect(() => e.setSize({ sources: 128, dests: 32 })).toThrow(/beyond 32/);
    const e2 = new Engine(store, r, { sources: 8, dests: 8, levels: 17 }); expect(e2.size.dests).toBe(64); expect(e2.vdests.get(vd.id)).toBeTruthy();
  });

  it("fillGaps interrogates mapped crosspoints the tally dump did not report", async () => {
    const asked: string[] = []; (r as any).interrogate = async (l: number, d: number) => { asked.push(`${l}:${d}`); };
    e.createVDest("A", { 0: 3, 1: 3 }); e.createVDest("B", { 0: 5 });
    e.onDump(0, 0, Array(4).fill(0)); // dest 0..3 known on V only
    asked.length = 0; expect(await e.fillGaps()).toBe(2); expect(asked.sort()).toEqual(["0:5", "1:3"]);
  });

  it("CSV import upserts by name, validates all-or-nothing, and round-trips through export", () => {
    const bad = importCsv(e, "sources", "name,V,A1\nCAM 1,1,PGM\nCAM 2,99,\n");
    expect(bad.ok).toBe(false); expect((bad as any).errors.join("|")).toMatch(/not an Ultrix source number.*out of range/);
    expect(e.vsources.size).toBe(0);
    expect((importCsv(e, "sources", "name,V,A1\nCAM 1,1,2\n") as any).errors.join()).toMatch(/one Ultrix ID per source.*Virtual/);
    const ok = importCsv(e, "sources", 'name,ultrix_id,levels\n"CAM, 1",1,V\nMIC3,5,A1-A2\n');
    expect(ok).toMatchObject({ ok: true, created: 2 });
    expect(importCsv(e, "sources", "name,V,A1\nMIC3 B,7,7\n")).toMatchObject({ ok: true, created: 1 }); // legacy layout, single number
    expect(importCsv(e, "sources", "name,ultrix_id,levels\nX,3,A99\n").ok).toBe(false);
    expect(importCsv(e, "virtuals", "name,V,A1\nPGM,12,MIC3\n").ok).toBe(false); // numbers not allowed in virtuals
    expect((importCsv(e, "virtuals", "name,V\nMIC3,CAM\n") as any).errors.join()).toMatch(/already used/);
    const okv = importCsv(e, "virtuals", 'name,V,A1,A2\nPGM,"CAM, 1",MIC3.A2,MIC3\n');
    expect(okv).toMatchObject({ ok: true, created: 1 });
    const pgm = [...e.vsources.values()].find((v) => v.name === "PGM")!;
    expect(pgm.kind).toBe("virtual"); expect(e.resolve(pgm.id, 0)).toBe(0); expect(e.resolve(pgm.id, 1)).toBe(4); expect(e.resolve(pgm.id, 2)).toBe(4);
    expect(parseCsv(toCsv(e, "sources"))).toEqual([["name", "ultrix_id", "levels", "umd_name"], ["CAM, 1", "1", "V", ""], ["MIC3", "5", "A1, A2", ""], ["MIC3 B", "7", "V, A1", ""]]);
    expect(parseCsv(toCsv(e, "virtuals"))[1]).toEqual(["PGM", "CAM, 1", "MIC3.A2", "MIC3", ...Array(14).fill(""), ""]);
    expect(toCsv(e, "sources")).not.toMatch(/PGM/);
    expect(importCsv(e, "dests", "name\tultrix_id\tlevels\nMON 1\t3\tV, A1\nMON 2\t5\t\n")).toMatchObject({ ok: true, created: 2 });
    expect(importCsv(e, "dests", "name,ultrix_id,levels\nMON 1,7,V\n")).toMatchObject({ ok: true, created: 0, updated: 1 });
    expect([...e.vdests.values()][0].levels).toEqual({ 0: 6 });
    expect(Object.keys([...e.vdests.values()][1].levels)).toHaveLength(17);
    expect(importCsv(e, "dests", "name,ultrix_id\nMON 1,abc\n").ok).toBe(false);
    expect(importCsv(e, "dests", "name,V,A1\nMON 3,1,2\n").ok).toBe(false);
  });

  it("migrates a v1 database: physical dests/sources become 1:1 virtual entries, locks move to the virtual dest", async () => {
    const s1 = await Store.open();
    s1.run("INSERT INTO virtual_source (id, name) VALUES (1,'CAM1')"); s1.run("INSERT INTO vsource_level (vs_id, level, kind, ref) VALUES (1,0,'p',2)");
    s1.run("INSERT INTO subscription VALUES (3,0,1,'ok')"); s1.run("INSERT INTO lock VALUES (3,'lock','bob')");
    const m = new Engine(s1, r, { sources: 4, dests: 5, levels: 17 });
    expect([...m.vdests.values()].map((v) => v.name)).toEqual(["DST 001", "DST 002", "DST 003", "DST 004", "DST 005"]);
    expect(m.vdests.get(4)!.levels[16]).toBe(3);
    expect([...m.vsources.values()].map((v) => v.name)).toEqual(["CAM1", "SRC 001", "SRC 002", "SRC 003", "SRC 004"]);
    expect(m.locks.get(4)).toEqual({ mode: "lock", owner: "bob" }); expect(m.subs.get("3:0")).toBe(1);
    const again = new Engine(s1, r, { sources: 4, dests: 5, levels: 17 }); expect(again.vdests.size).toBe(5);
    const fresh = new Engine(await Store.open(), r, { sources: 4, dests: 5, levels: 17 }); expect(fresh.vdests.size + fresh.vsources.size).toBe(0);
  });

  it("migrates v2 virtual sources: all-number → Source, references/mixed → Virtual Source", async () => {
    const s2 = await Store.open();
    s2.run("INSERT INTO setting VALUES ('schema_version','2')");
    s2.run("INSERT INTO virtual_source (id, name) VALUES (1,'CAM1'),(2,'MIC3'),(3,'PGM'),(4,'MIX')");
    s2.run("INSERT INTO vsource_level (vs_id, level, kind, ref) VALUES (1,0,'p',0),(1,1,'p',1),(2,1,'p',3),(3,0,'v',1),(3,1,'v',2),(4,0,'p',0),(4,1,'p',9),(4,2,'v',2)");
    const m = new Engine(s2, r, { sources: 16, dests: 4, levels: 17 });
    const by = (n: string) => [...m.vsources.values()].find((v) => v.name === n)!;
    expect(by("CAM1").kind).toBe("source"); expect(by("MIC3").kind).toBe("source"); expect(by("PGM").kind).toBe("virtual");
    expect(by("MIX").kind).toBe("virtual"); expect(by("MIX").levels[0]).toEqual({ t: "v", id: by("CAM1 MIX").id }); // CAM1 was mixed → v5 moved refs to its MIX
    expect(by("MIX A1")).toMatchObject({ kind: "source", levels: { 1: { t: "p", port: 9 } } }); // created for the orphan number
    expect(m.resolve(by("MIX").id, 1)).toBe(9); expect(m.resolve(by("MIX").id, 0)).toBe(0);
    expect(by("CAM1").levels).toEqual({ 0: { t: "p", port: 0 }, 1: { t: "p", port: 0 } }); // v5: one Ultrix ID (its V)
    expect(by("PGM").levels[0]).toEqual({ t: "v", id: by("CAM1 MIX").id }); expect(m.resolve(by("PGM").id, 0)).toBe(0);
    const again = new Engine(s2, r, { sources: 16, dests: 4, levels: 17 }); expect(again.vsources.size).toBe(7); expect(again.notices).toEqual([]);
  });

  it("migrates v4 → v5: equal per-level Ultrix IDs collapse, mixed sources get a MIX virtual, mixed destinations split", async () => {
    const s4 = await Store.open();
    s4.run("INSERT INTO setting VALUES ('schema_version','4')");
    s4.run("INSERT INTO virtual_source (id, name, kind) VALUES (1,'CAM1','source'),(2,'CAM2','source'),(3,'MIC7','source'),(4,'PGM','virtual')");
    s4.run("INSERT INTO vsource_level (vs_id, level, kind, ref) VALUES (1,0,'p',0),(1,1,'p',0),(2,0,'p',1),(2,1,'p',6),(2,2,'p',8),(3,1,'p',6),(4,0,'v',2)");
    s4.run("INSERT INTO virtual_dest VALUES (1,'MON1'),(2,'MON2')");
    s4.run("INSERT INTO vdest_level VALUES (1,0,0),(1,1,0),(2,0,1),(2,1,3)");
    s4.run("INSERT INTO subscription VALUES (0,1,2,'ok')"); s4.run("INSERT INTO vlock VALUES (2,'lock','bob')");
    const m = new Engine(s4, r, { sources: 16, dests: 4, levels: 3 });
    const by = (n: string) => [...m.vsources.values()].find((v) => v.name === n)!;
    expect(by("CAM1").levels).toEqual({ 0: { t: "p", port: 0 }, 1: { t: "p", port: 0 } });
    expect(by("CAM2").levels).toEqual({ 0: { t: "p", port: 1 }, 1: { t: "p", port: 1 }, 2: { t: "p", port: 1 } });
    const mix = by("CAM2 MIX");
    expect(mix.levels).toEqual({ 0: { t: "v", id: by("CAM2").id }, 1: { t: "v", id: by("MIC7").id }, 2: { t: "v", id: by("CAM2 A2").id } });
    expect([0, 1, 2].map((l) => m.resolve(mix.id, l))).toEqual([1, 6, 8]);
    expect(m.subs.get("0:1")).toBe(mix.id); expect(by("PGM").levels[0]).toEqual({ t: "v", id: mix.id });
    const d = [...m.vdests.values()];
    expect(d.map((x) => [x.name, x.levels])).toEqual([["MON1", { 0: 0, 1: 0 }], ["MON2", { 0: 1 }], ["MON2 A1", { 1: 3 }]]);
    expect(m.locks.get(d[2].id)).toEqual({ mode: "lock", owner: "bob" });
    expect(m.notices).toHaveLength(2); expect(m.notices[0]).toMatch(/CAM2.*V=#2, A1=#7, A2=#9.*CAM2 MIX/);
    const again = new Engine(s4, r, { sources: 16, dests: 4, levels: 3 }); expect(again.notices).toEqual([]); expect(again.vdests.size).toBe(3);
  });

  it("virtual sources: level override, unique names across kinds, repoint reroutes subscribers", async () => {
    const cam = e.createVSource("CAM1", { 0: { t: "p", port: 0 }, 1: { t: "p", port: 1 } });
    const mic = e.createVSource("MIC3", { 1: { t: "p", port: 7 }, 2: { t: "p", port: 8 } });
    expect(() => e.createVSource("mic3", {}, "system", "virtual")).toThrow();
    expect(() => e.repoint(cam.id, 1, { t: "v", id: mic.id })).toThrow(/Ultrix/);
    const v = e.createVSource("PGM", { 0: { t: "v", id: cam.id }, 1: { t: "v", id: mic.id, level: 2 } }, "system", "virtual");
    expect(() => e.repoint(v.id, 0, { t: "p", port: 3 })).toThrow(/source name/);
    expect(e.resolve(v.id, 1)).toBe(8);
    const d = e.createVDest("MON", { 0: 0, 1: 0 });
    e.takeV(d.id, v.id, undefined, "u"); await tick();
    expect(e.tally[1][0]).toBe(8);
    e.repoint(mic.id, 2, { t: "p", port: 11 }, "u"); await tick(); // MIC3.A2 changed → PGM A1 follows
    expect(e.tally[1][0]).toBe(11);
    e.repoint(v.id, 1, { t: "v", id: cam.id }, "u"); await tick();
    expect(e.tally[1][0]).toBe(1);
  });

  it("groups per-level alerts into one per destination per event, with level ranges", async () => {
    const all = Object.fromEntries(e.levels.map((_, l) => [l, { t: "p" as const, port: 1 }]));
    const v = e.createVSource("CAM", all); const d = e.createVDest("DST 005", Object.fromEntries(e.levels.map((_, l) => [l, 4])));
    e.takeV(d.id, v.id, undefined, "u"); await tick();
    const alerts: any[] = []; e.on("change", (c) => c.type === "alert" && alerts.push(c));
    e.onDump(0, 4, [9]); for (let l = 0; l < 17; l++) e.onConnected(l, 4, 9); e.onConnected(3, 4, 9);
    await tick();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "diverged", dest: "DST 005", levels: e.levels.map((_, l) => l) });
    expect(alerts[0].message).toMatch(/^DST 005 diverged on 17 levels \(V, A1–A16\)/);
  });
});
