// REST + live state for multiple routers through the real server (built-in simulators; no hardware).
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { buildApp } from "../src/server/app.js";
import { audioId } from "../src/atem/device.js";
import { FakeAtem } from "../src/atem/fake.js";
import { constellationXml, fullId } from "./fixtures/atem-mapping.js";

const waitFor = async (fn: () => Promise<boolean> | boolean, ms = 5000) => { const t = Date.now(); while (!(await fn())) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 25)); } };
let app: Awaited<ReturnType<typeof buildApp>>; let base = ""; let token = "";
const call = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(base + p, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error ?? r.status), { status: r.status }); return j;
};
const rstate = (id: number) => call("GET", `/api/routers/${id}/state`);
const byName = (xs: any[], n: string) => xs.find((x) => x.name === n);

beforeAll(async () => {
  app = await buildApp({ routerHost: "127.0.0.1", routerPort: 1, sources: 8, dests: 8, levels: 17, httpPort: 0, user: "admin", password: "surge", host: "127.0.0.1", useSimulator: true, simPort: 0, atemFactory: () => new FakeAtem(), videohub: { reconnectMinMs: 50 } });
  const port = await app.start(); base = `http://127.0.0.1:${port}`;
  token = (await (await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "surge" }) })).json()).token;
});
afterAll(async () => { await app.stop(); });

