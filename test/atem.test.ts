import { describe, it, expect, afterEach } from "vitest";
import { AtemDevice, audioId } from "../src/atem/device.js";
import { FakeAtem } from "../src/atem/fake.js";
import { BmdHub } from "../src/bmd/hub.js";
import { Store } from "../src/engine/store.js";

const waitFor = async (fn: () => boolean, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const tick = () => new Promise((r) => setTimeout(r, 10));
let cleanup: (() => any)[] = [];
afterEach(async () => { for (const c of cleanup.reverse()) await c(); cleanup = []; });

async function setup(o: ConstructorParameters<typeof FakeAtem>[0] = {}) {
  const fake = new FakeAtem(o); const dev = new AtemDevice("10.0.0.50", 9910, () => fake);
  await dev.start(); cleanup.push(() => dev.stop());
  await waitFor(() => dev.status.connected);
  return { fake, dev };
}

describe("ATEM driver (fake atem-connection)", () => {
  it("snapshot: model, M/Es, aux, inputs, multiviewers, audio routing", async () => {
    const { dev } = await setup();
    const s = dev.snapshot()!;
    expect(s.model).toBe("Constellation HD 2 M/E");
    expect(s.mes).toHaveLength(2); expect(s.auxes).toHaveLength(12); expect(s.multiviewers).toHaveLength(2);
    expect(s.inputs.find((i) => i.id === 1)!.long).toBe("Camera 1");
    expect(s.audio!.outputs).toHaveLength(12 * 8 + 32); // 12 aux × 8 pairs + 32 MADI out pairs
    const aux1 = s.audio!.outputs.find((o) => o.outputId === 2001 && o.pair === 0)!;
    expect(aux1.id).toBe(audioId(2001, 0)); expect(aux1.source).toBe(audioId(2301, 0)); expect(aux1.pairName).toBe("1/2");
    expect(s.audio!.sources.find((x) => x.id === audioId(5, 1))!.pairName).toBe("3/4");
  });
  it("program / preview / cut / auto, aux and multiviewer routing go to the ATEM", async () => {
    const { dev, fake } = await setup();
    await dev.program(0, 4); await dev.preview(1, 7); await dev.aux(3, 6); await dev.multiview(1, 5, 2);
    await dev.cut(0); await dev.auto(1);
    expect(fake.calls.map((c) => [c.fn, ...c.args])).toEqual([
      ["changeProgramInput", 4, 0], ["changePreviewInput", 7, 1], ["setAuxSource", 6, 3], ["setMultiViewerWindowSource", 2, 1, 5], ["cut", 0], ["autoTransition", 1],
    ]);
    await tick();
    expect(dev.snapshot()!.auxes[3].source).toBe(6);
  });
  it("validates M/E, aux, window and source before sending", async () => {
    const { dev, fake } = await setup();
    await expect(dev.program(2, 1)).rejects.toThrow(/M\/E 3 does not exist/);
    await expect(dev.aux(12, 1)).rejects.toThrow(/aux 13 does not exist/);
    await expect(dev.aux(0, 999)).rejects.toThrow(/source 999 does not exist/);
    await expect(dev.multiview(0, 16, 1)).rejects.toThrow(/no window 17/);
    await expect(dev.program(0, 8001)).rejects.toThrow(/cannot be used on M\/E 1/); // an aux output is not an M/E source
    expect(fake.calls).toHaveLength(0);
  });
  it("audio routing: route a source channel pair to an aux channel pair (AROC), validated against what the ATEM reports", async () => {
    const { dev, fake } = await setup();
    await dev.audioRoute(audioId(2003, 2), audioId(5, 1)); // Aux 3 ch 5/6 ← Input 5 ch 3/4
    expect(fake.calls[0]).toEqual({ fn: "setFairlightAudioRoutingOutputProperties", args: [audioId(2003, 2), { sourceId: audioId(5, 1) }] });
    await tick();
    expect(dev.snapshot()!.audio!.outputs.find((o) => o.id === audioId(2003, 2))!.source).toBe(audioId(5, 1));
    await expect(dev.audioRoute(audioId(2099, 0), audioId(5, 1))).rejects.toThrow(/audio output .* does not exist/);
    await expect(dev.audioRoute(audioId(2001, 0), audioId(77, 0))).rejects.toThrow(/audio source .* does not exist/);
    await dev.audioOutputName(audioId(2001, 0), "IFB 1");
    expect(fake.calls.at(-1)!.args[1]).toEqual({ name: "IFB 1" });
  });
  it("a model without audio routing reports audio: null and refuses audio routes", async () => {
    const { dev } = await setup({ audioRouting: false });
    expect(dev.snapshot()!.audio).toBeNull();
    await expect(dev.audioRoute(1, 1)).rejects.toThrow(/does not report audio routing/);
  });
  it("status follows connect / drop / reconnect; commands refused while offline", async () => {
    const { dev, fake } = await setup();
    fake.drop(); expect(dev.status.connected).toBe(false); expect(dev.snapshot()).toBeNull();
    await expect(dev.cut(0)).rejects.toThrow(/not connected/);
    fake.reconnect(); expect(dev.status.connected).toBe(true); expect(dev.status.reconnects).toBe(1);
  });
});

describe("ATEM: per-SDI-output routing, MADI sources, record to macro", () => {
  it("MADI channel pairs are listed as sources and can be routed to an individual aux (SDI) output pair", async () => {
    const { dev, fake } = await setup();
    const s = dev.snapshot()!;
    expect(s.audio!.sources.filter((x) => x.sourceId >= 1501 && x.sourceId <= 1532)).toHaveLength(32);
    await dev.audioRoute(audioId(2003, 2), audioId(1505, 0));
    expect(fake.calls.at(-1)).toEqual({ fn: "setFairlightAudioRoutingOutputProperties", args: [audioId(2003, 2), { sourceId: audioId(1505, 0) }] });
    await tick(); expect(dev.snapshot()!.audio!.outputs.find((o) => o.id === audioId(2003, 2))!.source).toBe(audioId(1505, 0));
  });
  it("records every routing command between macro record start and stop", async () => {
    const { dev, fake } = await setup();
    const routes = dev.snapshot()!.audio!.outputs.map((o) => ({ output: o.id, source: o.source }));
    routes[0].source = audioId(1501, 0);
    const r = await dev.recordAudioMacro(4, "Show audio", routes);
    expect(r).toEqual({ index: 4, name: "Show audio", sent: 128 });
    const fns = fake.calls.map((c) => c.fn);
    expect(fns[0]).toBe("macroStartRecord"); expect(fns.at(-1)).toBe("macroStopRecord");
    expect(fake.calls[0].args).toEqual([4, "Show audio", "Recorded by Nexus Control"]);
    expect(fake.macroOps[4]).toHaveLength(128);
    expect(fake.macroOps[4][0]).toEqual({ fn: "setFairlightAudioRoutingOutputProperties", args: [routes[0].output, { sourceId: audioId(1501, 0) }] });
    await tick(); const s = dev.snapshot()!;
    expect(s.macros[4]).toEqual({ index: 4, name: "Show audio", used: true }); expect(s.macroRecording).toBeNull();
  });
  it("refuses a used slot unless overwrite, unknown ids, and recording twice; always stops recording", async () => {
    const { dev, fake } = await setup();
    const one = [{ output: audioId(2001, 0), source: audioId(1, 0) }];
    await dev.recordAudioMacro(0, "A", one);
    await expect(dev.recordAudioMacro(0, "B", one)).rejects.toThrow(/already exists/);
    await dev.recordAudioMacro(0, "B", one, { overwrite: true });
    await expect(dev.recordAudioMacro(1, "C", [{ output: audioId(2099, 0), source: 0 }])).rejects.toThrow(/output .* does not exist/);
    await expect(dev.recordAudioMacro(1, "C", [{ output: audioId(2001, 0), source: audioId(1599, 0) }])).rejects.toThrow(/source .* does not exist/);
    await expect(dev.recordAudioMacro(100, "C", one)).rejects.toThrow(/does not exist/);
    await expect(dev.recordAudioMacro(1, " ", one)).rejects.toThrow(/name required/);
    // a send failing mid-way still stops the recorder
    const orig = fake.setFairlightAudioRoutingOutputProperties.bind(fake); let n = 0;
    fake.setFairlightAudioRoutingOutputProperties = async (o, p) => { if (++n === 2) throw new Error("boom"); return orig(o, p); };
    await expect(dev.recordAudioMacro(2, "D", [...one, ...one, ...one])).rejects.toThrow(/boom/);
    expect(fake.calls.at(-1)!.fn).toBe("macroStopRecord"); expect(fake.state!.macro!.macroRecorder!.isRecording).toBe(false);
    fake.state!.macro!.macroRecorder = { isRecording: true, macroIndex: 9 };
    await expect(dev.recordAudioMacro(3, "E", one)).rejects.toThrow(/already recording macro 10/);
  });
});

describe("BmdHub: ATEM devices + audio routing presets", () => {
  it("records a macro from the current routing or a stored preset; library presets hold XML routes", async () => {
    const store = await Store.open(); const fakes: FakeAtem[] = [];
    const hub = new BmdHub(store, { atemFactory: () => { const f = new FakeAtem(); fakes.push(f); return f; } });
    await hub.start(); cleanup.push(() => hub.stop());
    const d = await hub.create({ kind: "atem", name: "C8K", host: "10.0.0.51" }, "t");
    await waitFor(() => hub.atem(d.id).a.status.connected);
    const p = hub.savePreset(d.id, "From XML", "t", { [audioId(2001, 0)]: audioId(1502, 0), [audioId(2001, 1)]: audioId(3, 1), [audioId(2050, 0)]: 0 });
    const r = await hub.recordMacro(d.id, { index: 7, name: "XML preset", preset: p.id }, "t");
    expect(r.sent).toBe(2); // 2050 is not an output on this switcher
    expect(fakes[0].macroOps[7].map((c) => c.args[1].sourceId)).toEqual([audioId(1502, 0), audioId(3, 1)]);
    const all = await hub.recordMacro(d.id, { index: 8, name: "All" }, "t"); expect(all.sent).toBe(128);
    const lib = hub.savePreset(0, "Library", "t", { [audioId(2002, 0)]: audioId(1501, 0) });
    expect(hub.snapshot().audioLibrary.map((x: any) => x.name)).toEqual(["Library"]);
    await expect(hub.recallPreset(lib.id, "t")).rejects.toThrow(/library preset/);
    expect(() => hub.savePreset(0, "Bad", "t", { x: 1 } as any)).toThrow(/bad route/);
    expect(() => hub.savePreset(0, "Empty", "t", {})).toThrow(/no routes/);
  });
  it("stores the live audio routing as a preset and recalls only what differs", async () => {
    const store = await Store.open(); const fakes: FakeAtem[] = [];
    const hub = new BmdHub(store, { atemFactory: () => { const f = new FakeAtem(); fakes.push(f); return f; } });
    await hub.start(); cleanup.push(() => hub.stop());
    const d = await hub.create({ kind: "atem", name: "Const 2ME", host: "10.0.0.50" }, "t");
    await waitFor(() => hub.atem(d.id).a.status.connected);
    const p = hub.savePreset(d.id, "Show A", "t");
    expect(Object.keys(p.routes)).toHaveLength(128);
    await hub.atem(d.id).a.audioRoute(audioId(2001, 0), audioId(3, 0)); await hub.atem(d.id).a.audioRoute(audioId(2002, 1), audioId(4, 1)); await tick();
    fakes[0].calls = [];
    expect(await hub.recallPreset(p.id, "t")).toEqual({ changed: 2 });
    expect(fakes[0].calls.map((c) => c.args[0]).sort()).toEqual([audioId(2001, 0), audioId(2002, 1)].sort());
    // persisted
    const hub2 = new BmdHub(store); expect(hub2.presets.map((x) => x.name)).toEqual(["Show A"]); expect(hub2.devices.get(d.id)!.host).toBe("10.0.0.50");
  });
  it("validates device config", async () => {
    const hub = new BmdHub(await Store.open());
    await expect(hub.create({ kind: "atem", name: "" }, "t")).rejects.toThrow(/name required/);
    await expect(hub.create({ kind: "videohub", name: "VH" }, "t")).rejects.toThrow(/IP address required/);
    await expect(hub.create({ kind: "router", name: "x", host: "1.2.3.4" }, "t")).rejects.toThrow(/kind/);
    await expect(hub.create({ kind: "videohub", name: "VH", host: "1.2.3.4", port: 70000 }, "t")).rejects.toThrow(/port/);
    const d = await hub.create({ kind: "videohub", name: "VH", host: "1.2.3.4", enabled: false }, "t");
    expect(d.port).toBe(9990);
    await expect(hub.create({ kind: "atem", name: "vh", host: "1.2.3.5" }, "t")).rejects.toThrow(/exists/);
  });
});
