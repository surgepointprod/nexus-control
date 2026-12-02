// Multi-router engine: per-router storage, v0.11 migration, ATEM / Videohub level mapping and system routes over tie lines.
import { describe, it, expect, afterEach } from "vitest";
import { Store, ScopedStore } from "../src/engine/store.js";
import { Engine } from "../src/engine/engine.js";
import { RouterManager, parseLevelNames } from "../src/routers/manager.js";
import { AtemRouter, VideohubRouter } from "../src/routers/bmd.js";
import { FakeAtem } from "../src/atem/fake.js";
import { audioId } from "../src/atem/device.js";

const waitFor = async (fn: () => boolean, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 15)); } };
const ULTRIX = { host: "127.0.0.1", port: 1, sources: 8, dests: 8, levels: 17 };
const open: RouterManager[] = [];
const mgr = (store: Store) => { const m = new RouterManager(store, { ultrix: ULTRIX, bmd: { atemFactory: () => new FakeAtem(), videohub: { reconnectMinMs: 50 } }, log: () => {} }); open.push(m); return m; };
afterEach(async () => { for (const m of open.splice(0)) for (const r of m.routers.values()) if (r.row.type !== "ultrix") await r.stop(); });
const vsByName = (e: Engine, n: string) => [...e.vsources.values()].find((v) => v.name === n)!;
const vdByName = (e: Engine, n: string) => [...e.vdests.values()].find((v) => v.name === n)!;

describe("per-router storage and migration", () => {
  it("a v0.11 database becomes the default Ultrix router unchanged; bmd_devices become routers", async () => {
    const store = await Store.open();
    const old = new Engine(store, { connectXpt: async () => {} }, { sources: 8, dests: 8, levels: 17 });
    old.createVSource("CAM 1", { 0: { t: "p", port: 0 } }); old.createVDest("MON 1", { 0: 3 });
    store.run("INSERT INTO setting VALUES ('bmd_devices', ?)", [JSON.stringify([{ id: 1, kind: "videohub", name: "VH 40", host: "10.0.0.5", port: 9990, enabled: false, simulator: false }, { id: 2, kind: "atem", name: "Ultrix", host: "10.0.0.6", port: 9910, enabled: false, simulator: false }])]);
    const m = mgr(store);
    expect([...m.routers.values()].map((r) => [r.row.id, r.row.type, r.row.name])).toEqual([[1, "ultrix", "Ultrix"], [2, "videohub", "VH 40"], [3, "atem", "Ultrix'"]]);
    expect(vsByName(m.default.engine, "CAM 1")).toBeTruthy(); expect(vdByName(m.default.engine, "MON 1").levels[0]).toBe(3);
    expect(store.all("SELECT * FROM setting WHERE key='bmd_devices'")).toHaveLength(0);
    expect(m.get(2).row.config).toMatchObject({ host: "10.0.0.5", enabled: false });
    // routers do not see each other's names; their tables are prefixed
    m.get(2).engine.createVSource("CAM 1", { 0: { t: "p", port: 0 } });
    expect(m.default.engine.vsources.size).toBe(1); expect(m.get(3).engine.vsources.size).toBe(0);
    expect(store.all("SELECT name FROM r2_virtual_source")).toEqual([{ name: "CAM 1" }]);
    // reopen: same routers, same data
    const m2 = mgr(store);
    expect(vsByName(m2.get(2).engine, "CAM 1").levels[0]).toEqual({ t: "p", port: 0 });
    expect(m2.default.engine.vsources.size).toBe(1);
    // removing a router drops its tables; the default router cannot be removed
    await m2.remove(2, "test");
    expect(store.all("SELECT name FROM sqlite_master WHERE name LIKE 'r2_%'")).toHaveLength(0);
    await expect(m2.remove(1, "test")).rejects.toThrow(/default router/);
  });
  it("ScopedStore rewrites only router tables", async () => {
    const store = await Store.open(); const s = new ScopedStore(store, "r9_");
    s.run("INSERT INTO setting VALUES ('policy', 'follow')");
    expect(s.all("SELECT value FROM setting WHERE key='policy'")).toEqual([{ value: "follow" }]);
    expect(store.all("SELECT value FROM setting WHERE key='policy'")).toEqual([]);
    expect(s.all("SELECT name FROM sqlite_master WHERE name='r9_vlock'")).toHaveLength(1);
  });
  it("router CRUD: names unique, type checked, any number of each type", async () => {
    const m = mgr(await Store.open());
    for (const n of ["Hub A", "Hub B", "Hub C"]) await m.create({ type: "videohub", name: n, host: "10.1.1.1", enabled: false }, "t");
    await m.create({ type: "atem", name: "ATEM 1", host: "10.1.1.2", enabled: false }, "t");
    await m.create({ type: "atem", name: "ATEM 2", host: "10.1.1.3", enabled: false }, "t");
    const u2 = await m.create({ type: "ultrix", name: "Ultrix 2", host: "10.1.1.4", sources: 16, dests: 16, levels: 3 }, "t");
    expect(u2.levels).toEqual(["V", "A1", "A2"]);
    expect(m.routers.size).toBe(7);
    await expect(m.create({ type: "videohub", name: "hub a", host: "1.2.3.4" }, "t")).rejects.toThrow(/exists/);
    await expect(m.create({ type: "carbonite", name: "X" }, "t")).rejects.toThrow(/type must be/);
    await expect(m.create({ type: "atem", name: "Y" }, "t")).rejects.toThrow(/IP address required/);
    expect(parseLevelNames("V, A1-A3", ["V", "A1", "A2", "A3", "A4"])).toEqual(["V", "A1", "A2", "A3"]);
    expect(() => parseLevelNames("A9", ["V", "A1"])).toThrow(/not on both/);
  });
});

