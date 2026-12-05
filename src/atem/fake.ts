// In-process fake ATEM for tests, screenshots and "Use built-in simulator". It implements the AtemLike surface with a
// state shaped like atem-connection's for a 2 M/E Constellation HD: 20 SDI inputs, 12 aux, 2 multiviewers and Fairlight
// audio routing. Audio routing ids follow what atem-connection / the Bitfocus Companion ATEM module use for this model
// (source id << 16 | channel pair; inputs 1–20, mic 1301, TRS 1401, media players 2001+, talkback 2101/2102,
// program 2301, mix-minus 2801+; outputs aux 2001+ with 8 channel pairs each). Not a protocol-level emulator.
import { EventEmitter } from "node:events";
import { audioId, type AtemLike, type AtemStateLite, type AudioRoutingOutputLite, type AudioRoutingSourceLite } from "./device.js";

export interface FakeAtemOptions { inputs?: number; mes?: number; auxes?: number; audioRouting?: boolean; madi?: number; macros?: number; connectDelayMs?: number; failConnect?: boolean }

export class FakeAtem extends EventEmitter implements AtemLike {
  state: AtemStateLite | undefined;
  calls: { fn: string; args: any[] }[] = [];
  connected = false;
  private built: AtemStateLite;
  constructor(private o: FakeAtemOptions = {}) { super(); this.built = FakeAtem.build(o); }

