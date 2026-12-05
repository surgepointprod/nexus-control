// Tally from an ATEM's own program / preview buses (+ keyers, DSKs, transitions), combined vs per M/E, through tie lines,
// and out to a TSL 3.1 display.
import { describe, it, expect, afterEach } from "vitest";
import { Store } from "../src/engine/store.js";
import { RouterManager } from "../src/routers/manager.js";
import { AtemRouter, VideohubRouter } from "../src/routers/bmd.js";
import { FakeAtem } from "../src/atem/fake.js";
import { TslHub } from "../src/tsl/hub.js";
import { TslDisplaySim, TslSwitcherSim } from "../src/tsl/sim.js";

const wait = async (fn: () => boolean, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 15)); } };
const open: RouterManager[] = []; const hubs: TslHub[] = []; const closers: (() => any)[] = [];
afterEach(async () => { for (const h of hubs.splice(0)) await h.stop(); for (const c of closers.splice(0)) await c(); for (const m of open.splice(0)) await m.stop(); });

async function rig(opts: { atem?: Record<string, unknown>; vh?: boolean } = {}) {
  const store = await Store.open(); let fake!: FakeAtem;
  const m = new RouterManager(store, { ultrix: { host: "127.0.0.1", port: 1, sources: 8, dests: 8, levels: 17 }, bmd: { atemFactory: () => (fake = new FakeAtem()), videohub: { reconnectMinMs: 50 } }, log: () => {} }); open.push(m);
  const at = m.get((await m.create({ type: "atem", name: "ATEM", host: "10.0.0.9", ...opts.atem }, "t")).id) as AtemRouter;
  const vh = opts.vh ? m.get((await m.create({ type: "videohub", name: "VH", simulator: true }, "t")).id) as VideohubRouter : undefined;
  await m.start(); await wait(() => at.engine.routerUp && at.map.d.length > 0 && (!vh || vh.engine.routerUp));
  const src = (name: string, id: number) => at.engine.createVSource(name, { 0: { t: "p", port: at.videoPort(id) } });
  const hub = new TslHub(m.tallySystem(), store); hub.start(); hubs.push(hub);
  const tally = (router: number, id: number) => hub.tallyBy.get(router)?.src.get(id);
  return { store, m, at, vh, fake, hub, src, tally };
}

