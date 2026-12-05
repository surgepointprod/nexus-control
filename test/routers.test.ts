// Multi-router engine: per-router storage, v0.11 migration, ATEM / Videohub level mapping and system routes over tie lines.
import { describe, it, expect, afterEach } from "vitest";
import { Store, ScopedStore } from "../src/engine/store.js";
import { Engine } from "../src/engine/engine.js";
import { RouterManager, parseLevelNames } from "../src/routers/manager.js";
import { AtemRouter, VideohubRouter } from "../src/routers/bmd.js";
import { FakeAtem } from "../src/atem/fake.js";
import { TslHub } from "../src/tsl/hub.js";
import { TslSwitcherSim } from "../src/tsl/sim.js";
import { audioId } from "../src/atem/device.js";

const waitFor = async (fn: () => boolean, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 15)); } };
const ULTRIX = { host: "127.0.0.1", port: 1, sources: 8, dests: 8, levels: 17 };
const open: RouterManager[] = [];
const mgr = (store: Store, reassert?: { max?: number; windowMs?: number; delayMs?: number }) => { const m = new RouterManager(store, { ultrix: ULTRIX, bmd: { atemFactory: () => new FakeAtem(), videohub: { reconnectMinMs: 50 } }, log: () => {}, reassert }); open.push(m); return m; };
afterEach(async () => { for (const m of open.splice(0)) { await m.stop(); } });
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
  it("ports are numbers only (nothing is named from the switcher); levels V + A1–A8 by port, MADI outputs on their pairs", async () => {
    const store = await Store.open(); const m = mgr(store);
    const info = await m.create({ type: "atem", name: "C8K", simulator: true }, "t");
    const rt = m.get(info.id) as AtemRouter; const e = rt.engine; await rt.start();
    await waitFor(() => e.routerUp && rt.map.d.length > 0 && e.size.dests >= 14);
    expect(e.levels).toEqual(["V", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"]);
    // nothing is created from the switcher's names: the user adds Sources / Destinations by port number
    expect(e.vsources.size).toBe(0); expect(e.vdests.size).toBe(0);
    // port numbers are what the user knows: SDI input n = video source port n, aux n = destination port n, MADI outputs after the aux
    expect(rt.videoPort(1)).toBe(0); expect(rt.videoPort(5)).toBe(4); expect(rt.videoPort(20)).toBe(19);
    expect(rt.destPort(2001)).toBe(0); expect(rt.destPort(2003)).toBe(2); expect(rt.destPort(1001)).toBe(12);
    // audio ports: Input 1 1/2, 1 3/4 … then Input 2 …; MADI and the rest follow the SDI inputs
    expect(rt.audioPort(audioId(1, 0))).toBe(0); expect(rt.audioPort(audioId(1, 1))).toBe(1); expect(rt.audioPort(audioId(2, 0))).toBe(8);
    expect(rt.audioPort(audioId(1505, 0))).toBeGreaterThan(rt.audioPort(audioId(20, 7)));
    // the user's own names: CAM1 = SDI 1 video, Mics, a MADI source
    const aux = (n: number, madi = false) => e.createVDest(`MON ${n}`, { 0: n - 1, ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 1, n - 1])) });
    const mon3 = aux(3); const madi1 = e.createVDest("EMBED OUT", { 1: rt.destPort(1001) });
    const camV = e.createVSource("CAM1 V", { 0: { t: "p", port: rt.videoPort(1) } });
    const camA = e.createVSource("CAM1 A", Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 1, { t: "p" as const, port: rt.audioPort(audioId(1, i)) }])));
    const bars = e.createVSource("BARS", { 0: { t: "p", port: rt.videoPort(1000) } });
    const madi5 = e.createVSource("MADI FIVE", { 2: { t: "p", port: rt.audioPort(audioId(1505, 0)) } });
    const cam1 = e.createVSource("CAM1", { 0: { t: "v", id: camV.id }, ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 1, { t: "v" as const, id: camA.id }])) }, "t", "virtual");
    // CAM1 → MON 3: picture and all 8 pairs in one take
    e.takeV(mon3.id, cam1.id, undefined, "t");
    const out = (o: number, p: number) => rt.snapshot()!.audio!.outputs.find((x) => x.id === audioId(o, p))!.source;
    await waitFor(() => rt.snapshot()!.auxes[2].source === 1 && out(2003, 7) === audioId(1, 7) && e.pending.size === 0);
    expect(e.tally[0][mon3.levels[0]]).toBe(rt.videoPort(1));
    // MADI 5 onto pair 3/4 (A2) only
    e.takeV(mon3.id, madi5.id, [2], "t");
    await waitFor(() => out(2003, 1) === audioId(1505, 0)); expect(out(2003, 0)).toBe(audioId(1, 0));
    // MADI output 1 ← Input 1 3/4 (audio port 1 on A1)
    e.take(madi1.levels[1], { t: "p", port: rt.audioPort(audioId(1, 1)) }, [1], "t");
    await waitFor(() => out(1001, 0) === audioId(1, 1));
    // video-only source on a MADI output: nothing to route
    expect(e.takeV(madi1.id, bars.id, undefined, "t").routed).toEqual([]);
    // routing what the aux already shows is confirmed (no change event from the switcher)
    e.takeV(mon3.id, cam1.id, [0], "t"); await waitFor(() => e.pending.size === 0, 500);
    // an external change (switcher panel) shows up in tally, by port
    await rt.dev!.aux(4, 1000); await waitFor(() => e.tally[0][4] === rt.videoPort(1000));
    // device labels are only hints
    expect((rt.extra() as any).portmap.video[0]).toMatch(/Camera 1|CAM/i);
    // port numbers survive a restart
    const map = JSON.stringify(rt.map); await rt.stop();
    const again = mgr(store).get(info.id) as AtemRouter; expect(JSON.stringify(again.map)).toBe(map);
  });
  it("a v0.12.0 router (names made from the switcher) loses them once; entries made afterwards stay", async () => {
    const store = await Store.open(); const m = mgr(store);
    const id = (await m.create({ type: "atem", name: "Old", host: "10.1.1.7", enabled: false }, "t")).id;
    const e = m.get(id).engine;
    // what v0.12.0 left behind: auto names, a stored port order, no `naming` marker
    e.createVSource("CAM1 V", { 0: { t: "p", port: 0 } }); e.createVDest("AUX1", { 0: 0 });
    const s = new ScopedStore(store, `r${id}_`); s.run("INSERT OR REPLACE INTO setting VALUES ('portmap', ?)", [JSON.stringify({ v: [9, 1], a: [], d: [2001] })]); s.run("DELETE FROM setting WHERE key='naming'");
    const m2 = mgr(store); const r = m2.get(id) as AtemRouter;
    expect(r.engine.vsources.size).toBe(0); expect(r.engine.vdests.size).toBe(0); expect(r.map).toEqual({ v: [], a: [], d: [] });
    r.engine.createVSource("MINE", { 0: { t: "p", port: 0 } });
    expect((mgr(store).get(id) as AtemRouter).engine.vsources.size).toBe(1);
    // the Ultrix is never touched
    expect(m2.default.engine.vsources.size).toBe(0);
  });
  it("XML maps into the router's routing; record to macro writes aux + audio", async () => {
    const m = mgr(await Store.open());
    const info = await m.create({ type: "atem", name: "C8K", simulator: true }, "t");
    const rt = m.get(info.id) as AtemRouter; await rt.start(); await waitFor(() => rt.engine.routerUp && rt.map.d.length > 0);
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
  it("one level; input n = source port n, output n = destination port n; nothing named from labels; locks mirrored; labels push / pull", async () => {
    const m = mgr(await Store.open());
    const info = await m.create({ type: "videohub", name: "VH", simulator: true }, "t");
    const rt = m.get(info.id) as VideohubRouter; const e = rt.engine; await rt.start();
    await waitFor(() => e.routerUp && e.size.dests === 40 && e.size.sources === 40);
    expect(e.levels).toEqual(["V"]);
    expect(e.vsources.size).toBe(0); expect(e.vdests.size).toBe(0);
    expect(rt.vh!.state.inputLabels[12]).toBeTruthy(); // the device has labels; none became names
    const o6 = e.createVDest("PGM", { 0: 5 }), i13 = e.createVSource("CAM 13", { 0: { t: "p", port: 12 } }), i1 = e.createVSource("SLATE", { 0: { t: "p", port: 0 } });
    e.takeV(o6.id, i13.id, undefined, "t");
    await waitFor(() => rt.sim!.routing[5] === 12 && e.pending.size === 0);
    e.setLock(o6.id, "lock", "alice");
    await waitFor(() => rt.vh!.state.locks[5] === "O" && rt.sim!.lockOwner[5] !== undefined);
    expect(e.takeV(o6.id, i1.id, undefined, "bob").held[0].reason).toMatch(/locked by alice/);
    e.setLock(o6.id, null, "alice"); await waitFor(() => rt.vh!.state.locks[5] === "U");
    // labels only move when asked: Push names writes the Nexus names to the device, Pull reads the device's into the mapped ones
    expect(await rt.pushLabels()).toEqual({ sent: 3 });
    await waitFor(() => rt.sim!.inputLabels[12] === "CAM 13" && rt.sim!.outputLabels[5] === "PGM");
    await rt.vh!.setLabel("output", 5, "PGM MON"); await waitFor(() => rt.vh!.state.outputLabels[5] === "PGM MON");
    expect(rt.pullLabels("t")).toEqual({ renamed: 1 }); expect(e.vdests.get(o6.id)!.name).toBe("PGM MON");
  });
  it("generic 1:1 names work for a Videohub, not for an ATEM", async () => {
    const m = mgr(await Store.open());
    const v = await m.create({ type: "videohub", name: "VH2", host: "10.1.1.9", enabled: false }, "t");
    const a = await m.create({ type: "atem", name: "AT2", host: "10.1.1.8", enabled: false }, "t");
    expect(() => m.generate(a.id, "sources", "t")).toThrow(/no 1:1/);
    m.get(v.id).engine.setSize({ sources: 4, dests: 4 }, "t");
    expect(m.generate(v.id, "sources", "t")).toMatchObject({ ok: true, created: 4 });
    expect([...m.get(v.id).engine.vsources.values()].map((x) => x.name)).toEqual(["SRC 001", "SRC 002", "SRC 003", "SRC 004"]);
  });
});