  static build(o: FakeAtemOptions = {}): AtemStateLite {
    const nIn = o.inputs ?? 20, nMe = o.mes ?? 2, nAux = o.auxes ?? 12;
    const allMe = (1 << nMe) - 1;
    const inputs: AtemStateLite["inputs"] = {};
    const add = (inputId: number, longName: string, shortName: string, sourceAvailability: number, meAvailability: number, internalPortType: number) => { inputs[inputId] = { inputId, longName, shortName, sourceAvailability, meAvailability, internalPortType }; };
    add(0, "Black", "BLK", 0xff, allMe, 1);
    for (let i = 1; i <= nIn; i++) add(i, i <= 8 ? `Camera ${i}` : `Input ${i}`, i <= 8 ? `CAM${i}` : `IN${i}`, 0xff, allMe, 0);
    add(1000, "Color Bars", "BARS", 0xff, allMe, 2);
    add(2001, "Color 1", "COL1", 0xff, allMe, 3); add(2002, "Color 2", "COL2", 0xff, allMe, 3);
    add(3010, "Media Player 1", "MP1", 0xff, allMe, 4); add(3020, "Media Player 2", "MP2", 0xff, allMe, 4);
    for (let m = 0; m < nMe; m++) { add(10010 + m * 10, `ME ${m + 1} Program`, `M${m + 1}PG`, 3, 0, 128); add(10011 + m * 10, `ME ${m + 1} Preview`, `M${m + 1}PV`, 3, 0, 129); }
    for (let a = 1; a <= nAux; a++) add(8000 + a, `Aux ${a}`, `AUX${a}`, 2, 0, 131);
    const mixEffects = Array.from({ length: nMe }, (_, index) => ({ index, programInput: 1 + index, previewInput: 2 + index, transitionPosition: { inTransition: false }, upstreamKeyers: Array.from({ length: 2 }, () => ({ onAir: false, fillSource: 0, cutSource: 0, mixEffectKeyType: 0 })) }));
    const downstreamKeyers = Array.from({ length: 2 }, () => ({ onAir: false, inTransition: false, sources: { fillSource: 0, cutSource: 0 } }));
    const auxilliaries = Array.from({ length: nAux }, (_, i) => (i === 0 ? 10010 : 1 + (i % nIn)));
    const multiViewers = [0, 1].map((index) => ({ index, windows: Array.from({ length: 16 }, (_, w) => ({ windowIndex: w, source: w === 0 ? 10011 : w === 1 ? 10010 : (w - 1) })) }));
    const st: AtemStateLite = { info: { model: 19, productIdentifier: "ATEM 2 M/E Constellation HD (simulator)", apiVersion: 0, capabilities: { mixEffects: nMe, auxilliaries: nAux } }, video: { mixEffects, downstreamKeyers, auxilliaries }, inputs, settings: { multiViewers } };
    if (o.audioRouting !== false) {
      const sources: Record<number, AudioRoutingSourceLite> = {}, outputs: Record<number, AudioRoutingOutputLite> = {};
      const src = (id: number, pair: number, name: string, ext: number, int: number) => { sources[audioId(id, pair)] = { audioSourceId: id, audioChannelPair: pair, externalPortType: ext, internalPortType: int, name }; };
      src(0, 0, "No Audio", 256, 1);
      for (let i = 1; i <= nIn; i++) for (let p = 0; p < 8; p++) src(i, p, `Input ${i}`, 1, 0);
      const nMadi = o.madi ?? 32;
      for (let m = 1; m <= nMadi; m++) src(1500 + m, 0, `MADI ${m}`, 512, 0);
      src(1301, 0, "Microphone", 32, 0); src(1401, 0, "TRS", 2048, 0);
      src(2001, 0, "Media Player 1", 256, 5); src(2002, 0, "Media Player 2", 256, 5);
      src(2101, 0, "Production Talkback", 256, 4); src(2102, 0, "Engineering Talkback", 256, 3);
      src(2301, 0, "Program", 256, 6);
      for (let m = 1; m <= nAux; m++) src(2800 + m, 0, `Mix Minus ${m}`, 256, 0);
      for (let a = 1; a <= nAux; a++) for (let p = 0; p < 8; p++)
        outputs[audioId(2000 + a, p)] = { audioOutputId: 2000 + a, audioChannelPair: p, externalPortType: 1, internalPortType: 10, name: `Aux ${a}`, sourceId: p === 0 ? audioId(2301, 0) : audioId(0, 0) };
      for (let m = 1; m <= nMadi; m++) outputs[audioId(1000 + m, 0)] = { audioOutputId: 1000 + m, audioChannelPair: 0, externalPortType: 512, internalPortType: 10, name: `MADI ${m}`, sourceId: m <= nIn ? audioId(m, 0) : audioId(0, 0) };
      st.fairlight = { audioRouting: { sources, outputs } };
    }
    st.macro = { macroRecorder: { isRecording: false, macroIndex: 0 }, macroProperties: Array.from({ length: o.macros ?? 100 }, () => ({ isUsed: false, name: "", description: "" })) };
    return st;
  }
  /** commands captured while recording, per macro slot */
  macroOps: Record<number, { fn: string; args: any[] }[]> = {};
  private recording: number | null = null;

  private changed(path: string) { setImmediate(() => this.emit("stateChanged", this.state, [path])); }
  private rec(fn: string, args: any[]) {
    this.calls.push({ fn, args }); if (!this.connected) throw new Error("not connected");
    if (this.recording !== null && !fn.startsWith("macro")) this.macroOps[this.recording].push({ fn, args });
  }

  async connect(_address: string, _port?: number) {
    if (this.o.failConnect) { setImmediate(() => this.emit("error", "simulated: no ATEM at this address")); return; }
    setTimeout(() => { this.state = this.built; this.connected = true; this.emit("connected"); }, this.o.connectDelayMs ?? 5);
  }
  async disconnect() { if (this.connected) { this.connected = false; this.emit("disconnected"); } }
  async destroy() { this.connected = false; }
  /** simulate a dropped connection (atem-connection then reconnects on its own) */
  drop() { this.connected = false; this.emit("disconnected"); }
  reconnect() { this.connected = true; this.emit("connected"); }

