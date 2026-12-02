// Blackmagic Videohub and ATEM as routers of the routing Engine. The Engine works on port numbers per level; this
// file maps them to the device:
//   Videohub: one level (V). Source port n = input n, destination port n = output n (as in the Videohub protocol).
//   ATEM:     level V  = aux (SDI) output video source; levels A1–A8 = embedded channel pairs 1/2 … 15/16 of each
//             audio output (every aux, plus MADI outputs where present: those have pair 1/2 only).
//             Destination port = an audio-output device id (aux n = 2000 + n, MADI out n = 1000 + n).
//             Source port on V = an ATEM video source id, on A1–A8 = an ATEM audio source pair (full id).
//             Port numbers are assigned once (first seen, sorted by id) and stored ('portmap' setting), so they stay
//             put across restarts and firmware changes; new device ids are appended.
import { EventEmitter } from "node:events";
import { Atem } from "atem-connection";
import { Engine, type RouterPort } from "../engine/engine.js";
import type { Db } from "../engine/store.js";
import { VideohubDriver, VIDEOHUB_PORT } from "../videohub/driver.js";
import { VideohubSimulator } from "../videohub/sim.js";
import { AtemDevice, ATEM_PORT, PAIRS, audioId, type AtemLike } from "../atem/device.js";
import { FakeAtem } from "../atem/fake.js";
import { audioMapping, parseXml, routesToEdits, applyEdits } from "../atem/xml.js";
import type { RouterRow, RouterRt } from "./types.js";

export interface BmdConfig { host: string; port: number; enabled: boolean; simulator: boolean }
export interface BmdOptions { atemFactory?: () => AtemLike; videohub?: { reconnectMinMs?: number; pingMs?: number; ackTimeoutMs?: number } }
export const defaultAtemFactory = (): AtemLike => new Atem({ disableMultithreaded: true, disableExitHandlers: true }) as unknown as AtemLike;

export function normaliseBmd(type: "videohub" | "atem", b: any, cur?: BmdConfig): BmdConfig {
  const pick = <T,>(k: string, def: T): T => (b?.[k] === undefined ? (cur as any)?.[k] ?? def : b[k]);
  const simulator = !!pick("simulator", false);
  const host = String(pick("host", "")).trim();
  if (!simulator && !host) throw new Error("IP address required (or use the built-in simulator)");
  if (host && !/^[A-Za-z0-9.\-:\[\]]+$/.test(host)) throw new Error("IP must be an IP address or hostname");
  const defPort = type === "videohub" ? VIDEOHUB_PORT : ATEM_PORT;
  const pv = pick<any>("port", defPort); const port = pv === "" || pv === null ? defPort : Number(pv);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be 1–65535");
  return { host, port, enabled: !!pick("enabled", true), simulator };
}

/** unique names (case-insensitive) */
function uniq(names: string[]) { const seen = new Map<string, number>(); return names.map((n) => { const k = n.toLowerCase(); const c = seen.get(k) ?? 0; seen.set(k, c + 1); return c ? `${n} (${c + 1})` : n; }); }

