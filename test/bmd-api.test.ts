// REST + live state for Videohub / ATEM devices through the real server (built-in simulators; no hardware).
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { buildApp } from "../src/server/app.js";
import { audioId } from "../src/atem/device.js";
import { FakeAtem } from "../src/atem/fake.js";
import { constellationXml, fullId } from "./fixtures/atem-mapping.js";

const waitFor = async (fn: () => Promise<boolean> | boolean, ms = 4000) => { const t = Date.now(); while (!(await fn())) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); } };
let app: Awaited<ReturnType<typeof buildApp>>; let base = ""; let token = "";
const call = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(base + p, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error ?? r.status), { status: r.status }); return j;
};
const dev = async (name: string) => (await call("GET", "/api/state")).bmd.find((d: any) => d.name === name);

beforeAll(async () => {
  app = await buildApp({ routerHost: "127.0.0.1", routerPort: 1, sources: 8, dests: 8, levels: 17, httpPort: 0, user: "admin", password: "surge", host: "127.0.0.1", useSimulator: true, simPort: 0, atemFactory: () => new FakeAtem(), videohub: { reconnectMinMs: 50 } });
  const port = await app.start(); base = `http://127.0.0.1:${port}`;
  token = (await (await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "surge" }) })).json()).token;
});
afterAll(async () => { await app.stop(); });