describe("tally from the ATEM's program / preview buses", () => {
  it("on by default (new and existing routers): program red, preview green, mapped Sources and Virtuals light up; the option turns it off", async () => {
    const { m, at, src, tally } = await rig();
    expect(m.info(at).config).toMatchObject({ tally: true, tallyKeyers: true });
    const cam1 = src("CAM 1", 1), cam2 = src("CAM 2", 2), cam3 = src("CAM 3", 3), cam4 = src("CAM 4", 4);
    const full = at.engine.createVSource("CAM 1 FULL", { 0: { t: "v", id: cam1.id } }, "t", "virtual");
    // fake: M/E 1 program CAM1 preview CAM2; M/E 2 program CAM2 preview CAM3
    await wait(() => tally(at.row.id, cam1.id) === "pgm");
    expect(tally(at.row.id, cam2.id)).toBe("both"); expect(tally(at.row.id, cam3.id)).toBe("pvw"); expect(tally(at.row.id, cam4.id)).toBeUndefined();
    expect(tally(at.row.id, full.id)).toBe("pgm");
    // a router stored before the option existed has no flag in its config: that means on
    delete (at.row.config as any).tally; delete (at.row.config as any).tallyKeyers;
    expect(m.info(at).config).toMatchObject({ tally: true, tallyKeyers: true }); expect(at.tallyPorts()).not.toBeNull();
    await m.update(at.row.id, { tally: false }, "t");
    expect(m.info(at).config).toMatchObject({ tally: false, tallyKeyers: true });
    await wait(() => tally(at.row.id, cam1.id) === undefined);
    await m.update(at.row.id, { tally: true }, "t"); await wait(() => tally(at.row.id, cam1.id) === "pgm");
  });
  it("follows a cut on the switcher, and an unmapped program input lights nothing", async () => {
    const { at, src, tally, fake } = await rig();
    const cam1 = src("CAM 1", 1), cam2 = src("CAM 2", 2), cam7 = src("CAM 7", 7);
    await wait(() => tally(at.row.id, cam1.id) === "pgm");
    await fake.changeProgramInput(7, 0); await fake.changePreviewInput(1, 0);
    await wait(() => tally(at.row.id, cam7.id) === "pgm" && tally(at.row.id, cam1.id) === "pvw");
    expect(tally(at.row.id, cam2.id)).toBe("pgm"); // still M/E 2's program
    await fake.changeProgramInput(15, 0); // no such source mapped (and not even an aux-capable port): nothing lights, nothing breaks
    await wait(() => tally(at.row.id, cam7.id) === undefined);
  });
  it("keyers and DSKs on air are program (a luma key's cut too); the sub-option turns them off", async () => {
    const { m, at, src, tally, fake } = await rig();
    const cam4 = src("CAM 4", 4), cam5 = src("CAM 5", 5), cam6 = src("CAM 6", 6), cam8 = src("CAM 8", 8), bars = src("BARS", 1000);
    fake.setKeyer(0, 0, { onAir: true, fill: 4, cut: 8, type: 0 });            // luma key on M/E 1: fill + cut
    fake.setKeyer(0, 1, { onAir: false, fill: 6 });                             // not on air
    fake.setDsk(0, { onAir: true, fill: 5, cut: 1000 });                        // DSK 1 on air
    await wait(() => tally(at.row.id, cam4.id) === "pgm");
    expect(tally(at.row.id, cam8.id)).toBe("pgm"); expect(tally(at.row.id, cam5.id)).toBe("pgm"); expect(tally(at.row.id, bars.id)).toBe("pgm");
    expect(tally(at.row.id, cam6.id)).toBeUndefined();
    fake.setKeyer(0, 0, { type: 1 });                                           // chroma key: the cut source is not used
    await wait(() => tally(at.row.id, cam8.id) === undefined); expect(tally(at.row.id, cam4.id)).toBe("pgm");
    fake.setDsk(0, { onAir: false, inTransition: true });                       // DSK mid-transition: both buses
    await wait(() => tally(at.row.id, cam5.id) === "both");
    fake.setDsk(0, { inTransition: false }); await wait(() => tally(at.row.id, cam5.id) === undefined);
    fake.setDsk(0, { onAir: true }); await wait(() => tally(at.row.id, cam5.id) === "pgm");
    await m.update(at.row.id, { tallyKeyers: false }, "t");
    await wait(() => tally(at.row.id, cam4.id) === undefined && tally(at.row.id, cam5.id) === undefined);
    expect(m.info(at).config).toMatchObject({ tally: true, tallyKeyers: false });
  });
  it("a transition in progress shows both sources on both buses", async () => {
    const { at, src, tally, fake } = await rig();
    const cam1 = src("CAM 1", 1), cam2 = src("CAM 2", 2), cam3 = src("CAM 3", 3);
    await wait(() => tally(at.row.id, cam1.id) === "pgm");
    expect(tally(at.row.id, cam1.id)).toBe("pgm");
    fake.setTransition(0, true);
    await wait(() => tally(at.row.id, cam1.id) === "both"); expect(tally(at.row.id, cam2.id)).toBe("both"); expect(tally(at.row.id, cam3.id)).toBe("pvw");
    fake.setTransition(0, false); await wait(() => tally(at.row.id, cam1.id) === "pgm");
  });
  it("ORs with TSL-in tally, and overrides win", async () => {
    const { at, src, tally, hub } = await rig();
    const cam1 = src("CAM 1", 1), cam3 = src("CAM 3", 3), cam9 = src("CAM 9", 9);
    const aux9 = at.engine.createVDest("AUX9", { 0: at.destPort(2009) });
    at.engine.takeV(aux9.id, cam9.id, undefined, "t"); await wait(() => at.engine.pending.size === 0);
    const dev = hub.create({ name: "Sw", protocol: "5.0", transport: "udp", direction: "in", listenPort: 0, inMap: [{ addr: 1, router: at.row.id, vdest: aux9.id }] }, "t");
    await wait(() => !!hub.boundPort(dev.id));
    const sw = new TslSwitcherSim({ protocol: "5.0", transport: "udp", port: hub.boundPort(dev.id)! }); await sw.open(); closers.push(() => sw.close());
    await sw.send([{ addr: 1, pgm: false, pvw: true }]);
    await wait(() => tally(at.row.id, cam9.id) === "pvw" && tally(at.row.id, cam1.id) === "pgm");
    await sw.send([{ addr: 1, pgm: true, pvw: false }]);
    hub.setOverride(cam3.id, "pgm", "t", at.row.id); // cam 3 is preview on the ATEM; forced to program it becomes both
    await wait(() => tally(at.row.id, cam9.id) === "pgm" && tally(at.row.id, cam3.id) === "both");
    hub.setOverride(cam1.id, "off", "t", at.row.id); await wait(() => tally(at.row.id, cam1.id) === undefined);
  });
  it("tally follows the tie line back to the origin: the Videohub source (and its Virtual) on air through an ATEM input", async () => {
    const { m, at, vh, src, tally, fake } = await rig({ vh: true });
    const v = vh!; const in3 = v.engine.createVSource("Input 3", { 0: { t: "p", port: 2 } }), in4 = v.engine.createVSource("Input 4", { 0: { t: "p", port: 3 } });
    const vir = v.engine.createVSource("GUEST", { 0: { t: "v", id: in3.id } }, "t", "virtual");
    v.engine.createVDest("OUT 12", { 0: 11 });
    const link = src("VH LINK", 5), cam1 = src("CAM 1", 1); void cam1;
    m.createTie({ name: "VH12-ATEM5", fromRouter: v.row.id, fromDest: 11, toRouter: at.row.id, toSrc: at.videoPort(5), levels: "V" }, "t");
    const aux = at.engine.createVDest("AUX4", { 0: at.destPort(2004) });
    m.systemTake({ router: at.row.id, vdest: aux.id, srcRouter: v.row.id, vsource: in3.id }, "t");
    await wait(() => v.sim!.routing[11] === 2 && v.engine.pending.size === 0 && at.engine.pending.size === 0);
    expect(tally(v.row.id, in3.id)).toBeUndefined();
    await fake.changeProgramInput(5, 0); await fake.changePreviewInput(1, 0);
    await wait(() => tally(v.row.id, in3.id) === "pgm");
    expect(tally(v.row.id, vir.id)).toBe("pgm"); expect(tally(at.row.id, link.id)).toBe("pgm"); expect(tally(v.row.id, in4.id)).toBeUndefined();
    // the tie now carries another Videohub source: tally leaves Input 3 and goes to Input 4
    await v.vh!.route(11, 3); await wait(() => tally(v.row.id, in4.id) === "pgm" && tally(v.row.id, in3.id) === undefined);
    fake.setTransition(0, true); await wait(() => tally(v.row.id, in4.id) === "both");
  });
});