abstract class BmdRouter extends EventEmitter implements RouterRt {
  engine!: Engine;
  protected notifyT?: NodeJS.Timeout;
  constructor(public row: RouterRow, protected db: Db, protected o: BmdOptions) { super(); }
  get cfg(): BmdConfig { return this.row.config; }
  protected make(levels: number) {
    // a route to what the device already shows produces no change event: confirm it right away
    const port: RouterPort = { connectXpt: async (l, d, s) => { await this.connectXpt(l, d, s); if (this.current(l, d) === s) this.engine.onConnected(l, d, s); } };
    this.engine = new Engine(this.db, port, { sources: 1, dests: 1, levels });
  }
  abstract connectXpt(level: number, dest: number, src: number): Promise<void>;
  /** source port the device currently shows on (level, dest), -1 if unknown */
  abstract current(level: number, dest: number): number;
  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract status(): { up: boolean; label: string; detail?: string };
  abstract extra(): Record<string, unknown>;
  abstract resync(): Promise<void>;
  async configure(b: any) { this.row.config = normaliseBmd(this.row.type as any, b, this.cfg); await this.stop(); await this.start(); }
  protected where() { return this.cfg.simulator ? "built-in simulator" : `${this.cfg.host}:${this.cfg.port}`; }
  /** grow / fit the configured size to the device (never below what existing mappings use) */
  protected fit(sources: number, dests: number) {
    const e = this.engine; if (e.size.sources === sources && e.size.dests === dests) return;
    try { e.setSize({ sources, dests }, "device"); } catch { if (sources > e.size.sources || dests > e.size.dests) try { e.setSize({ sources: Math.max(sources, e.size.sources), dests: Math.max(dests, e.size.dests) }, "device"); } catch { /* keep */ } }
  }
  /** feed the device's current routing into the engine (confirms pending, flags external changes) */
  protected feed(level: number, dest: number, src: number) { if (dest < 0 || src < 0) return; if (this.engine.tally[level]?.[dest] !== src) this.engine.onConnected(level, dest, src); }
  protected throttle(fn: () => void) { if (this.notifyT) return; this.notifyT = setTimeout(() => { this.notifyT = undefined; fn(); }, 20); this.notifyT.unref?.(); }
  abstract generate(kind: "sources" | "dests"): ReturnType<NonNullable<RouterRt["generate"]>>;
  autoGenerated = false;
  /** first time the device is seen and nothing is configured: create names from the device */
  protected autoGen() {
    if (this.autoGenerated || this.engine.vsources.size || this.engine.vdests.size) return; this.autoGenerated = true;
    this.emit("autogen");
  }
}

