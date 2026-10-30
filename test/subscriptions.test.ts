import { describe, it, expect, beforeEach } from "vitest";
import { Engine } from "../src/engine/engine.js";
import { Store } from "../src/engine/store.js";
import { importSubsCsv, subsToCsv, parseCarries } from "../src/engine/csv.js";

class FakeRouter { sent: [number, number, number][] = []; engine?: Engine;
  async connectXpt(l: number, d: number, s: number) { this.sent.push([l, d, s]); queueMicrotask(() => this.engine!.onConnected(l, d, s)); } }
let r: FakeRouter, e: Engine, store: Store;
const all = (p: number) => Object.fromEntries(Array.from({ length: 17 }, (_, l) => [l, { t: "p" as const, port: p }]));
const vd = (name: string, d: number) => e.createVDest(name, Object.fromEntries(Array.from({ length: 17 }, (_, l) => [l, d])));
const tick = () => new Promise((res) => setTimeout(res, 8));
beforeEach(async () => { store = await Store.open(); r = new FakeRouter(); e = new Engine(store, r, { sources: 32, dests: 32, levels: 17 }); r.engine = e; e.alertWindowMs = 2; });

describe("subscriptions (logical buses)", () => {
  it("create with default 17 levels, description; persist across reload", async () => {
    const s = e.createSubscription("PGM", { description: "programme bus" });
    expect(s.kind).toBe("bus"); expect(s.carries).toHaveLength(17);
    const e2 = new Engine(store, r, { sources: 32, dests: 32, levels: 17 });
    expect(e2.vsources.get(s.id)).toMatchObject({ name: "PGM", kind: "bus", description: "programme bus" });
    expect(e2.vsources.get(s.id)!.carries).toHaveLength(17);
  });

  it("routing into a subscription reroutes every following destination, per level", async () => {
    const cam1 = e.createVSource("CAM1", all(1)), cam2 = e.createVSource("CAM2", all(2));
    const pgm = e.createSubscription("PGM");
    const d1 = vd("DST 001", 0), d2 = vd("DST 002", 1);
    e.routeToSubscription(pgm.id, cam1.id, undefined, "u");
    const t = e.takeV(d1.id, pgm.id, undefined, "u"); expect(t.routed).toHaveLength(17);
    e.takeV(d2.id, pgm.id, [0], "u"); await tick();
    expect(e.tally[0][0]).toBe(1); expect(e.tally[0][1]).toBe(1);
    const res = e.routeToSubscription(pgm.id, cam2.id, [0], "u"); await tick();
    expect(res.rerouted.map((x) => x.dest).sort()).toEqual([0, 1]);
    expect(e.tally[0][0]).toBe(2); expect(e.tally[0][1]).toBe(2); expect(e.tally[1][0]).toBe(1); // only V moved
  });

  it("following an empty subscription routes once something is routed in", async () => {
    const cam1 = e.createVSource("CAM1", all(4)), pgm = e.createSubscription("PGM"), d = vd("DST 001", 3);
    const t = e.takeV(d.id, pgm.id, undefined, "u"); expect(t.followed).toHaveLength(17); expect(r.sent).toEqual([]);
    e.routeToSubscription(pgm.id, cam1.id, undefined, "u"); await tick();
    expect(e.tally.every((row) => row[3] === 4)).toBe(true);
  });

  it("nesting: sub → sub and virtual → sub propagate; cycles are rejected", async () => {
    const cam1 = e.createVSource("CAM1", all(1)), cam2 = e.createVSource("CAM2", all(2)), mic = e.createVSource("MIC", all(9));
    const a = e.createSubscription("A"), b = e.createSubscription("B");
    e.routeToSubscription(b.id, a.id, undefined, "u");          // B follows A
    const mix = e.createVSource("MIX", { 0: { t: "v", id: a.id }, 1: { t: "v", id: mic.id } }, "u", "virtual"); // V = A
    const d1 = vd("D1", 0), d2 = vd("D2", 1);
    e.takeV(d1.id, b.id, undefined, "u"); e.takeV(d2.id, mix.id, undefined, "u");
    e.routeToSubscription(a.id, cam1.id, undefined, "u"); await tick();
    expect(e.tally[0][0]).toBe(1); expect(e.tally[0][1]).toBe(1); expect(e.tally[1][1]).toBe(9);
    e.routeToSubscription(a.id, cam2.id, [0], "u"); await tick();
    expect(e.tally[0][0]).toBe(2); expect(e.tally[0][1]).toBe(2);
    expect(() => e.routeToSubscription(a.id, b.id, undefined, "u")).toThrow(/cycle/);
    expect(e.vsources.get(a.id)!.levels[0]).toEqual({ t: "v", id: cam2.id }); // nothing half-applied
  });

  it("locked destinations are held and reported in one grouped alert", async () => {
    const alerts: any[] = []; e.on("change", (c) => c.type === "alert" && alerts.push(c));
    const cam1 = e.createVSource("CAM1", all(1)), cam2 = e.createVSource("CAM2", all(2)), pgm = e.createSubscription("PGM");
    const d = vd("DST 005", 4); e.routeToSubscription(pgm.id, cam1.id, undefined, "u"); e.takeV(d.id, pgm.id, undefined, "u");
    e.setLock(d.id, "lock", "bob");
    const res = e.routeToSubscription(pgm.id, cam2.id, undefined, "u"); await tick(); await tick();
    expect(res.heldDests).toHaveLength(17); expect(e.tally[0][4]).toBe(1);
    const held = alerts.filter((a) => a.kind === "subheld"); expect(held).toHaveLength(1);
    expect(held[0].message).toMatch(/^DST 005 held on V, A1–A16 \(locked by bob\) — not following PGM → CAM2/);
  });

  it("direct take breaks the link on the levels taken", async () => {
    const cam1 = e.createVSource("CAM1", all(1)), cam2 = e.createVSource("CAM2", all(2)), cam3 = e.createVSource("CAM3", all(3)), pgm = e.createSubscription("PGM");
    const d = vd("D", 0); e.routeToSubscription(pgm.id, cam1.id, undefined, "u"); e.takeV(d.id, pgm.id, undefined, "u");
    e.takeV(d.id, cam3.id, [1], "u"); e.routeToSubscription(pgm.id, cam2.id, undefined, "u"); await tick();
    expect(e.tally[0][0]).toBe(2); expect(e.tally[1][0]).toBe(3);
  });

  it("carries limits levels; deleting an in-use subscription warns unless forced", async () => {
    const cam1 = e.createVSource("CAM1", all(1)), pgm = e.createSubscription("PGM", { carries: [0, 1] });
    const res = e.routeToSubscription(pgm.id, cam1.id, [0, 1, 2], "u");
    expect(res.routed).toHaveLength(2); expect(res.skipped[0].reason).toMatch(/does not carry A2/);
    const d = vd("D", 0); e.takeV(d.id, pgm.id, undefined, "u");
    expect(() => e.deleteVSource(pgm.id)).toThrow(/in use: followed by D/);
    e.deleteVSource(pgm.id, "u", true); expect(e.vsources.has(pgm.id)).toBe(false); expect(e.subs.size).toBe(0);
  });

  it("CSV round-trip with carries ranges", () => {
    expect(parseCarries(e, "V, A1-A3")).toEqual([0, 1, 2, 3]);
    const r1 = importSubsCsv(e, "name,description,carries\nPGM,main,all\nAUX,\"aux, stereo\",A1–A2\n");
    expect(r1).toMatchObject({ ok: true, created: 2 });
    expect(subsToCsv(e)).toBe('name,description,carries\nPGM,main,all\nAUX,"aux, stereo","A1, A2"\n');
  });
});