describe("ATEM router mapping", () => {
  it("V = aux video, A1–A8 = embedded pairs, MADI outputs on their pairs; names from the switcher", async () => {
    const store = await Store.open(); const m = mgr(store);
    const info = await m.create({ type: "atem", name: "C8K", simulator: true }, "t");
    const rt = m.get(info.id) as AtemRouter; const e = rt.engine; await rt.start();
    await waitFor(() => e.routerUp && e.vdests.size > 0 && e.vsources.size > 0);
    expect(e.levels).toEqual(["V", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"]);
    // destinations: aux outputs first (V + 8 pairs), then MADI outputs (pair 1/2 only → A1)
    const aux3 = vdByName(e, "AUX3"), madi1 = vdByName(e, "MADI OUT 1");
    expect(Object.keys(aux3.levels).map(Number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(madi1.levels).toEqual({ 1: rt.destPort(1001) });
    // sources: video on V, audio pairs on every A level, CAM1 = video + its pairs
    expect(vsByName(e, "CAM1 V").levels).toEqual({ 0: { t: "p", port: rt.videoPort(1) } });
    expect(vsByName(e, "Input 1 3/4").levels[4]).toEqual({ t: "p", port: rt.audioPort(audioId(1, 1)) });
    expect(vsByName(e, "MADI 5").levels[2]).toEqual({ t: "p", port: rt.audioPort(audioId(1505, 0)) });
    expect(vsByName(e, "BARS").levels).toEqual({ 0: { t: "p", port: rt.videoPort(1000) } });
    const cam1 = vsByName(e, "CAM1"); expect(cam1.kind).toBe("virtual");
    expect(e.resolve(cam1.id, 0)).toBe(rt.videoPort(1)); expect(e.resolve(cam1.id, 8)).toBe(rt.audioPort(audioId(1, 7)));
    // CAM1 → AUX3: picture and all 8 pairs in one take
    e.takeV(aux3.id, cam1.id, undefined, "t");
    const out = (o: number, p: number) => rt.snapshot()!.audio!.outputs.find((x) => x.id === audioId(o, p))!.source;
    await waitFor(() => rt.snapshot()!.auxes[2].source === 1 && out(2003, 7) === audioId(1, 7) && e.pending.size === 0);
    expect(e.tally[0][aux3.levels[0]]).toBe(rt.videoPort(1));
    // MADI 5 onto AUX3 pair 3/4 (A2) only
    e.takeV(aux3.id, vsByName(e, "MADI 5").id, [2], "t");
    await waitFor(() => out(2003, 1) === audioId(1505, 0));
    expect(out(2003, 0)).toBe(audioId(1, 0));
    // MADI output 1 ← Input 2 3/4
    e.takeV(madi1.id, vsByName(e, "Input 2 3/4").id, undefined, "t");
    await waitFor(() => out(1001, 0) === audioId(2, 1));
    // video-only source on a MADI output: nothing to route
    expect(e.takeV(madi1.id, vsByName(e, "BARS").id, undefined, "t").routed).toEqual([]);
    // routing what the aux already shows is confirmed (no change event from the switcher)
    e.takeV(aux3.id, cam1.id, [0], "t"); await waitFor(() => e.pending.size === 0, 500);
    // an external change (switcher panel) shows up in tally
    await rt.dev!.aux(4, 1000); await waitFor(() => e.tally[0][vdByName(e, "AUX5").levels[0]] === rt.videoPort(1000));
    // port numbers survive a restart
    const map = JSON.stringify(rt.map); await rt.stop();
    const again = mgr(store).get(info.id) as AtemRouter; expect(JSON.stringify(again.map)).toBe(map);
  });
  it("XML maps into the router's routing; record to macro writes aux + audio", async () => {
    const m = mgr(await Store.open());
    const info = await m.create({ type: "atem", name: "C8K", simulator: true }, "t");
    const rt = m.get(info.id) as AtemRouter; await rt.start(); await waitFor(() => rt.engine.routerUp && rt.engine.vsources.size > 0);
    const { constellationXml, fullId } = await import("./fixtures/atem-mapping.js");
    const xml = constellationXml().replace(new RegExp(`(<Output id="${fullId(2003, 2)}" sourceId=")\\d+`), `$1${fullId(1505, 0)}`);
    const r = rt.xmlToRouter(xml, "t");
    expect(r.routed).toBeGreaterThan(0);
    await waitFor(() => rt.snapshot()!.audio!.outputs.find((x) => x.id === fullId(2003, 2))!.source === fullId(1505, 0));
    const back = rt.xmlFromRouter(constellationXml());
    expect(back.xml).toContain(`<Output id="${fullId(2003, 2)}" sourceId="${fullId(1505, 0)}"`);
    const mac = await rt.recordMacro(3, "Show", false);
    expect(mac.sent).toBeGreaterThan(12);
    await waitFor(() => !!rt.snapshot()!.macros[3]?.used);
  });
});

describe("Videohub router mapping", () => {
  it("one level; inputs = sources, outputs = destinations; locks mirrored; labels push / pull", async () => {
    const m = mgr(await Store.open());
    const info = await m.create({ type: "videohub", name: "VH", simulator: true }, "t");
    const rt = m.get(info.id) as VideohubRouter; const e = rt.engine; await rt.start();
    await waitFor(() => e.routerUp && e.vdests.size === 40 && e.vsources.size === 40);
    expect(e.levels).toEqual(["V"]); expect(e.size).toMatchObject({ sources: 40, dests: 40 });
    const o6 = vdByName(e, "Output 6"), i13 = vsByName(e, "Input 13");
    e.takeV(o6.id, i13.id, undefined, "t");
    await waitFor(() => rt.sim!.routing[5] === 12 && e.pending.size === 0);
    e.setLock(o6.id, "lock", "alice");
    await waitFor(() => rt.vh!.state.locks[5] === "O" && rt.sim!.lockOwner[5] !== undefined);
    expect(e.takeV(o6.id, vsByName(e, "Input 1").id, undefined, "bob").held[0].reason).toMatch(/locked by alice/);
    e.setLock(o6.id, null, "alice"); await waitFor(() => rt.vh!.state.locks[5] === "U");
    e.renameVSource(i13.id, "CAM 13"); expect(await rt.pushLabels()).toEqual({ sent: 1 });
    await waitFor(() => rt.sim!.inputLabels[12] === "CAM 13");
    await rt.vh!.setLabel("output", 0, "PGM MON"); await waitFor(() => rt.vh!.state.outputLabels[0] === "PGM MON");
    expect(rt.pullLabels("t")).toEqual({ renamed: 1, created: 0 }); expect(vdByName(e, "PGM MON").levels[0]).toBe(0);
  });
});

describe("system routes over tie lines", () => {
  it("routes a Videohub source to an ATEM aux through a tie, shows the path, tracks divergence", async () => {
    const m = mgr(await Store.open());
    const vh = m.get((await m.create({ type: "videohub", name: "VH", simulator: true }, "t")).id) as VideohubRouter;
    const at = m.get((await m.create({ type: "atem", name: "ATEM", simulator: true }, "t")).id) as AtemRouter;
    await vh.start(); await at.start();
    await waitFor(() => vh.engine.vsources.size === 40 && at.engine.vsources.size > 0);
    const in5 = at.videoPort(5);
    const t = m.createTie({ name: "VH12-ATEM5", fromRouter: vh.row.id, fromDest: 11, toRouter: at.row.id, toSrc: in5, levels: "V" }, "t");
    expect(() => m.createTie({ fromRouter: vh.row.id, fromDest: 11, toRouter: at.row.id, toSrc: 30 }, "t")).toThrow(/already feeds/);
    expect(() => m.createTie({ fromRouter: vh.row.id, fromDest: 1, toRouter: at.row.id, toSrc: 1, levels: "A1" }, "t")).toThrow(/not on both/);
    const aux4 = vdByName(at.engine, "AUX4"), aux5 = vdByName(at.engine, "AUX5");
    // the simulator starts with input 5 on aux 5, so the tie is on air: free it first
    expect(m.systemTake({ router: at.row.id, vdest: aux4.id, srcRouter: vh.row.id, vsource: vsByName(vh.engine, "Input 3").id }, "t").skipped[0].reason).toMatch(/VH12-ATEM5 busy/);
    at.engine.takeV(aux5.id, vsByName(at.engine, "BARS").id, undefined, "t"); await waitFor(() => at.engine.pending.size === 0);
    const r = m.systemTake({ router: at.row.id, vdest: aux4.id, srcRouter: vh.row.id, vsource: vsByName(vh.engine, "Input 3").id }, "t");
    expect(r.skipped).toEqual([]); expect(r.held).toEqual([]); expect(r.routed).toHaveLength(1); expect(r.paths[0].path).toBe("VH → VH12-ATEM5 → ATEM");
    await waitFor(() => vh.sim!.routing[11] === 2 && at.snapshot()!.auxes[3].source === 5 && vh.engine.pending.size === 0 && at.engine.pending.size === 0);
    let fs = m.flowState(at.row.id);
    expect(fs.tieIn[`0:${in5}`]).toMatchObject({ name: "Input 3", tie: "VH12-ATEM5" });
    expect(fs.sysRoutes[`${aux4.levels[0]}:0`]).toMatchObject({ name: "Input 3", path: "VH → VH12-ATEM5", diverged: false });
    // the tie is now busy: a different Videohub source to another aux has no free path; the same source reuses it
    expect(m.systemTake({ router: at.row.id, vdest: aux5.id, srcRouter: vh.row.id, vsource: vsByName(vh.engine, "Input 4").id }, "t").skipped[0].reason).toMatch(/busy/);
    const re = m.systemTake({ router: at.row.id, vdest: aux5.id, srcRouter: vh.row.id, vsource: vsByName(vh.engine, "Input 3").id }, "t");
    expect(re.routed).toHaveLength(1);
    // someone changes Videohub output 12 on the hardware panel: both system routes are diverged
    await vh.vh!.route(11, 7); await waitFor(() => vh.engine.tally[0][11] === 7);
    fs = m.flowState(at.row.id); expect(fs.sysRoutes[`${aux4.levels[0]}:0`].diverged).toBe(true); expect(fs.tieIn[`0:${in5}`].name).toBe("Input 8");
    // a lock on the tie's sending output stops a re-route through it
    at.engine.takeV(aux5.id, vsByName(at.engine, "BARS").id, undefined, "t"); await waitFor(() => at.engine.pending.size === 0);
    vh.engine.setLock(vdByName(vh.engine, "Output 12").id, "lock", "bob");
    expect(m.systemTake({ router: at.row.id, vdest: aux4.id, srcRouter: vh.row.id, vsource: vsByName(vh.engine, "Input 3").id }, "alice").skipped[0].reason).toMatch(/locked by bob/);
    // a local take on the ATEM aux ends the system route
    at.engine.takeV(aux4.id, vsByName(at.engine, "BARS").id, undefined, "t");
    expect(m.flowState(at.row.id).sysRoutes[`${aux4.levels[0]}:0`]).toBeUndefined();
    m.deleteTie(t.id, "t"); expect(m.ties).toHaveLength(0);
  });
});