/** the user's own names, by port number: Input 1–8 + Output 12 on the Videohub; AUX4 / AUX5 / BARS on the ATEM */
function nameThem(vh: VideohubRouter, at: AtemRouter) {
  for (let n = 1; n <= 8; n++) vh.engine.createVSource(`Input ${n}`, { 0: { t: "p", port: n - 1 } });
  vh.engine.createVDest("Output 12", { 0: 11 });
  at.engine.createVDest("AUX4", { 0: at.destPort(2004) }); at.engine.createVDest("AUX5", { 0: at.destPort(2005) });
  at.engine.createVSource("BARS", { 0: { t: "p", port: at.videoPort(1000) } });
}

describe("system routes over tie lines", () => {
  it("routes a Videohub source to an ATEM aux through a tie, shows the path, tracks divergence", async () => {
    const m = mgr(await Store.open());
    const vh = m.get((await m.create({ type: "videohub", name: "VH", simulator: true }, "t")).id) as VideohubRouter;
    const at = m.get((await m.create({ type: "atem", name: "ATEM", simulator: true }, "t")).id) as AtemRouter;
    await vh.start(); await at.start();
    await waitFor(() => vh.engine.routerUp && at.engine.routerUp && at.map.d.length > 0);
    nameThem(vh, at);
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

/** Videohub → tie → ATEM with a system route VH "Input 3" → ATEM AUX4 on air */
async function rig(reassert?: { max?: number; windowMs?: number; delayMs?: number }) {
  const store = await Store.open(); const m = mgr(store, reassert);
  const vh = m.get((await m.create({ type: "videohub", name: "VH", simulator: true }, "t")).id) as VideohubRouter;
  const at = m.get((await m.create({ type: "atem", name: "ATEM", simulator: true }, "t")).id) as AtemRouter;
  await m.start(); await waitFor(() => vh.engine.routerUp && at.engine.routerUp && at.map.d.length > 0);
  nameThem(vh, at);
  const in5 = at.videoPort(5);
  m.createTie({ name: "VH12-ATEM5", fromRouter: vh.row.id, fromDest: 11, toRouter: at.row.id, toSrc: in5, levels: "V" }, "t");
  const aux4 = vdByName(at.engine, "AUX4"), aux5 = vdByName(at.engine, "AUX5");
  at.engine.takeV(aux5.id, vsByName(at.engine, "BARS").id, undefined, "t"); await waitFor(() => at.engine.pending.size === 0);
  const r = m.systemTake({ router: at.row.id, vdest: aux4.id, srcRouter: vh.row.id, vsource: vsByName(vh.engine, "Input 3").id }, "t");
  expect(r.routed).toHaveLength(1);
  await waitFor(() => vh.sim!.routing[11] === 2 && at.snapshot()!.auxes[3].source === 5 && vh.engine.pending.size === 0 && at.engine.pending.size === 0);
  return { store, m, vh, at, aux4, aux5, in5 };
}
const quiet = (ms = 450) => new Promise((r) => setTimeout(r, ms));

describe("reassert system routes (setting, default off)", () => {
  it("off by default: an outside change stays flagged and is left alone; the setting persists", async () => {
    const { store, m, vh, at, aux4 } = await rig({ delayMs: 40 });
    expect(m.settings()).toMatchObject({ reassertSysRoutes: false });
    await vh.vh!.route(11, 7); await waitFor(() => vh.engine.tally[0][11] === 7);
    await quiet(); expect(vh.sim!.routing[11]).toBe(7);
    expect(m.flowState(at.row.id).sysRoutes[`${at.destPort(2004)}:0`].diverged).toBe(true);
    expect(() => m.setSettings({ reassertSysRoutes: "yes" as any }, "t")).toThrow(/true or false/);
    m.setSettings({ reassertSysRoutes: true }, "t");
    expect(mgr(store).settings()).toMatchObject({ reassertSysRoutes: true }); void aux4;
  });
  it("on: the diverged hop is re-sent (only that hop) and the route is whole again", async () => {
    const { m, vh, at } = await rig({ delayMs: 40 });
    const sent: string[] = []; m.on("change", (ev) => { if (ev?.type === "reassert") sent.push("x"); });
    m.setSettings({ reassertSysRoutes: true }, "t");
    await vh.vh!.route(11, 7);
    await waitFor(() => vh.sim!.routing[11] === 2 && vh.engine.pending.size === 0, 3000);
    await waitFor(() => !m.flowState(at.row.id).sysRoutes[`${at.destPort(2004)}:0`].diverged, 3000);
    expect(at.snapshot()!.auxes[3].source).toBe(5); // the ATEM hop was fine and not touched
    // turning it off again stops it
    m.setSettings({ reassertSysRoutes: false }, "t"); await vh.vh!.route(11, 6); await quiet(); expect(vh.sim!.routing[11]).toBe(6);
  });
  it("on: at most N reasserts per minute per route, then it is flagged with one alert (no fight loop)", async () => {
    const { m, vh, at } = await rig({ delayMs: 30, max: 2, windowMs: 60_000 });
    const alerts: string[] = []; m.on("change", (ev) => { if (ev?.type === "alert" && ev.kind === "reassert") alerts.push(ev.message); });
    m.setSettings({ reassertSysRoutes: true }, "t");
    for (let i = 0; i < 2; i++) { await vh.vh!.route(11, 7); await waitFor(() => vh.sim!.routing[11] === 2 && vh.engine.pending.size === 0, 3000); await quiet(120); }
    expect(alerts).toHaveLength(0);
    await vh.vh!.route(11, 7); await waitFor(() => vh.engine.tally[0][11] === 7); await quiet(500);
    expect(vh.sim!.routing[11]).toBe(7); expect(alerts).toHaveLength(1); expect(alerts[0]).toMatch(/after 2 reasserts/);
    expect(m.flowState(at.row.id).sysRoutes[`${at.destPort(2004)}:0`].diverged).toBe(true);
    await quiet(300); expect(alerts).toHaveLength(1);
  });
  it("on: a locked destination on the path is left alone", async () => {
    const { m, vh } = await rig({ delayMs: 30 });
    vh.engine.setLock(vdByName(vh.engine, "Output 12").id, "lock", "bob");
    m.setSettings({ reassertSysRoutes: true }, "t");
    await vh.vh!.route(11, 7); await waitFor(() => vh.engine.tally[0][11] === 7); await quiet(); expect(vh.sim!.routing[11]).toBe(7);
  });
});

describe("tally from every router", () => {
  it("TSL maps pick router + destination; tally follows a system route to its origin; UMD shows the origin's name", async () => {
    const { m, store, vh, at, aux4 } = await rig();
    const link = at.engine.createVSource("VH LINK", { 0: { t: "p", port: at.videoPort(5) } });
    const hub = new TslHub(m.tallySystem(), store); hub.start();
    const closers: (() => any)[] = [];
    try {
      const out12 = vdByName(vh.engine, "Output 12"), in3 = vsByName(vh.engine, "Input 3");
      // a destination only exists on its own router
      expect(() => hub.create({ name: "bad", protocol: "5.0", transport: "udp", direction: "in", listenPort: 0, inMap: [{ addr: 1, router: at.row.id, vdest: 999 }] }, "t")).toThrow(/unknown destination/);
      expect(() => hub.create({ name: "bad", protocol: "5.0", transport: "udp", direction: "in", listenPort: 0, inMap: [{ addr: 1, router: 99, vdest: 1 }] }, "t")).toThrow(/unknown router/);
      const dev = hub.create({ name: "Carbonite", protocol: "5.0", transport: "udp", direction: "in", listenPort: 0, inMap: [{ addr: 1, router: at.row.id, vdest: aux4.id }, { addr: 2, router: vh.row.id, vdest: out12.id }] }, "t");
      expect(dev.inMap.map((x) => x.router)).toEqual([at.row.id, vh.row.id]);
      await waitFor(() => !!hub.boundPort(dev.id));
      const sw = new TslSwitcherSim({ protocol: "5.0", transport: "udp", port: hub.boundPort(dev.id)! }); await sw.open(); closers.push(() => sw.close());
      // AUX4 is on air: Input 3 (origin, on the Videohub) and VH LINK (the tie's input on the ATEM) both get program tally
      await sw.send([{ addr: 1, pgm: true, pvw: false }]);
      await waitFor(() => hub.tallyBy.get(vh.row.id)?.src.get(in3.id) === "pgm");
      expect(hub.tallyBy.get(at.row.id)!.src.get(link.id)).toBe("pgm");
      expect(hub.tallyBy.get(at.row.id)!.dest.get(aux4.id)).toBe("pgm");
      expect(hub.tallyBy.get(vh.row.id)!.src.size).toBe(1);
      expect(hub.srcTally.size).toBe(0); // the default Ultrix has nothing on air
      expect(hub.outFor(aux4.id, true, at.row.id)).toMatchObject({ text: "Input 3", tally: "pgm" });
      expect(hub.tallyOf(vh.row.id).srcTally).toEqual({ [in3.id]: "pgm" });
      // preview on the Videohub output 12 alone: its own source, router-scoped
      await sw.send([{ addr: 1, pgm: false, pvw: false }, { addr: 2, pgm: false, pvw: true }]);
      await waitFor(() => hub.tallyBy.get(vh.row.id)?.src.get(in3.id) === "pvw");
      expect(hub.tallyBy.get(at.row.id)?.src.get(link.id)).toBeUndefined();
      // the route changes on the ATEM: tally leaves the Videohub source
      await sw.send([{ addr: 1, pgm: true, pvw: false }, { addr: 2, pgm: false, pvw: false }]);
      await waitFor(() => hub.tallyBy.get(vh.row.id)?.src.get(in3.id) === "pgm");
      at.engine.takeV(aux4.id, vsByName(at.engine, "BARS").id, undefined, "t");
      await waitFor(() => !hub.tallyBy.get(vh.row.id)?.src.has(in3.id) && hub.tallyBy.get(at.row.id)?.src.get(vsByName(at.engine, "BARS").id) === "pgm");
      expect(hub.outFor(aux4.id, true, at.row.id).text).toBe("BARS");
      // overrides are per router
      hub.setOverride(in3.id, "pvw", "t", vh.row.id); await waitFor(() => hub.tallyBy.get(vh.row.id)?.src.get(in3.id) === "pvw");
      expect(hub.overrides.size).toBe(0); expect(hub.snapshot().overridesBy).toEqual({ [`${vh.row.id}:${in3.id}`]: "pvw" });
      expect(() => hub.setOverride(in3.id, "pvw", "t", at.row.id)).toThrow(/unknown source/);
      // removing a router takes its destinations out of the maps
      await m.remove(at.row.id, "t"); hub.recompute();
      expect(hub.devices.get(dev.id)!.inMap.map((x) => x.router)).toEqual([vh.row.id]);
    } finally { for (const c of closers) await c(); await hub.stop(); }
  });
});
