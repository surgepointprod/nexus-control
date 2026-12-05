// ATEM switcher control over the ATEM UDP protocol (port 9910) via `atem-connection` (Sofie / NRK, MIT licence).
// Live: program/preview/cut/auto per M/E, aux sources, multiviewer windows, input names and — on models that report it
// (Constellation HD/4K/8K, Television Studio HD8/4K8) — Fairlight "audio routing": which audio source (input channel
// pair, MADI, mic, program, mix-minus, talkback …) feeds each output channel pair (aux SDI embedded, MADI out).
// The ATEM itself announces the routable sources/outputs (ARSP / AROP); routes are set with AROC.
import { EventEmitter } from "node:events";

/** The subset of atem-connection's `Atem` this driver uses (lets tests and the built-in simulator plug in a fake). */
export interface AtemLike {
  on(ev: string, fn: (...a: any[]) => void): any;
  removeAllListeners(ev?: string): any;
  connect(address: string, port?: number): Promise<void>;
  disconnect(): Promise<void>;
  destroy(): Promise<void>;
  readonly state: AtemStateLite | undefined;
  changeProgramInput(input: number, me?: number): Promise<void>;
  changePreviewInput(input: number, me?: number): Promise<void>;
  cut(me?: number): Promise<void>;
  autoTransition(me?: number): Promise<void>;
  setAuxSource(source: number, bus?: number): Promise<void>;
  setMultiViewerWindowSource(source: number, mv?: number, window?: number): Promise<void>;
  setFairlightAudioRoutingOutputProperties(outputId: number, props: { sourceId?: number; name?: string }): Promise<void>;
  setFairlightAudioRoutingSourceProperties(sourceId: number, props: { name?: string }): Promise<void>;
  saveStartupState(): Promise<void>;
  macroStartRecord(index: number, name: string, description: string): Promise<void>;
  macroStopRecord(): Promise<void>;
}
/** Shape of the parts of atem-connection's AtemState we read. */
export interface AtemStateLite {
  info: { model: number; productIdentifier?: string; apiVersion?: number; capabilities?: { mixEffects: number; auxilliaries: number; sources?: number } };
  video: {
    mixEffects: Array<{ index: number; programInput: number; previewInput: number; transitionPosition?: { inTransition: boolean }; upstreamKeyers?: Array<{ onAir: boolean; fillSource: number; cutSource: number; mixEffectKeyType?: number } | undefined> } | undefined>;
    downstreamKeyers?: Array<{ onAir: boolean; inTransition?: boolean; sources?: { fillSource: number; cutSource: number } } | undefined>;
    auxilliaries: Array<number | undefined>;
  };
  inputs: Record<number, { inputId: number; longName: string; shortName: string; sourceAvailability: number; meAvailability: number; internalPortType: number } | undefined>;
  settings: { multiViewers: Array<{ index: number; windows: Array<{ windowIndex: number; source: number } | undefined> } | undefined> };
  macro?: { macroRecorder?: { isRecording: boolean; macroIndex: number }; macroProperties: Array<{ isUsed: boolean; name: string; description: string } | undefined> };
  fairlight?: { audioRouting?: { sources: Record<number, AudioRoutingSourceLite>; outputs: Record<number, AudioRoutingOutputLite> } };
}
export interface AudioRoutingSourceLite { audioSourceId: number; audioChannelPair: number; externalPortType: number; internalPortType: number; name: string }
export interface AudioRoutingOutputLite { audioOutputId: number; audioChannelPair: number; externalPortType: number; internalPortType: number; name: string; sourceId: number }

export const ATEM_PORT = 9910;
export const PAIRS = ["1/2", "3/4", "5/6", "7/8", "9/10", "11/12", "13/14", "15/16"];
/** atem-connection Enums.SourceAvailability / MeAvailability bits */
export const AVAIL = { aux: 1, multiviewer: 2 } as const;
/** Model names for atem-connection Enums.Model (only used for display; unknown ids show the product identifier). */
const MODELS: Record<number, string> = { 11: "Constellation 8K", 12: "Constellation 8K", 18: "Constellation HD 1 M/E", 19: "Constellation HD 2 M/E", 20: "Constellation HD 4 M/E", 28: "Constellation 4K 1 M/E", 29: "Constellation 4K 2 M/E", 30: "Constellation 4K 4 M/E", 31: "Constellation 4K 4 M/E Plus" };
/** full audio routing id = (source or output id << 16) | channel pair */
export const audioId = (id: number, pair: number) => id * 65536 + pair;
export const splitAudioId = (full: number) => ({ id: Math.floor(full / 65536), pair: full % 65536 });

