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
    expect(s.audio!.outputs).toHaveLength(12 * 8);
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

describe("BmdHub: ATEM devices + audio routing presets", () => {
  it("stores the live audio routing as a preset and recalls only what differs", async () => {
    const store = await Store.open(); const fakes: FakeAtem[] = [];
    const hub = new BmdHub(store, { atemFactory: () => { const f = new FakeAtem(); fakes.push(f); return f; } });
    await hub.start(); cleanup.push(() => hub.stop());
    const d = await hub.create({ kind: "atem", name: "Const 2ME", host: "10.0.0.50" }, "t");
    await waitFor(() => hub.atem(d.id).a.status.connected);
    const p = hub.savePreset(d.id, "Show A", "t");
    expect(Object.keys(p.routes)).toHaveLength(96);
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
