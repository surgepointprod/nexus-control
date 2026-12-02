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
    expect(v.features).toEqual(expect.arrayContaining(["routers", "videohub", "atem", "atemAudioRouting", "tieLines", "systemTake"]));
    const rs = await call("GET", "/api/routers");
    expect(rs.map((r: any) => [r.id, r.type, r.name, r.default])).toEqual([[1, "ultrix", "Ultrix", true]]);
    // old (default-router) and router-scoped endpoints are the same router
    const a = await call("POST", "/api/vsources", { name: "CAM 1", levels: { 0: { t: "p", port: 0 } } });
    expect(byName((await rstate(1)).vsources, "CAM 1").id).toBe(a.id);
    expect((await call("GET", "/api/state")).routers).toHaveLength(1);
  });
  it("Videohub router: auto names, take through the grid endpoint, labels", async () => {
    vh = (await call("POST", "/api/routers", { type: "videohub", name: "VH 40", simulator: true })).id;
    await waitFor(async () => (await rstate(vh)).vdests.length === 40);
    const s = await rstate(vh);
    expect(s.levels).toEqual(["V"]); expect(s.routerUp).toBe(true);
    const r = await call("POST", `/api/routers/${vh}/take`, { vdest: byName(s.vdests, "Output 6").id, vsource: byName(s.vsources, "Input 13").id });
    expect(r.routed).toHaveLength(1);
    await waitFor(async () => (await rstate(vh)).routes?.[0]?.[5] === 12 || (await rstate(vh)).tally?.[0]?.[5] === 12);
    await call("PATCH", `/api/routers/${vh}/vsources/${byName(s.vsources, "Input 13").id}`, { name: "CAM 13" });
    expect(await call("POST", `/api/routers/${vh}/videohub/push-labels`)).toEqual({ sent: 1 });
    await expect(call("POST", `/api/routers/1/videohub/push-labels`)).rejects.toThrow(/not a Videohub/);
    // CSV is per router
    const csv = await (await fetch(`${base}/api/routers/${vh}/config/sources/csv`, { headers: { authorization: `Bearer ${token}` } })).text();
    expect(csv).toContain("CAM 13"); expect(csv).not.toContain("CAM 1,");
  });
  it("ATEM router: aux + audio levels by name, switcher actions, XML, macro", async () => {
    at = (await call("POST", "/api/routers", { type: "atem", name: "Constellation", simulator: true })).id;
    await waitFor(async () => (await rstate(at)).vsources.length > 0);
    let s = await rstate(at);
    expect(s.levels).toEqual(["V", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"]);
    await call("POST", `/api/routers/${at}/take`, { vdest: byName(s.vdests, "AUX3").id, vsource: byName(s.vsources, "CAM1").id });
    await call("POST", `/api/routers/${at}/take`, { vdest: byName(s.vdests, "AUX3").id, vsource: byName(s.vsources, "MADI 5").id, levels: [2] });
    await waitFor(async () => { const a = (await rstate(at)).atem; return a.auxes[2].source === 1 && a.audio.outputs.find((o: any) => o.id === audioId(2003, 1)).source === audioId(1505, 0) && a.audio.outputs.find((o: any) => o.id === audioId(2003, 0)).source === audioId(1, 0); });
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
    expect(s.systemSources.some((x: any) => x.router === at && x.name === "CAM1")).toBe(true);
  });
  it("tie lines + system take from another router's source", async () => {
    const atS = await rstate(at), vhS = await rstate(vh);
    // the simulator has input 5 on aux 5: move it so the tie is free
    await call("POST", `/api/routers/${at}/take`, { vdest: byName(atS.vdests, "AUX5").id, vsource: byName(atS.vsources, "BARS").id });
    const in5 = atS.portmap.video.indexOf("Camera 5");
    const t = await call("POST", "/api/ties", { fromRouter: vh, fromDest: 11, toRouter: at, toSrc: in5, levels: "V" });
    expect(t.name).toBe(`VH 40 12 → Constellation ${in5 + 1}`);
    await expect(call("POST", "/api/ties", { fromRouter: vh, fromDest: 11, toRouter: at, toSrc: 1 })).rejects.toThrow(/already feeds/);
    const r = await call("POST", `/api/routers/${at}/take`, { vdest: byName(atS.vdests, "AUX4").id, vsource: byName(vhS.vsources, "Input 3").id, srcRouter: vh });
    expect(r.paths).toEqual([{ level: 0, path: `VH 40 → ${t.name} → Constellation` }]);
    await waitFor(async () => (await rstate(at)).atem.auxes[3].source === 5);
    const st = await rstate(at);
    expect(st.tieIn[`0:${in5}`].name).toBe("Input 3");
    expect(Object.values(st.sysRoutes)[0]).toMatchObject({ name: "Input 3", diverged: false });
    await call("PUT", `/api/ties/${t.id}`, { name: "VH12 to ATEM5" });
    expect((await call("GET", "/api/ties"))[0].name).toBe("VH12 to ATEM5");
    await call("DELETE", `/api/ties/${t.id}`);
    await call("DELETE", `/api/routers/${vh}`);
    expect((await call("GET", "/api/routers")).map((x: any) => x.id)).toEqual([1, at]);
    await expect(call("DELETE", "/api/routers/1")).rejects.toThrow(/default router/);
  });
  it("ATEM XML stateless helpers still work", async () => {
    const xml = `<?xml version="1.0"?>\n<P product="X"><Audio><Routing><O id="1" s="0"/></Routing></Audio></P>\n`;
    const s = await call("POST", "/api/bmd/atem-xml/parse", { xml });
    const r = await call("POST", "/api/bmd/atem-xml/apply", { xml, edits: [{ el: s.sections[0].rows[0].el, attr: "s", value: "5" }] });
    expect(r.xml).toBe(xml.replace('s="0"', 's="5"'));
  });
});