describe("routers API", () => {
  let vh = 0, at = 0;
  it("version advertises the features; the default router is the Ultrix", async () => {
    const v = await (await fetch(base + "/api/version")).json();
    expect(v.features).toEqual(expect.arrayContaining(["routers", "videohub", "atem", "atemAudioRouting", "tieLines", "systemTake", "tallyAllRouters", "reassertSetting", "atemTally", "tallyPerMe"]));
    const rs = await call("GET", "/api/routers");
    expect(rs.map((r: any) => [r.id, r.type, r.name, r.default])).toEqual([[1, "ultrix", "Ultrix", true]]);
    // old (default-router) and router-scoped endpoints are the same router
    const a = await call("POST", "/api/vsources", { name: "CAM 1", levels: { 0: { t: "p", port: 0 } } });
    expect(byName((await rstate(1)).vsources, "CAM 1").id).toBe(a.id);
    expect((await call("GET", "/api/state")).routers).toHaveLength(1);
  });
  const vsrc = (rid: number, name: string, levels: Record<number, number>) => call("POST", `/api/routers/${rid}/vsources`, { name, levels: Object.fromEntries(Object.entries(levels).map(([l, port]) => [l, { t: "p", port }])) });
  const vdst = (rid: number, name: string, levels: Record<number, number>) => call("POST", `/api/routers/${rid}/vdests`, { name, levels });
  it("Videohub router: ports by number only, take through the grid endpoint, labels", async () => {
    vh = (await call("POST", "/api/routers", { type: "videohub", name: "VH 40", simulator: true })).id;
    await waitFor(async () => (await rstate(vh)).routerUp === true && (await rstate(vh)).size.dests === 40);
    let s = await rstate(vh);
    expect(s.levels).toEqual(["V"]); expect(s.vsources).toEqual([]); expect(s.vdests).toEqual([]); // nothing named from the device
    const o6 = await vdst(vh, "Output 6", { 0: 5 }), i13 = await vsrc(vh, "Input 13", { 0: 12 }); await vsrc(vh, "Input 3", { 0: 2 });
    s = await rstate(vh);
    const r = await call("POST", `/api/routers/${vh}/take`, { vdest: o6.id, vsource: i13.id });
    expect(r.routed).toHaveLength(1);
    await waitFor(async () => (await rstate(vh)).tally?.[0]?.[5] === 12);
    await call("PATCH", `/api/routers/${vh}/vsources/${i13.id}`, { name: "CAM 13" });
    expect(await call("POST", `/api/routers/${vh}/videohub/push-labels`)).toEqual({ sent: 1 });
    await expect(call("POST", `/api/routers/1/videohub/push-labels`)).rejects.toThrow(/not a Videohub/);
    // CSV is per router
    const csv = await (await fetch(`${base}/api/routers/${vh}/config/sources/csv`, { headers: { authorization: `Bearer ${token}` } })).text();
    expect(csv).toContain("CAM 13"); expect(csv).not.toContain("Input 13");
  });
  it("ATEM router: aux + audio levels by port number, switcher actions, XML, macro", async () => {
    at = (await call("POST", "/api/routers", { type: "atem", name: "Constellation", simulator: true })).id;
    await waitFor(async () => { const x = await rstate(at); return x.routerUp && x.portmap.dests.length > 12; });
    let s = await rstate(at);
    expect(s.levels).toEqual(["V", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"]);
    expect(s.vsources).toEqual([]); expect(s.vdests).toEqual([]);
    // the number pickers get the device's own labels as hints: video port 1 = SDI input 1, aux 3 = destination 3, audio 1 = Input 1 1/2
    expect(s.portmap.video[0]).toMatch(/Camera 1/i); expect(s.portmap.dests[2]).toBe("Aux 3");
    expect(s.portmap.audio[0]).toMatch(/Input 1/); expect(s.portmap.audio[1]).toMatch(/3\/4/);
    await expect(call("POST", `/api/routers/${at}/config/sources/generate`, {})).rejects.toThrow(/no 1:1/);
    const aux3 = await vdst(at, "MON 3", { 0: 2, 1: 2, 2: 2 });
    const cam1 = await vsrc(at, "CAM 1 V", { 0: 0 }); const mad = await vsrc(at, "MADI 5", { 2: s.portmap.audio.findIndex((x: string) => /MADI 5/.test(x)) });
    expect(mad.levels[2]).toMatchObject({ t: "p" }); expect(mad.levels[2].port).toBeGreaterThan(8);
    await call("POST", `/api/routers/${at}/take`, { vdest: aux3.id, vsource: cam1.id });
    await call("POST", `/api/routers/${at}/take`, { vdest: aux3.id, vsource: mad.id, levels: [2] });
    await waitFor(async () => { const a = (await rstate(at)).atem; return a.auxes[2].source === 1 && a.audio.outputs.find((o: any) => o.id === audioId(2003, 1)).source === audioId(1505, 0); });
    await call("POST", `/api/routers/${at}/atem/program`, { me: 0, input: 5 });
    await waitFor(async () => (await rstate(at)).atem.mes[0].program === 5);
    await expect(call("POST", `/api/routers/${at}/atem/program`, { me: 5, input: 1 })).rejects.toThrow(/M\/E 6/);
    const x = await call("POST", `/api/routers/${at}/atem/xml-to-router`, { xml: constellationXml() });
    expect(x.routed + x.same).toBeGreaterThan(0);
    const back = await call("POST", `/api/routers/${at}/atem/xml-from-router`, { xml: constellationXml() });
    expect(back.xml).toContain(`<Output id="${fullId(2003, 0)}"`);
    const m = await call("POST", `/api/routers/${at}/atem/macro`, { index: 2, name: "API macro" });
    expect(m).toMatchObject({ index: 2, name: "API macro" });
    await expect(call("POST", `/api/routers/${at}/atem/macro`, { index: 2, name: "again" })).rejects.toThrow(/already exists/);
    s = await call("GET", "/api/state");
    expect(Object.keys(s.routerStates).map(Number)).toEqual([1, vh, at]);
    expect(s.systemSources.some((x: any) => x.router === at && x.name === "CAM 1 V")).toBe(true);
  });
  it("tie lines + system take from another router's source; tally on both routers; the reassert setting", async () => {
    const atS = await rstate(at);
    const aux4 = await vdst(at, "AUX4", { 0: 3 }), aux5 = await vdst(at, "AUX5", { 0: 4 });
    const bars = await vsrc(at, "BARS", { 0: atS.portmap.video.findIndex((x: string) => /Bars/i.test(x)) });
    const vhS = await rstate(vh); const in3 = byName(vhS.vsources, "Input 3");
    // the simulator has input 5 on aux 5: move it so the tie is free
    await call("POST", `/api/routers/${at}/take`, { vdest: aux5.id, vsource: bars.id });
    const in5 = 4;
    const t = await call("POST", "/api/ties", { fromRouter: vh, fromDest: 11, toRouter: at, toSrc: in5, levels: "V" });
    expect(t.name).toBe(`VH 40 12 → Constellation ${in5 + 1}`);
    await expect(call("POST", "/api/ties", { fromRouter: vh, fromDest: 11, toRouter: at, toSrc: 1 })).rejects.toThrow(/already feeds/);
    const r = await call("POST", `/api/routers/${at}/take`, { vdest: aux4.id, vsource: in3.id, srcRouter: vh });
    expect(r.paths).toEqual([{ level: 0, path: `VH 40 → ${t.name} → Constellation` }]);
    await waitFor(async () => (await rstate(at)).atem.auxes[3].source === 5);
    const st = await rstate(at);
    expect(st.tieIn[`0:${in5}`].name).toBe("Input 3");
    expect(Object.values(st.sysRoutes)[0]).toMatchObject({ name: "Input 3", diverged: false });
    // tally: a TSL device maps a destination on the ATEM and one on the Videohub; the Videohub source on air through the tie gets tally
    const dev = await call("POST", "/api/tsl/devices", { name: "MV", direction: "in", listenPort: 0, protocol: "5.0", inMap: [{ addr: 1, router: at, vdest: aux4.id }] });
    expect(dev.inMap[0]).toMatchObject({ router: at, vdest: aux4.id });
    await expect(call("POST", "/api/tsl/devices", { name: "bad", direction: "in", listenPort: 0, inMap: [{ addr: 1, router: 77, vdest: 1 }] })).rejects.toThrow(/unknown router/);
    app.tsl.setOverride(in3.id, "pgm", "t", vh);
    await waitFor(async () => (await call("GET", "/api/state")).routerStates[vh].srcTally[in3.id] === "pgm");
    expect((await call("GET", "/api/state")).srcTally).toEqual({}); // top level = the default router
    await call("PUT", `/api/routers/${vh}/tally/override/${in3.id}`, { state: "off" });
    await waitFor(async () => (await call("GET", "/api/state")).routerStates[vh].srcTally[in3.id] === undefined);
    await call("DELETE", `/api/tsl/devices/${dev.id}`);
    // settings: reassert is off by default and persists through the API
    expect(await call("GET", "/api/settings")).toMatchObject({ reassertSysRoutes: false });
    expect((await call("GET", "/api/state")).settings).toMatchObject({ reassertSysRoutes: false });
    expect(await call("PUT", "/api/settings", { reassertSysRoutes: true })).toMatchObject({ reassertSysRoutes: true });
    await expect(call("PUT", "/api/settings", { reassertSysRoutes: 1 })).rejects.toThrow(/true or false/);
    await call("PUT", "/api/settings", { reassertSysRoutes: false });
    await call("PUT", `/api/ties/${t.id}`, { name: "VH12 to ATEM5" });
    expect((await call("GET", "/api/ties"))[0].name).toBe("VH12 to ATEM5");
    await call("DELETE", `/api/ties/${t.id}`);
    await call("DELETE", `/api/routers/${vh}`);
    expect((await call("GET", "/api/routers")).map((x: any) => x.id)).toEqual([1, at]);
    await expect(call("DELETE", "/api/routers/1")).rejects.toThrow(/default router/);
  });
  it("ATEM tally: router option, split per M/E setting, per-M/E state and TSL out M/E", async () => {
    const info = (await call("GET", "/api/routers")).find((r: any) => r.id === at);
    expect(info.config).toMatchObject({ tally: true, tallyKeyers: true });
    expect(await call("PUT", `/api/routers/${at}`, { tallyKeyers: false })).toMatchObject({ config: { tally: true, tallyKeyers: false } });
    await call("PUT", `/api/routers/${at}`, { tallyKeyers: true });
    expect((await call("GET", "/api/routers")).find((r: any) => r.id === vh)?.config?.tally).toBeUndefined(); // Videohub (or removed): no option
    for (const [me, program, preview] of [[0, 1, 2], [1, 2, 3]]) { await call("POST", `/api/routers/${at}/atem/program`, { me, input: program }); await call("POST", `/api/routers/${at}/atem/preview`, { me, input: preview }); }
    const cam1 = await vsrc(at, "TALLY CAM 1", { 0: 0 }), cam2 = await vsrc(at, "TALLY CAM 2", { 0: 1 });
    await waitFor(async () => (await call("GET", "/api/state")).routerStates[at].srcTally[cam1.id] === "pgm");
    let st = await call("GET", "/api/state");
    expect(st.routerStates[at].srcTally[cam2.id]).toBe("both"); expect(st.routerStates[at].srcTallyMe).toEqual({}); expect(st.atemMes).toBe(2);
    expect(await call("PUT", "/api/settings", { tallySplit: "perMe", tallyMes: [1] })).toMatchObject({ tallySplit: "perMe", tallyMes: [1] });
    await waitFor(async () => (await call("GET", "/api/state")).routerStates[at].srcTally[cam1.id] === undefined);
    st = await call("GET", "/api/state");
    expect(st.settings).toMatchObject({ tallySplit: "perMe", tallyMes: [1] });
    expect(st.routerStates[at].srcTallyMe[0]).toMatchObject({ [cam1.id]: "pgm", [cam2.id]: "pvw" }); expect(st.routerStates[at].srcTallyMe[1]).toMatchObject({ [cam2.id]: "pgm" }); expect(st.routerStates[at].srcTallyMe[1][cam1.id]).toBeUndefined();
    const aux = await vdst(at, "TALLY AUX", { 0: 10 });
    const dev = await call("POST", "/api/tsl/devices", { name: "Decimator", direction: "out", protocol: "3.1", host: "127.0.0.1", port: 4999, outMap: [{ addr: 1, router: at, vdest: aux.id, me: 0 }, { addr: 2, router: at, vdest: aux.id }] });
    expect(dev.outMap.map((x: any) => x.me)).toEqual([0, null]);
    await expect(call("PUT", `/api/tsl/devices/${dev.id}`, { outMap: [{ addr: 1, router: at, vdest: aux.id, me: 40 }] })).rejects.toThrow(/M\/E must be/);
    await call("DELETE", `/api/tsl/devices/${dev.id}`);
    await expect(call("PUT", "/api/settings", { tallySplit: "nope" })).rejects.toThrow(/combined or perMe/);
    await call("PUT", "/api/settings", { tallySplit: "combined", tallyMes: [] });
    await waitFor(async () => (await call("GET", "/api/state")).routerStates[at].srcTally[cam1.id] === "pgm");
  });
  it("ATEM XML stateless helpers still work", async () => {
    const xml = `<?xml version="1.0"?>\n<P product="X"><Audio><Routing><O id="1" s="0"/></Routing></Audio></P>\n`;
    const s = await call("POST", "/api/bmd/atem-xml/parse", { xml });
    const r = await call("POST", "/api/bmd/atem-xml/apply", { xml, edits: [{ el: s.sections[0].rows[0].el, attr: "s", value: "5" }] });
    expect(r.xml).toBe(xml.replace('s="0"', 's="5"'));
  });
});
