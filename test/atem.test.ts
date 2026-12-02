import { describe, it, expect, afterEach } from "vitest";
import { AtemDevice, audioId } from "../src/atem/device.js";
import { FakeAtem } from "../src/atem/fake.js";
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