// ---------------------------------------------------------------- Videohub
export class VideohubRouter extends BmdRouter {
  vh?: VideohubDriver; sim?: VideohubSimulator;
  constructor(row: RouterRow, db: Db, o: BmdOptions) {
    super(row, db, o); this.make(1);
    this.engine.on("change", (ev: any) => { if (["lock", "vdest", "size"].includes(ev?.type)) this.reconcileLocks(); });
  }
  async start() {
    if (!this.cfg.enabled || this.vh) return;
    let host = this.cfg.host, port = this.cfg.port;
    if (this.cfg.simulator) { this.sim = new VideohubSimulator(); port = await this.sim.listen(0); host = "127.0.0.1"; }
    const vh = new VideohubDriver({ host, port, ...this.o.videohub }); this.vh = vh;
    vh.on("change", () => this.throttle(() => this.sync())); vh.on("status", () => this.sync());
    vh.start();
  }
  async stop() { const vh = this.vh; this.vh = undefined; vh?.stop(); await this.sim?.close(); this.sim = undefined; this.engine.setRouterUp(false); }
  private sync() {
    const vh = this.vh; const up = !!vh?.status.connected && !!vh.state.synced;
    if (up !== this.engine.routerUp) this.engine.setRouterUp(up);
    if (!up || !vh) { this.emit("device"); return; }
    const st = vh.state; this.fit(Math.max(1, st.inputs), Math.max(1, st.outputs));
    st.routing.forEach((src, o) => this.feed(0, o, src));
    this.autoGen(); this.reconcileLocks(); this.emit("device");
  }
  async connectXpt(_level: number, dest: number, src: number) {
    const vh = this.vh; if (!vh?.status.connected) throw new Error(`${this.row.name} not connected`);
    if (vh.state.locks[dest] === "L") throw new Error(`output ${dest + 1} is locked by another Videohub client`);
    await vh.route(dest, src);
  }
  current(_level: number, dest: number) { return this.vh?.state.routing[dest] ?? -1; }
  /** Nexus Control locks / protects on a destination ↔ Videohub output lock owned by this connection */
  private reconcileLocks() {
    const vh = this.vh; if (!vh?.status.connected || !vh.state.synced) return;
    const want = new Set<number>(); for (const [vd] of this.engine.locks) { const d = this.engine.vdests.get(vd)?.levels[0]; if (d !== undefined) want.add(d); }
    vh.state.locks.forEach((cur, o) => {
      if (want.has(o) && cur === "U") vh.setLock(o, "lock").catch(() => {});
      else if (!want.has(o) && cur === "O") vh.setLock(o, "unlock").catch(() => {});
    });
  }
  status() {
    const vh = this.vh, s = vh?.status;
    const label = !this.cfg.enabled ? "disabled" : s?.connected && vh!.state.synced ? "connected" : s?.connected && vh!.state.present === "false" ? "no Videohub attached" : s?.connected ? "syncing" : s?.error ? "offline" : "connecting";
    return { up: !!s?.connected && !!vh?.state.synced, label, detail: `${this.where()}${s?.error ? ` · ${s.error}` : ""}`, enabled: this.cfg.enabled };
  }
  extra() {
    const vh = this.vh;
    return { device: { ...this.cfg, target: this.where(), status: vh?.status ?? null, model: vh?.state.model ?? "", friendlyName: vh?.state.friendlyName ?? "", inputs: vh?.state.inputs ?? 0, outputs: vh?.state.outputs ?? 0, inputLabels: vh?.state.inputLabels ?? [], outputLabels: vh?.state.outputLabels ?? [], locks: vh?.state.locks ?? [] } };
  }
  async resync() { if (this.vh) { await this.stop(); await this.start(); } }
  generate(kind: "sources" | "dests") {
    const st = this.vh?.state; if (!st?.synced) throw new Error(`${this.row.name} is not connected — names come from the Videohub labels`);
    if (kind === "sources") return { sources: uniq(st.inputLabels.map((l, i) => l || `IN ${i + 1}`)).map((name, port) => ({ name, port, levels: [0] })) };
    return { dests: uniq(st.outputLabels.map((l, i) => l || `OUT ${i + 1}`)).map((name, port) => ({ name, port, levels: [0] })) };
  }
  /** Videohub labels → names of the Sources / Destinations mapped 1:1 to those ports (created if missing) */
  pullLabels(actor: string) {
    const st = this.vh?.state; if (!st?.synced) throw new Error(`${this.row.name} is not connected`);
    const e = this.engine; let renamed = 0, created = 0;
    const apply = (labels: string[], isSrc: boolean) => labels.forEach((label, port) => {
      const name = label.trim(); if (!name) return;
      const cur = isSrc ? [...e.vsources.values()].find((v) => v.kind === "source" && (v.levels[0] as any)?.port === port) : [...e.vdests.values()].find((v) => v.levels[0] === port);
      const pool = isSrc ? [...e.vsources.values()] : [...e.vdests.values()];
      if (pool.some((v) => v !== cur && v.name.toLowerCase() === name.toLowerCase())) return; // name used elsewhere: leave it
      if (cur) { if (cur.name !== name) { isSrc ? e.renameVSource(cur.id, name) : e.renameVDest(cur.id, name); renamed++; } }
      else { isSrc ? e.createVSource(name, { 0: { t: "p", port } }, actor, "source") : e.createVDest(name, { 0: port }, actor); created++; }
    });
    apply(st.inputLabels, true); apply(st.outputLabels, false);
    return { renamed, created };
  }
  /** names → Videohub labels (first Source / Destination mapped to each port) */
  async pushLabels() {
    const vh = this.vh; if (!vh?.state.synced) throw new Error(`${this.row.name} is not connected`);
    let sent = 0; const e = this.engine;
    for (const v of [...e.vsources.values()].sort((a, b) => a.id - b.id)) { const t = v.levels[0]; if (v.kind === "source" && t?.t === "p" && t.port < vh.state.inputs && vh.state.inputLabels[t.port] !== v.name) { await vh.setLabel("input", t.port, v.name); sent++; } }
    for (const v of [...e.vdests.values()].sort((a, b) => a.id - b.id)) { const d = v.levels[0]; if (d !== undefined && d < vh.state.outputs && vh.state.outputLabels[d] !== v.name) { await vh.setLabel("output", d, v.name); sent++; } }
    return { sent };
  }
}

