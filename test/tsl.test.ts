import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Engine } from "../src/engine/engine.js";
import { Store } from "../src/engine/store.js";
import { importCsv, toCsv } from "../src/engine/csv.js";
import { encode31, decode31, decode31All, encode5, decode5, wrap5, Unwrap5, splitRaw5 } from "../src/tsl/codec.js";
import { TslHub } from "../src/tsl/hub.js";
import { CarboniteSim, TslDisplaySim, TslSwitcherSim } from "../src/tsl/sim.js";

describe("TSL codec", () => {
  it("3.1: address byte, tally bits, brightness, 16 padded ASCII chars", () => {
    const b = encode31({ address: 5, tally: [true, false, true, false], brightness: 3, text: "CAM 1" });
    expect(b.length).toBe(18); expect(b[0]).toBe(0x85); expect(b[1]).toBe(0b110101);
    expect(b.subarray(2).toString("latin1")).toBe("CAM 1           ");
    expect(decode31(b)).toEqual({ address: 5, tally: [true, false, true, false], brightness: 3, text: "CAM 1" });
    expect(() => encode31({ address: 127, tally: [false, false, false, false], brightness: 0, text: "" })).toThrow(/0–126/);
    const two = Buffer.concat([Buffer.from([0x01, 0x02]), b, encode31({ address: 0, tally: [false, true, false, false], brightness: 1, text: "A long name over sixteen" })]);
    const r = decode31All(two); expect(r.msgs.map((m) => m.address)).toEqual([5, 0]); expect(r.msgs[1].text).toBe("A long name over");
  });
  it("5.0: PBC/VER/FLAGS/SCREEN header, DMSG index/control/length/text, round trip incl. UTF-16", () => {
    const [p] = encode5(3, [{ index: 1001, text: "CAM 1", brightness: 3, tally: { rh: 1, text: 2, lh: 3 } }]);
    expect(p.readUInt16LE(0)).toBe(p.length - 2); expect(p[2]).toBe(0); expect(p[3]).toBe(0); expect(p.readUInt16LE(4)).toBe(3);
    expect(p.readUInt16LE(6)).toBe(1001); expect(p.readUInt16LE(8)).toBe(1 | (2 << 2) | (3 << 4) | (3 << 6)); expect(p.readUInt16LE(10)).toBe(5);
    expect(decode5(p)).toEqual({ screen: 3, msgs: [{ index: 1001, text: "CAM 1", brightness: 3, tally: { rh: 1, text: 2, lh: 3 } }] });
    const [u] = encode5(0xffff, [{ index: 2, text: "Kamera ü", brightness: 1, tally: { rh: 0, text: 0, lh: 0 } }], { unicode: true });
    expect(u[3]).toBe(1); expect(decode5(u)!.msgs[0].text).toBe("Kamera ü");
    const many = encode5(0, Array.from({ length: 200 }, (_, i) => ({ index: i, text: "X".repeat(20), brightness: 3, tally: { rh: 0 as const, text: 0 as const, lh: 0 as const } })));
    expect(many.length).toBeGreaterThan(1); expect(many.every((x) => x.length <= 2048)).toBe(true);
    expect(many.flatMap((x) => decode5(x)!.msgs).length).toBe(200);
  });
  it("5.0 TCP: DLE/STX wrapper with DLE stuffing, stream reassembly across chunks; raw length-prefixed too", () => {
    const [p] = encode5(0, [{ index: 0xfe, text: "þþ", brightness: 3, tally: { rh: 1, text: 0, lh: 0 } }]); // 0xFE bytes in index and text
    const w = wrap5(p); expect([w[0], w[1]]).toEqual([0xfe, 0x02]); expect(w.length).toBe(2 + p.length + p.filter((x) => x === 0xfe).length);
    const u = new Unwrap5(); const stream = Buffer.concat([w, w]); const got: Buffer[] = [];
    for (let i = 0; i < stream.length; i += 3) got.push(...u.push(stream.subarray(i, i + 3)));
    expect(got.length).toBe(2); expect(got[0].equals(p)).toBe(true); expect(decode5(got[1])!.msgs[0].index).toBe(0xfe);
    const r = splitRaw5(Buffer.concat([p, p.subarray(0, 4)])); expect(r.pkts.length).toBe(1); expect(r.rest.length).toBe(4);
  });
});