describe("combined vs per M/E", () => {
  it("combined: any M/E counts. Per M/E: the chosen M/Es drive the shared tally, and every M/E is also listed on its own", async () => {
    const { m, at, src, hub, tally } = await rig();
    const cam1 = src("CAM 1", 1), cam2 = src("CAM 2", 2), cam3 = src("CAM 3", 3);
    await wait(() => tally(at.row.id, cam2.id) === "both");
    expect(m.settings()).toMatchObject({ tallySplit: "combined", tallyMes: [] });
    expect(hub.snapshot().srcTallyMe).toEqual({}); // nothing split while combined
    m.setSettings({ tallySplit: "perMe", tallyMes: [1] }, "t");           // only M/E 2 drives the shared tally
    await wait(() => tally(at.row.id, cam1.id) === undefined);
    expect(tally(at.row.id, cam2.id)).toBe("pgm"); expect(tally(at.row.id, cam3.id)).toBe("pvw");
    const me = hub.tallyOf(at.row.id).srcTallyMe;
    expect(me[0]).toEqual({ [cam1.id]: "pgm", [cam2.id]: "pvw" }); expect(me[1]).toEqual({ [cam2.id]: "pgm", [cam3.id]: "pvw" });
    m.setSettings({ tallyMes: [] }, "t"); await wait(() => tally(at.row.id, cam1.id) === "pgm" && tally(at.row.id, cam2.id) === "both"); // none picked = all
    m.setSettings({ tallyMes: [0, 1] }, "t"); expect(m.settings().tallyMes).toEqual([0, 1]);
    m.setSettings({ tallySplit: "combined" }, "t"); await wait(() => Object.keys(hub.tallyOf(at.row.id).srcTallyMe).length === 0);
    expect(() => m.setSettings({ tallySplit: "x" as any }, "t")).toThrow(/combined or perMe/);
    expect(() => m.setSettings({ tallyMes: ["a"] as any }, "t")).toThrow(/M\/E numbers/);
  });
  it("TSL 3.1 out: two addresses on the same source carry different M/Es; combined ignores the picker; bits are program / preview", async () => {
    const { m, at, src, hub, fake } = await rig();
    const cam2 = src("CAM 2", 2);
    const mk = (n: number, port: number) => at.engine.createVDest(`MV ${n}`, { 0: port });
    const mv1 = mk(1, at.destPort(2001)), mv2 = mk(2, at.destPort(2002)), mv3 = mk(3, at.destPort(2003));
    for (const d of [mv1, mv2, mv3]) at.engine.takeV(d.id, cam2.id, undefined, "t");
    await wait(() => at.engine.pending.size === 0);
    const disp = new TslDisplaySim({ protocol: "3.1", transport: "udp", port: 0 }); const port = await disp.listen(); closers.push(() => disp.close());
    const dev = hub.create({ name: "Decimator", protocol: "3.1", transport: "udp", direction: "out", host: "127.0.0.1", port, outMap: [
      { addr: 1, router: at.row.id, vdest: mv1.id, me: 0 }, { addr: 2, router: at.row.id, vdest: mv2.id, me: 1 }, { addr: 3, router: at.row.id, vdest: mv3.id }] }, "t");
    expect(dev.outMap.map((x) => x.me)).toEqual([0, 1, null]);
    // combined (default): CAM 2 is program on M/E 2 and preview on M/E 1 = both on every address, whatever the picker says
    await wait(() => [1, 2, 3].every((a) => disp.state.get(a)?.text === "CAM 2" && disp.state.get(a)!.raw === 3));
    m.setSettings({ tallySplit: "perMe" }, "t");
    await wait(() => disp.state.get(1)!.raw === 2 && disp.state.get(2)!.raw === 1 && disp.state.get(3)!.raw === 3);
    expect(disp.state.get(1)).toMatchObject({ pgm: false, pvw: true });   // M/E 1: CAM 2 is preview
    expect(disp.state.get(2)).toMatchObject({ pgm: true, pvw: false });   // M/E 2: CAM 2 is program
    // a cut on M/E 1 changes only the address that carries M/E 1
    await fake.changeProgramInput(2, 0); await fake.changePreviewInput(3, 0);
    await wait(() => disp.state.get(1)!.raw === 1);
    expect(disp.state.get(2)!.raw).toBe(1); expect(disp.state.get(3)!.raw).toBe(1);
    // a row can pick an M/E that has nothing on it
    hub.update(dev.id, { outMap: [{ addr: 1, router: at.row.id, vdest: mv1.id, me: 1 }, { addr: 2, router: at.row.id, vdest: mv2.id, me: 0 }] }, "t");
    await wait(() => disp.state.get(1)!.raw === 1 && disp.state.get(2)!.raw === 1);
    expect(() => hub.update(dev.id, { outMap: [{ addr: 1, router: at.row.id, vdest: mv1.id, me: 99 }] }, "t")).toThrow(/M\/E must be/);
  });
});