export interface AtemSnapshot {
  model: string; productIdentifier: string;
  mes: { index: number; program: number; preview: number; inTransition: boolean }[];
  auxes: { index: number; source: number }[];
  inputs: { id: number; long: string; short: string; aux: boolean; mv: boolean; me: number; internal: number }[];
  multiviewers: { index: number; windows: { index: number; source: number }[] }[];
  /** macro slots (index 0-based) — used by "Record to macro" */
  macros: { index: number; name: string; used: boolean }[];
  macroRecording: number | null;
  /** null = this model does not report audio routing (not a Constellation / TVS HD8 class switcher, or old firmware) */
  audio: null | {
    sources: { id: number; sourceId: number; pair: number; pairName: string; name: string }[];
    outputs: { id: number; outputId: number; pair: number; pairName: string; name: string; source: number }[];
  };
}
/** What is on the switcher's program / preview buses, read straight from the state (no snapshot): drives tally. */
export interface AtemTally {
  mes: { index: number; program: number; preview: number; inTransition: boolean; keys: { fill: number; cut: number | null }[] }[];
  /** downstream keyers on air (they sit on the main program output) */
  dsks: { onAir: boolean; inTransition: boolean; fill: number; cut: number | null }[];
}
export interface AtemStatus { connected: boolean; connecting: boolean; error: string | null; connectedAt: number | null; reconnects: number }

export class AtemDevice extends EventEmitter {
  status: AtemStatus = { connected: false, connecting: false, error: null, connectedAt: null, reconnects: 0 };
  private atem?: AtemLike;
  constructor(public host: string, public port: number, private factory: () => AtemLike) { super(); }

  async start() {
    if (this.atem) return;
    const a = this.factory(); this.atem = a;
    a.on("connected", () => { this.status = { ...this.status, connected: true, connecting: false, error: null, connectedAt: Date.now() }; this.emit("status"); this.emit("change"); });
    a.on("disconnected", () => { if (this.status.connected) this.status.reconnects++; this.status = { ...this.status, connected: false, connecting: true }; this.emit("status"); this.emit("change"); });
    a.on("stateChanged", () => this.emit("change"));
    a.on("error", (e: any) => { this.status.error = String(e?.message ?? e); this.emit("status"); });
    this.status = { ...this.status, connecting: true, error: null };
    try { await a.connect(this.host, this.port); } catch (e: any) { this.status.error = e?.message ?? String(e); this.emit("status"); }
  }
  async stop() {
    const a = this.atem; this.atem = undefined; if (!a) return;
    a.removeAllListeners();
    try { await a.disconnect(); } catch { /* already gone */ }
    try { await a.destroy(); } catch { /* already gone */ }
    this.status = { ...this.status, connected: false, connecting: false };
    this.emit("status");
  }

  private live(): AtemLike {
    if (!this.atem || !this.status.connected || !this.atem.state) throw new Error(`ATEM ${this.host} not connected`);
    return this.atem;
  }
  private st() { return this.live().state!; }