class FakeRouter { engine?: Engine; async connectXpt(l: number, d: number, s: number) { queueMicrotask(() => this.engine!.onConnected(l, d, s)); } }
const all = (p: number) => Object.fromEntries(Array.from({ length: 17 }, (_, l) => [l, { t: "p" as const, port: p }]));
const wait = async (fn: () => boolean, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };
let e: Engine, store: Store, hub: TslHub; const closers: (() => any)[] = [];
beforeEach(async () => { store = await Store.open(); const r = new FakeRouter(); e = new Engine(store, r, { sources: 32, dests: 32, levels: 17 }); r.engine = e; hub = new TslHub(e, store); hub.start(); });
afterEach(async () => { for (const c of closers.splice(0)) await c(); await hub.stop(); });
const vd = (name: string, d: number) => e.createVDest(name, Object.fromEntries(Array.from({ length: 17 }, (_, l) => [l, d])));

describe("UMD names", () => {
  it("falls back to the name; virtuals have their own; a bus shows what is routed into it; CSV round-trips", async () => {
    const cam = e.createVSource("CAM 1", all(0)), vt = e.createVSource("VT 1", all(1));
    expect(e.umdName(cam.id)).toBe("CAM 1"); e.setUmd(cam.id, "Wide"); expect(e.umdName(cam.id)).toBe("Wide");
    const vir = e.createVSource("SHOW", { 0: { t: "v", id: vt.id } }, "u", "virtual"); expect(e.umdName(vir.id)).toBe("SHOW"); e.setUmd(vir.id, "Show A"); expect(e.umdName(vir.id)).toBe("Show A");
    const bus = e.createSubscription("PGM"); expect(e.umdName(bus.id)).toBe("");
    e.routeToSubscription(bus.id, cam.id, undefined, "u"); expect(e.umdName(bus.id)).toBe("Wide");
    expect(() => e.setUmd(bus.id, "x")).toThrow(/routed into it/);
    const csv = toCsv(e, "sources"); expect(csv.split("\n")[0]).toBe("name,ultrix_id,levels,umd_name"); expect(csv).toMatch(/CAM 1,1,.*,Wide/);
    expect(importCsv(e, "sources", "name,ultrix_id,levels,umd_name\nVT 1,2,all,Replay\n").ok).toBe(true); expect(e.umdName(vt.id)).toBe("Replay");
    expect(toCsv(e, "virtuals").split("\n")[0]).toMatch(/,umd_name$/);
    e.setUmd(cam.id, ""); expect(e.umdName(cam.id)).toBe("CAM 1");
  });
});