// ---------------------------------------------------------------- ATEM
export const ATEM_LEVELS = 9; // V + A1–A8
interface PortMap { v: number[]; a: number[]; d: number[] }
export class AtemRouter extends BmdRouter {
  dev?: AtemDevice;
  map: PortMap;
  constructor(row: RouterRow, db: Db, o: BmdOptions) {
    super(row, db, o); this.make(ATEM_LEVELS);
    const saved = db.all("SELECT value FROM setting WHERE key='portmap'")[0]?.value as string | undefined;
    this.map = saved ? JSON.parse(saved) : { v: [], a: [], d: [] };
  }
  async start() {
    if (!this.cfg.enabled || this.dev) return;
    const factory = this.cfg.simulator ? () => new FakeAtem() : this.o.atemFactory ?? defaultAtemFactory;
    const dev = new AtemDevice(this.cfg.host, this.cfg.port, factory); this.dev = dev;
    dev.on("change", () => this.throttle(() => this.sync())); dev.on("status", () => this.sync());
    await dev.start();
  }
  async stop() { const d = this.dev; this.dev = undefined; await d?.stop(); this.engine.setRouterUp(false); }
  snapshot() { return this.dev?.snapshot() ?? null; }
  /** Grow the port tables with ids the switcher reports; returns true if anything was added. */
  private learn(s: NonNullable<ReturnType<AtemDevice["snapshot"]>>) {
    const add = (list: number[], ids: number[], order?: (a: number, b: number) => number) => { const fresh = [...new Set(ids)].filter((x) => !list.includes(x)).sort(order ?? ((a, b) => a - b)); list.push(...fresh); return fresh.length > 0; };
    const auxFirst = (a: number, b: number) => (a >= 2001 ? 0 : 1) - (b >= 2001 ? 0 : 1) || a - b;
    let grew = add(this.map.v, s.inputs.filter((i) => i.aux).map((i) => i.id).concat(s.auxes.map((x) => x.source).filter((x) => x >= 0)));
    grew = add(this.map.a, (s.audio?.sources ?? []).map((x) => x.id)) || grew;
    grew = add(this.map.d, s.auxes.map((x) => 2001 + x.index).concat((s.audio?.outputs ?? []).map((o) => o.outputId)), auxFirst) || grew;
    if (grew) this.db.run("INSERT OR REPLACE INTO setting VALUES ('portmap', ?)", [JSON.stringify(this.map)]);
    return grew;
  }
  private sync() {
    const s = this.snapshot(); const up = !!s;
    if (up !== this.engine.routerUp) this.engine.setRouterUp(up);
    if (!s) { this.emit("device"); return; }
    this.learn(s);
    this.fit(Math.max(1, this.map.v.length, this.map.a.length), Math.max(1, this.map.d.length));
    for (const x of s.auxes) this.feed(0, this.map.d.indexOf(2001 + x.index), this.map.v.indexOf(x.source));
    for (const o of s.audio?.outputs ?? []) if (o.pair < ATEM_LEVELS - 1) this.feed(o.pair + 1, this.map.d.indexOf(o.outputId), this.map.a.indexOf(o.source));
    this.autoGen(); this.emit("device");
  }
  async connectXpt(level: number, dest: number, src: number) {
    const dev = this.dev; if (!dev?.status.connected) throw new Error(`${this.row.name} not connected`);
    const out = this.map.d[dest]; if (out === undefined) throw new Error(`destination ${dest + 1} is not known on this ATEM yet`);
    if (level === 0) {
      if (out < 2001) throw new Error(`destination ${dest + 1} (MADI out ${out - 1000}) has no video`);
      const v = this.map.v[src]; if (v === undefined) throw new Error(`video source ${src + 1} is not known on this ATEM`);
      await dev.aux(out - 2001, v); return;
    }
    const a = this.map.a[src]; if (a === undefined) throw new Error(`audio source ${src + 1} is not known on this ATEM`);
    await dev.audioRoute(audioId(out, level - 1), a);
  }
  current(level: number, dest: number) {
    const s = this.snapshot(), out = this.map.d[dest]; if (!s || out === undefined) return -1;
    if (level === 0) { const x = s.auxes.find((a) => 2001 + a.index === out); return x ? this.map.v.indexOf(x.source) : -1; }
    const o = s.audio?.outputs.find((y) => y.id === audioId(out, level - 1)); return o ? this.map.a.indexOf(o.source) : -1;
  }
  /** port ↔ device id helpers (tests, XML) */
  destPort(outputId: number) { return this.map.d.indexOf(outputId); }
  audioPort(fullId: number) { return this.map.a.indexOf(fullId); }
  videoPort(id: number) { return this.map.v.indexOf(id); }
  status() {
    const s = this.dev?.status; const up = !!this.snapshot();
    return { up, label: !this.cfg.enabled ? "disabled" : up ? "connected" : s?.error ? "offline" : "connecting", detail: `${this.where()}${s?.error ? ` · ${s.error}` : ""}`, enabled: this.cfg.enabled };
  }
  extra() {
    const s = this.snapshot();
    // what each port is, for tooltips and the Router size page
    const vName = (id: number) => s?.inputs.find((i) => i.id === id)?.long ?? `video ${id}`;
    const aName = (id: number) => { const x = s?.audio?.sources.find((y) => y.id === id); return x ? this.audioLabel(s!, x) : `audio ${id}`; };
    return { device: { ...this.cfg, target: this.where(), status: this.dev?.status ?? null }, atem: s, portmap: { video: this.map.v.map(vName), audio: this.map.a.map(aName), dests: this.map.d.map((d) => (d >= 2001 ? `Aux ${d - 2000}` : `MADI out ${d - 1000}`)) } };
  }
  async resync() { if (this.dev) { await this.stop(); await this.start(); } }
  private audioLabel(s: NonNullable<ReturnType<AtemDevice["snapshot"]>>, x: { sourceId: number; pair: number; name: string }) {
    const pairs = s.audio!.sources.filter((y) => y.sourceId === x.sourceId).length;
    const base = x.name.replace(/\s+\d+\/\d+$/, "");
    return x.sourceId === 0 || pairs <= 1 ? x.name : `${base} ${PAIRS[x.pair] ?? x.pair}`;
  }
  /**
   * Names from the switcher. Video sources use the ATEM short name on V. An SDI input that also carries embedded
   * audio becomes "<short> V" (video only) plus a Virtual "<short>" = video + its pairs on A1–A8, so routing CAM1
   * takes picture and sound together. Audio source pairs are named as the switcher names them ("Input 1 3/4",
   * "MADI 5", "Microphone"), mapped on all audio levels: the destination level picks the output pair.
   */
  generate(kind: "sources" | "dests") {
    const s = this.snapshot(); if (!s) throw new Error(`${this.row.name} is not connected — names come from the switcher`);
    this.learn(s); const A = Array.from({ length: ATEM_LEVELS - 1 }, (_, i) => i + 1);
    if (kind === "dests") {
      const names = uniq(this.map.d.map((d) => d >= 2001 ? (s.inputs.find((i) => i.id === 8000 + d - 2000)?.short || `AUX${d - 2000}`) : `MADI OUT ${d - 1000}`));
      return { dests: this.map.d.map((d, port) => {
        const pairs = (s.audio?.outputs ?? []).filter((o) => o.outputId === d && o.pair < ATEM_LEVELS - 1).map((o) => o.pair + 1);
        return { name: names[port], port, levels: [...(d >= 2001 ? [0] : []), ...pairs] };
      }) };
    }
    const audio = s.audio?.sources ?? [];
    const withAudio = new Set(audio.filter((x) => x.sourceId > 0 && x.sourceId < 1000).map((x) => x.sourceId));
    const vNames = this.map.v.map((id) => { const i = s.inputs.find((x) => x.id === id); const short = i?.short || i?.long || `SRC ${id}`; return withAudio.has(id) ? `${short} V` : short; });
    const aNames = this.map.a.map((id) => { const x = audio.find((y) => y.id === id); return x ? this.audioLabel(s, x) : `AUDIO ${id}`; });
    const all = uniq([...vNames, ...aNames]);
    const sources = [
      ...this.map.v.map((_, port) => ({ name: all[port], port, levels: [0] })),
      ...this.map.a.map((_, port) => ({ name: all[this.map.v.length + port], port, levels: audio.length ? A : [] })).filter((x) => x.levels.length),
    ];
    const taken = new Set(all.map((n) => n.toLowerCase()));
    const virtuals = [...withAudio].filter((id) => this.map.v.includes(id)).map((id) => {
      const vname = all[this.map.v.indexOf(id)]; const name = vname.replace(/ V$/, "");
      if (taken.has(name.toLowerCase())) return null;
      const levels: Record<number, string> = { 0: vname };
      for (const l of A) { const full = audioId(id, l - 1); const p = this.map.a.indexOf(full); if (p >= 0) levels[l] = all[this.map.v.length + p]; }
      return { name, levels };
    }).filter((x): x is { name: string; levels: Record<number, string> } => !!x);
    return { sources, virtuals };
  }
  /** Record the switcher's current aux + audio routing into a macro slot. */
  async recordMacro(index: number, name: string, overwrite: boolean) {
    const dev = this.dev, s = this.snapshot(); if (!dev || !s) throw new Error(`${this.row.name} not connected`);
    const routes = (s.audio?.outputs ?? []).map((o) => ({ output: o.id, source: o.source }));
    const aux = s.auxes.filter((x) => x.source >= 0).map((x) => ({ bus: x.index, source: x.source }));
    return dev.recordAudioMacro(index, name, routes, { overwrite, aux, description: `Routing recorded by Nexus Control (${this.row.name})` });
  }
  /** ATEM Software Control XML → route this switcher through the engine (same as typing the routes in the grid). */
  xmlToRouter(xml: string, actor: string) {
    const m = audioMapping(parseXml(xml)); if (!m) throw new Error("no audio mapping (elements with id + sourceId) in this file");
    let routed = 0, same = 0; const skipped: string[] = [];
    for (const o of m.outputs) {
      const dest = this.destPort(o.outputId), src = this.audioPort(o.sourceId), level = o.pair + 1;
      if (dest < 0 || src < 0 || level >= ATEM_LEVELS) { skipped.push(o.name || String(o.id)); continue; }
      if (this.engine.tally[level]?.[dest] === src) { same++; continue; }
      const r = this.engine.take(dest, { t: "p", port: src }, [level], actor);
      if (r.held.length) skipped.push(`${o.name} (${r.held[0].reason})`); else routed++;
    }
    return { routed, same, skipped };
  }
  /** this switcher's current audio routing written into an ATEM Software Control XML (only sourceId values change) */
  xmlFromRouter(xml: string) {
    const s = this.snapshot(); if (!s?.audio) throw new Error(`${this.row.name} has no live audio routing`);
    const r = routesToEdits(xml, Object.fromEntries(s.audio.outputs.map((o) => [String(o.id), o.source])));
    return { ...applyEdits(xml, r.edits), notInFile: r.unknownOutputs.length, unknownSources: r.unknownSources.length };
  }
}