  /** program / preview inputs per M/E, upstream keyers on air (fill, and cut for luma keys) and DSKs; null while not connected */
  tallyState(): AtemTally | null {
    const s = this.atem?.state; if (!s || !this.status.connected) return null;
    const LUMA = 0;
    return {
      mes: s.video.mixEffects.filter(Boolean).map((m) => ({
        index: m!.index, program: m!.programInput, preview: m!.previewInput, inTransition: !!m!.transitionPosition?.inTransition,
        keys: (m!.upstreamKeyers ?? []).filter((k) => k && k.onAir).map((k) => ({ fill: k!.fillSource, cut: k!.mixEffectKeyType === LUMA && k!.cutSource !== k!.fillSource ? k!.cutSource : null })),
      })),
      dsks: (s.video.downstreamKeyers ?? []).filter(Boolean).map((d) => ({ onAir: !!d!.onAir, inTransition: !!d!.inTransition, fill: d!.sources?.fillSource ?? -1, cut: d!.sources && d!.sources.cutSource !== d!.sources.fillSource ? d!.sources.cutSource : null })),
    };
  }
  snapshot(): AtemSnapshot | null {
    const s = this.atem?.state; if (!s || !this.status.connected) return null;
    const inputs = Object.values(s.inputs).filter(Boolean).map((i) => ({ id: i!.inputId, long: i!.longName, short: i!.shortName, aux: !!(i!.sourceAvailability & AVAIL.aux), mv: !!(i!.sourceAvailability & AVAIL.multiviewer), me: i!.meAvailability, internal: i!.internalPortType }))
      .sort((a, b) => a.id - b.id);
    const ar = s.fairlight?.audioRouting;
    return {
      model: MODELS[s.info.model] ?? s.info.productIdentifier ?? `model ${s.info.model}`, productIdentifier: s.info.productIdentifier ?? "",
      mes: s.video.mixEffects.filter(Boolean).map((m) => ({ index: m!.index, program: m!.programInput, preview: m!.previewInput, inTransition: !!m!.transitionPosition?.inTransition })),
      auxes: s.video.auxilliaries.map((src, index) => ({ index, source: src ?? -1 })),
      inputs,
      multiviewers: s.settings.multiViewers.filter(Boolean).map((mv) => ({ index: mv!.index, windows: mv!.windows.filter(Boolean).map((w) => ({ index: w!.windowIndex, source: w!.source })) })),
      macros: (s.macro?.macroProperties ?? []).map((m, index) => ({ index, name: m?.name ?? "", used: !!m?.isUsed })),
      macroRecording: s.macro?.macroRecorder?.isRecording ? s.macro.macroRecorder.macroIndex : null,
      audio: !ar ? null : {
        sources: Object.entries(ar.sources).map(([id, x]) => ({ id: +id, sourceId: x.audioSourceId, pair: x.audioChannelPair, pairName: PAIRS[x.audioChannelPair] ?? String(x.audioChannelPair), name: x.name })).sort((a, b) => a.sourceId - b.sourceId || a.pair - b.pair),
        outputs: Object.entries(ar.outputs).map(([id, x]) => ({ id: +id, outputId: x.audioOutputId, pair: x.audioChannelPair, pairName: PAIRS[x.audioChannelPair] ?? String(x.audioChannelPair), name: x.name, source: x.sourceId })).sort((a, b) => a.outputId - b.outputId || a.pair - b.pair),
      },
    };
  }