describe("TSL hub", () => {
  it("tally IN (5.0 UDP): program/preview resolve through bus + virtual to logical sources; OR across devices; overrides", async () => {
    const cam1 = e.createVSource("CAM 1", all(0)), cam2 = e.createVSource("CAM 2", all(1)), cam3 = e.createVSource("CAM 3", all(2));
    const pgmBus = e.createSubscription("PGM BUS"); const sw1 = vd("SW IN 1", 0), sw2 = vd("SW IN 2", 1), sw3 = vd("SW IN 3", 2);
    const vir = e.createVSource("SPLIT", { 0: { t: "v", id: cam2.id }, 1: { t: "v", id: cam3.id } }, "u", "virtual");
    e.routeToSubscription(pgmBus.id, cam1.id, undefined, "u"); e.takeV(sw1.id, pgmBus.id, undefined, "u"); e.takeV(sw2.id, vir.id, undefined, "u"); e.takeV(sw3.id, cam3.id, undefined, "u");
    await new Promise((r) => setTimeout(r, 20));
    const a = hub.create({ name: "Carbonite", protocol: "5.0", transport: "udp", direction: "in", listenPort: 0, inMap: [{ addr: 1, vdest: sw1.id }, { addr: 2, vdest: sw2.id }] }, "t");
    const b = hub.create({ name: "Other", protocol: "3.1", transport: "udp", direction: "in", listenPort: 0, pgmBit: 2, pvwBit: 1, inMap: [{ addr: 3, vdest: sw3.id }] }, "t");
    await wait(() => !!hub.boundPort(a.id) && !!hub.boundPort(b.id));
    const s1 = new TslSwitcherSim({ protocol: "5.0", transport: "udp", port: hub.boundPort(a.id)! }); await s1.open(); closers.push(() => s1.close());
    const s2 = new TslSwitcherSim({ protocol: "3.1", transport: "udp", port: hub.boundPort(b.id)!, pgmBit: 2, pvwBit: 1 }); await s2.open(); closers.push(() => s2.close());
    await s1.send([{ addr: 1, pgm: true, pvw: false }, { addr: 2, pgm: false, pvw: true }]);
    await wait(() => hub.srcTally.get(cam1.id) === "pgm" && hub.srcTally.get(cam2.id) === "pvw");
    expect(hub.srcTally.get(pgmBus.id)).toBe("pgm"); expect(hub.srcTally.get(vir.id)).toBe("pvw"); expect(hub.srcTally.get(cam3.id)).toBe("pvw"); // split virtual: cam3 on one level
    expect(hub.destTally.get(sw1.id)).toBe("pgm");
    await s2.send([{ addr: 3, pgm: true, pvw: false }]); await wait(() => hub.srcTally.get(cam3.id) === "both"); // OR across devices
    // re-route the bus: tally moves with it
    e.routeToSubscription(pgmBus.id, cam2.id, undefined, "u"); await wait(() => hub.srcTally.get(cam2.id) === "both" && !hub.srcTally.has(cam1.id));
    hub.setOverride(cam1.id, "pvw", "t"); await wait(() => hub.srcTally.get(cam1.id) === "pvw");
    hub.setOverride(cam2.id, "off", "t"); await wait(() => !hub.srcTally.has(cam2.id));
    hub.clearOverrides("t"); await wait(() => hub.srcTally.get(cam2.id) === "both" && !hub.srcTally.has(cam1.id));
    expect(hub.seen(a.id).map((x) => x.addr)).toEqual([1, 2]);
  });
  for (const [protocol, transport] of [["5.0", "udp"], ["5.0", "tcp"], ["3.1", "udp"], ["3.1", "tcp"]] as const)
    it(`UMD + tally OUT (${protocol} ${transport}): name of the source on the destination, its tally, live updates`, async () => {
      const cam1 = e.createVSource("CAM 1", all(0)), cam2 = e.createVSource("CAM 2", all(1)); e.setUmd(cam2.id, "Jib");
      const mv1 = vd("MV 1", 10), mv2 = vd("MV 2", 11), sw = vd("SW 1", 12);
      e.takeV(mv1.id, cam1.id, undefined, "u"); e.takeV(sw.id, cam1.id, undefined, "u"); await new Promise((r) => setTimeout(r, 20));
      const disp = new TslDisplaySim({ protocol, transport, port: 0 }); const port = await disp.listen(); closers.push(() => disp.close());
      hub.create({ name: "Ultrix MV", protocol, transport, direction: "out", host: "127.0.0.1", port, outMap: [{ addr: 1, vdest: mv1.id }, { addr: 2, vdest: mv2.id }] }, "t");
      await wait(() => disp.state.get(1)?.text === "CAM 1" && disp.state.has(2));
      expect(disp.state.get(2)!.text).toBe(""); expect(disp.state.get(1)!.pgm).toBe(false);
      hub.setOverride(cam1.id, "pgm", "t"); await wait(() => disp.state.get(1)!.pgm === true);
      e.takeV(mv2.id, cam2.id, undefined, "u"); await wait(() => disp.state.get(2)?.text === "Jib");
      e.setUmd(cam2.id, "Jib 2"); await wait(() => disp.state.get(2)?.text === "Jib 2");
      if (transport === "tcp") { disp.kick(); disp.state.clear(); await wait(() => disp.state.get(1)?.text === "CAM 1", 5000); } // reconnects and resends
      expect(hub.status()[0].out!.error === null || transport === "tcp").toBe(true);
    });
  for (const protocol of ["3.1", "5.0"] as const)
    it(`direction both (Carbonite, ${protocol}): tally in on its addresses, UMD names back out on the same map, no tally echoed`, async () => {
      const cam1 = e.createVSource("CAM 1", all(0)), cam2 = e.createVSource("CAM 2", all(1)); e.setUmd(cam1.id, "Wide");
      const in1 = vd("CARB IN 1", 20), in2 = vd("CARB IN 2", 21);
      e.takeV(in1.id, cam1.id, undefined, "u"); e.takeV(in2.id, cam2.id, undefined, "u"); await new Promise((r) => setTimeout(r, 20));
      // first: in-port unknown until bound, so create, then point the sim at it
      const carbProbe = new CarboniteSim({ protocol, tallyTransport: "udp", nexusPort: 1 }); const namePort = await carbProbe.names.listen(); closers.push(() => carbProbe.close());
      const dev = hub.create({ name: "Carbonite", protocol, transport: "udp", outTransport: "tcp", direction: "both", host: "127.0.0.1", listenPort: 0, port: namePort, pgmBit: 2, pvwBit: 1, inMap: [{ addr: 1, vdest: in1.id }, { addr: 2, vdest: in2.id }] }, "t");
      expect(dev.sendTally).toBe(false); expect(dev.outUsesInMap).toBe(true); expect(dev.outTransport).toBe("tcp");
      await wait(() => !!hub.boundPort(dev.id));
      const carb = new TslSwitcherSim({ protocol, transport: "udp", port: hub.boundPort(dev.id)!, pgmBit: 2, pvwBit: 1 }); await carb.open(); closers.push(() => carb.close());
      const names = carbProbe.names;
      await wait(() => names.state.get(1)?.text === "Wide" && names.state.get(2)?.text === "CAM 2");
      await carb.send([{ addr: 1, pgm: true, pvw: false, text: "Wide" }, { addr: 2, pgm: false, pvw: true, text: "CAM 2" }]);
      await wait(() => hub.srcTally.get(cam1.id) === "pgm" && hub.srcTally.get(cam2.id) === "pvw");
      await new Promise((r) => setTimeout(r, 150));
      expect(names.state.get(1)!.raw).toBe(0); expect(names.state.get(2)!.raw).toBe(0); // no tally echoed back
      const before = names.packets;
      await carb.send([{ addr: 1, pgm: false, pvw: true }]); await wait(() => hub.srcTally.get(cam1.id) === "pvw");
      await new Promise((r) => setTimeout(r, 150)); expect(names.packets).toBe(before); // tally changes do not trigger name traffic
      e.takeV(in2.id, cam1.id, undefined, "u"); await wait(() => names.state.get(2)?.text === "Wide"); // reroute → new name on that input
      e.setUmd(cam1.id, "Wide 2"); await wait(() => names.state.get(1)?.text === "Wide 2" && names.state.get(2)?.text === "Wide 2");
      hub.update(dev.id, { sendTally: true }, "t"); await wait(() => (names.state.get(1)?.raw ?? 0) !== 0, 4000); // optional tally out
    });
  it("Carbonite frame IP ≠ names IP: tally accepted from any source unless 'accept from' is set; packet log shows source + unmatched; monitor ports", async () => {
    const in1 = vd("CARB IN 1", 20);
    const dev = hub.create({ name: "Carbonite", protocol: "3.1", transport: "udp", direction: "both", outTransport: "tcp", host: "10.255.255.1", port: 5727, listenPort: 0, pgmBit: 2, pvwBit: 1, inMap: [{ addr: 1, vdest: in1.id }] }, "t");
    expect(dev.inFrom).toBe(""); // both: names go to host, tally accepted from anywhere
    await wait(() => !!hub.boundPort(dev.id));
    const sw = new TslSwitcherSim({ protocol: "3.1", transport: "udp", port: hub.boundPort(dev.id)!, pgmBit: 2, pvwBit: 1 }); await sw.open(); closers.push(() => sw.close());
    await sw.send([{ addr: 1, pgm: true, pvw: false }]);
    await wait(() => hub.seen(dev.id).length === 1);
    expect(hub.seen(dev.id)[0].from).toMatch(/^127\.0\.0\.1:\d+$/);
    let l = hub.log().entries[0]; expect(l.proto).toBe("3.1"); expect(l.addrs).toEqual([1]); expect(l.matched).toEqual(["Carbonite"]); expect(l.from).toMatch(/^127\.0\.0\.1:/);
    hub.update(dev.id, { inFrom: "10.9.9.9" }, "t"); hub.clearLog();
    await sw.send([{ addr: 2, pgm: true, pvw: false }]);
    await wait(() => hub.log().entries.length === 1);
    l = hub.log().entries[0]; expect(l.matched).toEqual([]); expect(hub.seen(dev.id).some((x) => x.addr === 2)).toBe(false); // filtered, but still visible in the log
    // an "in" device keeps its old host filter on upgrade
    const legacy = hub.create({ name: "Old", protocol: "5.0", transport: "udp", direction: "in", host: "10.1.1.1", listenPort: 0 }, "t"); expect(legacy.inFrom).toBe("10.1.1.1");
    // monitor port: listen-only, logged as unmatched
    const free = await new Promise<number>((res) => { const s = require("node:dgram").createSocket("udp4"); s.bind(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
    hub.addMonitor("udp", free); hub.clearLog();
    const m = new TslSwitcherSim({ protocol: "5.0", transport: "udp", port: free }); await m.open(); closers.push(() => m.close());
    await m.send([{ addr: 7, pgm: true, pvw: false }]);
    await wait(() => hub.log().entries.length === 1);
    l = hub.log().entries[0]; expect(l.listener).toBe(`UDP ${free}`); expect(l.proto).toBe("5.0"); expect(l.addrs).toEqual([7]); expect(l.matched).toEqual([]);
    expect(hub.log().monitors).toEqual([{ transport: "udp", port: free, error: null }]);
    await hub.removeMonitor("udp", free); expect(hub.log().monitors).toEqual([]);
  });
  it("persists devices, validates input, alerts when TCP out cannot connect", async () => {
    const d = vd("MV 1", 0);
    expect(() => hub.create({ name: "x", direction: "out", inMap: [] }, "t")).toThrow(/IP/);
    expect(() => hub.create({ name: "x", protocol: "3.1", inMap: [{ addr: 200, vdest: d.id }] }, "t")).toThrow(/0–126/);
    const alerts: any[] = []; e.on("change", (ev: any) => ev.type === "alert" && alerts.push(ev));
    const dev = hub.create({ name: "Dead MV", protocol: "5.0", transport: "tcp", direction: "out", host: "127.0.0.1", port: 1, outMap: [{ addr: 1, vdest: d.id }] }, "t");
    expect(dev.listenPort).toBe(5729);
    await wait(() => alerts.length > 0); expect(alerts[0]).toMatchObject({ kind: "tsl", severity: "error", key: `tsl|${dev.id}` }); expect(alerts[0].message).toMatch(/Dead MV.*TCP 127\.0\.0\.1:1/);
    const again = new TslHub(e, store); expect([...again.devices.values()].map((x) => x.name)).toEqual(["Dead MV"]);
    e.deleteVDest(d.id, "t"); hub.recompute(); expect(hub.devices.get(dev.id)!.outMap).toEqual([]);
  });
});