describe("Blackmagic devices API", () => {
  it("version advertises the features", async () => {
    const v = await (await fetch(base + "/api/version")).json();
    expect(v.features).toEqual(expect.arrayContaining(["videohub", "atem", "atemAudioRouting"]));
  });
  it("Videohub: add (simulator), state in the snapshot, route, label, lock, disable", async () => {
    const d = await call("POST", "/api/bmd/devices", { kind: "videohub", name: "VH 40", simulator: true });
    expect(d.port).toBe(9990);
    await waitFor(async () => !!(await dev("VH 40"))?.videohub?.synced);
    let s = await dev("VH 40");
    expect(s.status.connected).toBe(true); expect(s.videohub.outputs).toBe(40);
    await call("POST", `/api/bmd/videohub/${d.id}/route`, { output: 5, input: 12 });
    await call("POST", `/api/bmd/videohub/${d.id}/route`, { routes: [{ output: 6, input: 13 }, { output: 7, input: 14 }] });
    await call("PUT", `/api/bmd/videohub/${d.id}/label`, { kind: "output", index: 5, label: "REC 1" });
    await call("PUT", `/api/bmd/videohub/${d.id}/lock`, { output: 5, mode: "lock" });
    await waitFor(async () => { const x = await dev("VH 40"); return x.videohub.routing[7] === 14 && x.videohub.outputLabels[5] === "REC 1" && x.videohub.locks[5] === "O"; });
    await expect(call("POST", `/api/bmd/videohub/${d.id}/route`, { output: 99, input: 0 })).rejects.toThrow(/out of range/);
    await expect(call("POST", `/api/bmd/videohub/${d.id}/route`, { output: "x", input: 0 })).rejects.toThrow(/whole number/);
    await call("PUT", `/api/bmd/devices/${d.id}`, { enabled: false });
    s = await dev("VH 40"); expect(s.status).toBeNull(); expect(s.videohub).toBeNull();
    await expect(call("POST", `/api/bmd/videohub/${d.id}/route`, { output: 1, input: 1 })).rejects.toThrow(/disabled/);
  });
  it("ATEM: add, live snapshot, switch, aux, audio routing, presets", async () => {
    const d = await call("POST", "/api/bmd/devices", { kind: "atem", name: "Constellation", host: "192.168.10.240" });
    expect(d.port).toBe(9910);
    await waitFor(async () => !!(await dev("Constellation"))?.atem);
    await call("POST", `/api/bmd/atem/${d.id}/program`, { me: 0, input: 5 });
    await call("POST", `/api/bmd/atem/${d.id}/aux`, { aux: 2, input: 7 });
    await call("POST", `/api/bmd/atem/${d.id}/audio-route`, { output: audioId(2003, 0), source: audioId(7, 0) });
    await waitFor(async () => { const a = (await dev("Constellation")).atem; return a.mes[0].program === 5 && a.auxes[2].source === 7 && a.audio.outputs.find((o: any) => o.id === audioId(2003, 0)).source === audioId(7, 0); });
    const p = await call("POST", `/api/bmd/atem/${d.id}/audio-presets`, { name: "Show" });
    await call("POST", `/api/bmd/atem/${d.id}/audio-route`, { routes: [{ output: audioId(2003, 0), source: audioId(1, 0) }] });
    await waitFor(async () => (await dev("Constellation")).atem.audio.outputs.find((o: any) => o.id === audioId(2003, 0)).source === audioId(1, 0));
    expect(await call("POST", `/api/bmd/audio-presets/${p.id}/recall`)).toEqual({ changed: 1 });
    expect((await dev("Constellation")).presets.map((x: any) => x.name)).toEqual(["Show"]);
    await expect(call("POST", `/api/bmd/atem/${d.id}/program`, { me: 5, input: 1 })).rejects.toThrow(/M\/E 6/);
    await call("DELETE", `/api/bmd/devices/${d.id}`);
    expect(await dev("Constellation")).toBeUndefined();
  });
  it("ATEM XML endpoints: parse, apply, extract", async () => {
    const xml = `<?xml version="1.0"?>\n<P product="X"><Audio><Routing><O id="1" s="0"/></Routing></Audio></P>\n`;
    const s = await call("POST", "/api/bmd/atem-xml/parse", { xml });
    expect(s.sections[0].rows[0].attrs).toEqual({ id: "1", s: "0" });
    const r = await call("POST", "/api/bmd/atem-xml/apply", { xml, edits: [{ el: s.sections[0].rows[0].el, attr: "s", value: "5" }] });
    expect(r.xml).toBe(xml.replace('s="0"', 's="5"'));
    const e = await call("POST", "/api/bmd/atem-xml/extract", { xml, elements: [s.sections[0].el] });
    expect(e.xml).toContain('<O id="1" s="0"/>');
  });
  it("ATEM XML audio mapping: parse, route by ids, library presets, record to macro", async () => {
    const xml = constellationXml();
    const sum = await call("POST", "/api/bmd/atem-xml/parse", { xml });
    expect(sum.mapping.outputs).toHaveLength(64); expect(sum.mapping.sources.some((x: any) => x.name === "MADI 5")).toBe(true);
    const r = await call("POST", "/api/bmd/atem-xml/routes", { xml, routes: { [fullId(2003, 2)]: fullId(1505, 0), [fullId(2030, 0)]: 0 } });
    expect(r.changed).toBe(1); expect(r.unknownOutputs).toEqual([fullId(2030, 0)]);
    expect(r.xml).toContain(`<Output id="${fullId(2003, 2)}" sourceId="${fullId(1505, 0)}"`);
    const p = await call("POST", "/api/bmd/audio-presets", { name: "MADI show", routes: { [fullId(2003, 2)]: fullId(1505, 0) } });
    expect((await call("GET", "/api/state")).audioLibrary.map((x: any) => x.name)).toContain("MADI show");
    expect((await call("GET", `/api/bmd/audio-presets/${p.id}`)).routes).toEqual({ [fullId(2003, 2)]: fullId(1505, 0) });
    const d = await call("POST", "/api/bmd/devices", { kind: "atem", name: "C8K API", simulator: true });
    await waitFor(async () => !!(await dev("C8K API"))?.atem?.audio);
    const m = await call("POST", `/api/bmd/atem/${d.id}/audio-macro`, { index: 2, name: "API macro", preset: p.id });
    expect(m).toEqual({ index: 2, name: "API macro", sent: 1 });
    await waitFor(async () => (await dev("C8K API")).atem.macros[2].used);
    await expect(call("POST", `/api/bmd/atem/${d.id}/audio-macro`, { index: 2, name: "again" })).rejects.toThrow(/already exists/);
    const v = await (await fetch(base + "/api/version")).json(); expect(v.features).toEqual(expect.arrayContaining(["atemAudioMacro", "atemXmlMapping"]));
  });
});