  // ---------- control ----------
  private meCheck(me: number) { const n = this.st().video.mixEffects.length; if (!Number.isInteger(me) || me < 0 || me >= n) throw new Error(`M/E ${me + 1} does not exist (this ATEM has ${n})`); }
  private srcCheck(src: number, what: (i: any) => boolean, label: string) {
    const i = this.st().inputs[src]; if (!i) throw new Error(`source ${src} does not exist on this ATEM`);
    if (!what(i)) throw new Error(`${i.longName} cannot be used on ${label}`);
  }
  async program(me: number, src: number) { this.meCheck(me); this.srcCheck(src, (i) => !!(i.meAvailability & (1 << me)), `M/E ${me + 1}`); await this.live().changeProgramInput(src, me); }
  async preview(me: number, src: number) { this.meCheck(me); this.srcCheck(src, (i) => !!(i.meAvailability & (1 << me)), `M/E ${me + 1}`); await this.live().changePreviewInput(src, me); }
  async cut(me: number) { this.meCheck(me); await this.live().cut(me); }
  async auto(me: number) { this.meCheck(me); await this.live().autoTransition(me); }
  async aux(bus: number, src: number) {
    const n = this.st().video.auxilliaries.length; if (!Number.isInteger(bus) || bus < 0 || bus >= n) throw new Error(`aux ${bus + 1} does not exist (this ATEM has ${n})`);
    this.srcCheck(src, (i) => !!(i.sourceAvailability & AVAIL.aux), "an aux"); await this.live().setAuxSource(src, bus);
  }
  async multiview(mv: number, window: number, src: number) {
    const m = this.st().settings.multiViewers[mv]; if (!m) throw new Error(`multiviewer ${mv + 1} does not exist`);
    if (!m.windows[window]) throw new Error(`multiviewer ${mv + 1} has no window ${window + 1}`);
    this.srcCheck(src, (i) => !!(i.sourceAvailability & AVAIL.multiviewer), "a multiviewer"); await this.live().setMultiViewerWindowSource(src, mv, window);
  }
  /** Route an audio source (full id incl. channel pair) to an audio output channel pair (full id). */
  async audioRoute(output: number, source: number) {
    const ar = this.st().fairlight?.audioRouting; if (!ar) throw new Error("this ATEM does not report audio routing (Constellation / Television Studio HD8 class with current firmware only)");
    if (!ar.outputs[output]) throw new Error(`audio output ${output} does not exist on this ATEM`);
    if (!ar.sources[source]) throw new Error(`audio source ${source} does not exist on this ATEM`);
    await this.live().setFairlightAudioRoutingOutputProperties(output, { sourceId: source });
  }
  async audioRouteMany(xs: { output: number; source: number }[]) { for (const x of xs) await this.audioRoute(x.output, x.source); }
  async audioOutputName(output: number, name: string) {
    const ar = this.st().fairlight?.audioRouting; if (!ar?.outputs[output]) throw new Error(`audio output ${output} does not exist on this ATEM`);
    await this.live().setFairlightAudioRoutingOutputProperties(output, { name: String(name).slice(0, 63) });
  }
  /**
   * "Record to macro": start recording macro `index` on the switcher, send one routing command per output channel pair,
   * stop recording. Running that macro later (from the ATEM, a panel, Companion …) restores the routing without Nexus.
   * Every listed route is sent, including ones already in place, so the macro holds the complete state.
   */
  async recordAudioMacro(index: number, name: string, routes: { output: number; source: number }[], opts: { description?: string; overwrite?: boolean; aux?: { bus: number; source: number }[] } = {}) {
    const st = this.st(); const ar = st.fairlight?.audioRouting ?? { outputs: {}, sources: {} } as NonNullable<NonNullable<AtemStateLite["fairlight"]>["audioRouting"]>;
    if (routes.length && !st.fairlight?.audioRouting) throw new Error("this ATEM does not report audio routing");
    const aux = opts.aux ?? [];
    const slots = st.macro?.macroProperties ?? []; const nm = String(name ?? "").trim().slice(0, 63);
    if (!nm) throw new Error("macro name required");
    if (!Number.isInteger(index) || index < 0 || (slots.length && index >= slots.length)) throw new Error(`macro ${index + 1} does not exist (this ATEM has ${slots.length})`);
    if (st.macro?.macroRecorder?.isRecording) throw new Error(`the ATEM is already recording macro ${st.macro.macroRecorder.macroIndex + 1}`);
    if (slots[index]?.isUsed && !opts.overwrite) throw new Error(`macro ${index + 1} "${slots[index]!.name}" already exists — tick overwrite to replace it`);
    if (!routes.length && !aux.length) throw new Error("nothing to record");
    for (const x of aux) if (x.bus < 0 || x.bus >= st.video.auxilliaries.length || !st.inputs[x.source]) throw new Error(`aux ${x.bus + 1} ← ${x.source} is not valid on this ATEM`);
    for (const r of routes) {
      if (!ar.outputs[r.output]) throw new Error(`audio output ${r.output} does not exist on this ATEM`);
      if (!ar.sources[r.source]) throw new Error(`audio source ${r.source} does not exist on this ATEM`);
    }
    const a = this.live();
    await a.macroStartRecord(index, nm, String(opts.description ?? "Recorded by Nexus Control").slice(0, 255));
    let sent = 0;
    try {
      for (const x of aux) { await a.setAuxSource(x.source, x.bus); sent++; }
      for (const r of routes) { await a.setFairlightAudioRoutingOutputProperties(r.output, { sourceId: r.source }); sent++; }
    }
    finally { await a.macroStopRecord(); }
    return { index, name: nm, sent };
  }
  async saveStartup() { await this.live().saveStartupState(); }
}