  // ---- test hooks: things the switcher does on its own (keys, transitions) ----
  setTransition(me: number, on: boolean) { this.state!.video.mixEffects[me]!.transitionPosition = { inTransition: on }; this.changed(`video.mixEffects.${me}.transitionPosition`); }
  setKeyer(me: number, key: number, v: { onAir?: boolean; fill?: number; cut?: number; type?: number }) {
    const k = this.state!.video.mixEffects[me]!.upstreamKeyers![key]!;
    if (v.onAir !== undefined) k.onAir = v.onAir; if (v.fill !== undefined) k.fillSource = v.fill; if (v.cut !== undefined) k.cutSource = v.cut; if (v.type !== undefined) k.mixEffectKeyType = v.type;
    this.changed(`video.mixEffects.${me}.upstreamKeyers.${key}`);
  }
  setDsk(i: number, v: { onAir?: boolean; inTransition?: boolean; fill?: number; cut?: number }) {
    const d = this.state!.video.downstreamKeyers![i]!;
    if (v.onAir !== undefined) d.onAir = v.onAir; if (v.inTransition !== undefined) d.inTransition = v.inTransition; if (v.fill !== undefined) d.sources!.fillSource = v.fill; if (v.cut !== undefined) d.sources!.cutSource = v.cut;
    this.changed(`video.downstreamKeyers.${i}`);
  }

  async changeProgramInput(input: number, me = 0) { this.rec("changeProgramInput", [input, me]); this.state!.video.mixEffects[me]!.programInput = input; this.changed(`video.mixEffects.${me}.programInput`); }
  async changePreviewInput(input: number, me = 0) { this.rec("changePreviewInput", [input, me]); this.state!.video.mixEffects[me]!.previewInput = input; this.changed(`video.mixEffects.${me}.previewInput`); }
  async cut(me = 0) { this.rec("cut", [me]); const m = this.state!.video.mixEffects[me]!; [m.programInput, m.previewInput] = [m.previewInput, m.programInput]; this.changed(`video.mixEffects.${me}`); }
  async autoTransition(me = 0) { this.rec("autoTransition", [me]); await this.cut(me); this.calls.pop(); }
  async setAuxSource(source: number, bus = 0) { this.rec("setAuxSource", [source, bus]); this.state!.video.auxilliaries[bus] = source; this.changed(`video.auxilliaries.${bus}`); }
  async setMultiViewerWindowSource(source: number, mv = 0, window = 0) { this.rec("setMultiViewerWindowSource", [source, mv, window]); this.state!.settings.multiViewers[mv]!.windows[window]!.source = source; this.changed(`settings.multiViewers.${mv}.windows.${window}`); }
  async setFairlightAudioRoutingOutputProperties(outputId: number, props: { sourceId?: number; name?: string }) {
    this.rec("setFairlightAudioRoutingOutputProperties", [outputId, props]);
    const o = this.state!.fairlight?.audioRouting?.outputs[outputId]; if (!o) return;
    if (props.sourceId !== undefined) o.sourceId = props.sourceId; if (props.name !== undefined) o.name = props.name;
    this.changed(`fairlight.audioRouting.outputs.${outputId}`);
  }
  async setFairlightAudioRoutingSourceProperties(sourceId: number, props: { name?: string }) {
    this.rec("setFairlightAudioRoutingSourceProperties", [sourceId, props]);
    const s = this.state!.fairlight?.audioRouting?.sources[sourceId]; if (s && props.name !== undefined) s.name = props.name;
    this.changed(`fairlight.audioRouting.sources.${sourceId}`);
  }
  async saveStartupState() { this.rec("saveStartupState", []); }
  async macroStartRecord(index: number, name: string, description: string) {
    this.rec("macroStartRecord", [index, name, description]);
    const m = this.state!.macro!; if (m.macroRecorder!.isRecording) throw new Error("already recording");
    this.recording = index; this.macroOps[index] = []; m.macroRecorder = { isRecording: true, macroIndex: index };
    m.macroProperties[index] = { isUsed: true, name, description }; this.changed("macro.macroRecorder");
  }
  async macroStopRecord() { this.rec("macroStopRecord", []); this.recording = null; this.state!.macro!.macroRecorder = { isRecording: false, macroIndex: 0 }; this.changed("macro.macroRecorder"); }
}
