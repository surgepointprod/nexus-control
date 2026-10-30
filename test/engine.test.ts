import { describe, it, expect, beforeEach } from "vitest";
import { Engine } from "../src/engine/engine.js";
import { Store } from "../src/engine/store.js";

class FakeRouter { sent: [number, number, number][] = []; engine?: Engine; auto = true;
  async connectXpt(l: number, d: number, s: number) { this.sent.push([l, d, s]); if (this.auto) queueMicrotask(() => this.engine!.onConnected(l, d, s)); } }

let r: FakeRouter, e: Engine, store: Store;
beforeEach(async () => {
  store = await Store.open(); r = new FakeRouter();
  e = new Engine(store, r, { sources: 32, dests: 32, levels: 17 }); r.engine = e;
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
    const a = e.createVSource("A", { 0: { t: "p", port: 1 } });
    const b = e.createVSource("B", { 0: { t: "v", id: a.id } });
    expect(e.resolve(b.id, 0)).toBe(1);
    e.take(2, { t: "v", id: b.id }, [0], "u"); await tick(); r.sent = [];
    e.repoint(a.id, 0, { t: "p", port: 4 });
    expect(r.sent).toEqual([[0, 2, 4]]);
  });

  it("take of a physical source breaks the subscription on those levels only", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 }, 1: { t: "p", port: 1 } });
    e.take(1, { t: "v", id: v.id }, undefined, "u"); await tick();
    e.take(1, { t: "p", port: 3 }, [0], "u");
    expect(e.subs.has("1:0")).toBe(false); expect(e.subs.get("1:1")).toBe(v.id);
  });

  it("detects cycles and depth limit", () => {
    const a = e.createVSource("A", { 0: { t: "p", port: 1 } });
    const b = e.createVSource("B", { 0: { t: "v", id: a.id } });
    expect(() => e.repoint(a.id, 0, { t: "v", id: b.id })).toThrow(/cycle/);
    expect(() => e.repoint(a.id, 0, { t: "v", id: a.id })).toThrow(/cycle/);
    let prev = a.id; for (let i = 0; i < 7; i++) prev = e.createVSource("C" + i, { 0: { t: "v", id: prev } }).id;
    const deep = e.createVSource("D");
    expect(() => e.repoint(deep.id, 0, { t: "v", id: prev })).toThrow(/deeper/);
  });

  it("locks block everyone, protects block other owners; repoint reports held", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 } });
    e.take(1, { t: "v", id: v.id }, [0], "alice"); e.take(2, { t: "v", id: v.id }, [0], "alice"); await tick();
    e.setLock(1, "lock", "alice"); e.setLock(2, "protect", "alice");
    expect(e.take(1, { t: "p", port: 5 }, [0], "alice").held).toHaveLength(1);
    expect(e.take(2, { t: "p", port: 5 }, [0], "bob").held[0].reason).toMatch(/protected/);
    const out = e.repoint(v.id, 0, { t: "p", port: 8 }, "bob");
    expect(out.held.map((h) => h.dest).sort()).toEqual([1, 2]);
    expect(() => e.setLock(1, "lock", "bob")).toThrow();
  });

  it("flags external-change divergence (policy flag) and supports reassert/release", async () => {
    const v = e.createVSource("V", { 0: { t: "p", port: 1 } });
    e.take(4, { t: "v", id: v.id }, [0], "u"); await tick();
    const alerts: any[] = []; e.on("change", (c) => c.type === "alert" && alerts.push(c));
    e.onConnected(0, 4, 12);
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
    e.take(7, { t: "v", id: v.id }, undefined, "u"); e.setLock(7, "protect", "u"); await tick();
    e.onConnected(2, 7, 9);
    const e2 = new Engine(store, r, { sources: 32, dests: 32, levels: 17 });
    expect(e2.vsources.get(v.id)?.levels[2]).toEqual({ t: "p", port: 4 });
    expect(e2.subs.get("7:0")).toBe(v.id); expect(e2.locks.get(7)?.mode).toBe("protect"); expect(e2.diverged.has("7:2")).toBe(true);
    expect(e2.createVSource("NEXT").id).toBeGreaterThan(v.id);
  });
});
