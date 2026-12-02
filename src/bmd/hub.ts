// Blackmagic devices: Videohub routers (TCP 9990) and ATEM switchers (UDP 9910). Each device is its own router with its
// own grid; the Ultrix SW-P-08 engine is not involved, so Ultrix behaviour is unchanged.
import { EventEmitter } from "node:events";
import { Atem } from "atem-connection";
import { Store } from "../engine/store.js";
import { VideohubDriver, VIDEOHUB_PORT } from "../videohub/driver.js";
import { VideohubSimulator } from "../videohub/sim.js";
import { AtemDevice, ATEM_PORT, type AtemLike } from "../atem/device.js";
import { FakeAtem } from "../atem/fake.js";

export type BmdKind = "videohub" | "atem";
export interface BmdDevice { id: number; kind: BmdKind; name: string; host: string; port: number; enabled: boolean; simulator: boolean }
export interface AudioPreset { id: number; device: number; name: string; routes: Record<string, number>; created: number }
interface Rt { vh?: VideohubDriver; sim?: VideohubSimulator; atem?: AtemDevice }

export interface BmdHubOptions {
  /** factory for real ATEM connections (tests inject fakes) */
  atemFactory?: () => AtemLike;
  videohub?: { reconnectMinMs?: number; pingMs?: number; ackTimeoutMs?: number };
  log?: (actor: string, action: string, detail: unknown) => void;
}

export const defaultAtemFactory = (): AtemLike => new Atem({ disableMultithreaded: true, disableExitHandlers: true }) as unknown as AtemLike;

export class BmdHub extends EventEmitter {
  devices = new Map<number, BmdDevice>();
  presets: AudioPreset[] = [];
  private rt = new Map<number, Rt>();
  private nextId = 1; private nextPreset = 1; private started = false;
  private notifyT?: NodeJS.Timeout;

  constructor(private store: Store, private o: BmdHubOptions = {}) {
    super();
    const saved = store.all("SELECT value FROM setting WHERE key='bmd_devices'")[0]?.value as string | undefined;
    if (saved) for (const d of JSON.parse(saved) as BmdDevice[]) { this.devices.set(d.id, d); this.nextId = Math.max(this.nextId, d.id + 1); }
    const ps = store.all("SELECT value FROM setting WHERE key='atem_audio_presets'")[0]?.value as string | undefined;
    if (ps) { this.presets = JSON.parse(ps); this.nextPreset = Math.max(1, ...this.presets.map((p) => p.id + 1)); }
  }
  private log(actor: string, action: string, detail: unknown) { this.o.log?.(actor, action, detail); }
  /** coalesce bursts (an ATEM sends many state updates during a transition) into one push */
  private notify() { if (this.notifyT) return; this.notifyT = setTimeout(() => { this.notifyT = undefined; this.emit("change"); }, 60); this.notifyT.unref?.(); }

  async start() { this.started = true; for (const d of this.devices.values()) await this.up(d); }
  async stop() { this.started = false; clearTimeout(this.notifyT); for (const id of [...this.rt.keys()]) await this.down(id); }

  private async up(d: BmdDevice) {
    if (!this.started || !d.enabled) return;
    const r: Rt = {}; this.rt.set(d.id, r);
    if (d.kind === "videohub") {
      let host = d.host, port = d.port;
      if (d.simulator) { r.sim = new VideohubSimulator(); port = await r.sim.listen(0); host = "127.0.0.1"; }
      r.vh = new VideohubDriver({ host, port, ...this.o.videohub });
      r.vh.on("change", () => this.notify()); r.vh.on("status", () => this.notify());
      r.vh.start();
    } else {
      const factory = d.simulator ? () => new FakeAtem() : this.o.atemFactory ?? defaultAtemFactory;
      r.atem = new AtemDevice(d.host, d.port, factory);
      r.atem.on("change", () => this.notify()); r.atem.on("status", () => this.notify());
      await r.atem.start();
    }
    this.notify();
  }
  private async down(id: number) {
    const r = this.rt.get(id); if (!r) return; this.rt.delete(id);
    r.vh?.stop(); await r.sim?.close(); await r.atem?.stop();
    this.notify();
  }

  // ---------- config ----------
  normalise(b: any, cur?: BmdDevice): BmdDevice {
    const pick = <T,>(k: string, def: T): T => (b[k] === undefined ? (cur as any)?.[k] ?? def : b[k]);
    const kind: BmdKind = cur?.kind ?? (b.kind === "atem" ? "atem" : b.kind === "videohub" ? "videohub" : (() => { throw new Error("kind must be videohub or atem"); })());
    const name = String(pick("name", "")).trim(); if (!name) throw new Error("name required");
    const simulator = !!pick("simulator", false);
    const host = String(pick("host", "")).trim();
    if (!simulator && !host) throw new Error("IP address required (or use the built-in simulator)");
    if (host && !/^[A-Za-z0-9.\-:\[\]]+$/.test(host)) throw new Error("IP must be an IP address or hostname");
    const defPort = kind === "videohub" ? VIDEOHUB_PORT : ATEM_PORT;
    const pv = pick<any>("port", defPort); const port = pv === "" || pv === null ? defPort : Number(pv);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be 1–65535");
    return { id: cur?.id ?? 0, kind, name, host, port, enabled: !!pick("enabled", true), simulator };
  }
  private save() { this.store.run("INSERT OR REPLACE INTO setting VALUES ('bmd_devices', ?)", [JSON.stringify([...this.devices.values()])]); }
  async create(b: any, actor: string) {
    const d = this.normalise(b ?? {}); d.id = this.nextId++;
    if ([...this.devices.values()].some((x) => x.name.toLowerCase() === d.name.toLowerCase())) throw new Error(`name "${d.name}" exists`);
    this.devices.set(d.id, d); this.save(); this.log(actor, "bmd.create", { id: d.id, kind: d.kind, name: d.name, host: d.host });
    await this.up(d); return d;
  }
  async update(id: number, b: any, actor: string) {
    const cur = this.devices.get(id); if (!cur) throw new Error("unknown device");
    const d = this.normalise(b ?? {}, cur);
    if ([...this.devices.values()].some((x) => x.id !== id && x.name.toLowerCase() === d.name.toLowerCase())) throw new Error(`name "${d.name}" exists`);
    this.devices.set(id, d); this.save(); this.log(actor, "bmd.update", { id, name: d.name, host: d.host, enabled: d.enabled });
    const reconnect = d.host !== cur.host || d.port !== cur.port || d.enabled !== cur.enabled || d.simulator !== cur.simulator || !this.rt.has(id);
    if (reconnect) { await this.down(id); await this.up(d); } else this.notify();
    return d;
  }
  async remove(id: number, actor: string) {
    const d = this.devices.get(id); if (!d) throw new Error("unknown device");
    await this.down(id); this.devices.delete(id); this.save();
    this.presets = this.presets.filter((p) => p.device !== id); this.savePresets();
    this.log(actor, "bmd.delete", { id, name: d.name }); this.notify();
  }
  async reconnect(id: number) { const d = this.devices.get(id); if (!d) throw new Error("unknown device"); await this.down(id); await this.up(d); }

  // ---------- access ----------
  videohub(id: number) {
    const d = this.devices.get(id); if (!d || d.kind !== "videohub") throw new Error("unknown Videohub");
    const vh = this.rt.get(id)?.vh; if (!vh) throw new Error(`${d.name} is disabled`);
    return { d, vh };
  }
  atem(id: number) {
    const d = this.devices.get(id); if (!d || d.kind !== "atem") throw new Error("unknown ATEM");
    const a = this.rt.get(id)?.atem; if (!a) throw new Error(`${d.name} is disabled`);
    return { d, a };
  }
  /** test hook: the built-in Videohub simulator of a device */
  simOf(id: number) { return this.rt.get(id)?.sim; }

  // ---------- ATEM audio routing presets (stored in Nexus Control, recalled live) ----------
  private savePresets() { this.store.run("INSERT OR REPLACE INTO setting VALUES ('atem_audio_presets', ?)", [JSON.stringify(this.presets)]); }
  /**
   * Save a preset. Without `given` it stores the switcher's current live routing; with `given` (e.g. from the XML grid)
   * it stores those routes. device 0 = library preset not tied to a switcher (XML files share the protocol's ids).
   */
  savePreset(device: number, name: string, actor: string, given?: Record<string, number>) {
    const nm = String(name ?? "").trim(); if (!nm) throw new Error("preset name required");
    let routes: Record<string, number>;
    if (given) {
      if (device !== 0) this.atem(device);
      routes = {}; for (const [k, v] of Object.entries(given)) { if (!/^\d+$/.test(k) || !Number.isInteger(Number(v)) || Number(v) < 0) throw new Error(`bad route ${k} → ${v}`); routes[k] = Number(v); }
      if (!Object.keys(routes).length) throw new Error("preset has no routes");
    } else {
      const { a, d } = this.atem(device); const snap = a.snapshot(); if (!snap?.audio) throw new Error(`${d.name} has no live audio routing to store`);
      routes = Object.fromEntries(snap.audio.outputs.map((o) => [String(o.id), o.source]));
    }
    const ex = this.presets.find((p) => p.device === device && p.name.toLowerCase() === nm.toLowerCase());
    const p: AudioPreset = ex ? { ...ex, routes, created: Date.now() } : { id: this.nextPreset++, device, name: nm, routes, created: Date.now() };
    this.presets = [...this.presets.filter((x) => x !== ex), p]; this.savePresets(); this.log(actor, "atem.audio.preset.save", { device, name: nm }); this.notify();
    return p;
  }
  async recallPreset(id: number, actor: string) {
    const p = this.presets.find((x) => x.id === id); if (!p) throw new Error("unknown preset");
    if (!p.device) throw new Error("library preset — load it into a switcher's grid or an XML file");
    const { a } = this.atem(p.device); const snap = a.snapshot(); if (!snap?.audio) throw new Error("ATEM not connected");
    const cur = new Map(snap.audio.outputs.map((o) => [o.id, o.source]));
    const xs = Object.entries(p.routes).map(([o, s]) => ({ output: +o, source: s })).filter((x) => cur.has(x.output) && cur.get(x.output) !== x.source);
    await a.audioRouteMany(xs); this.log(actor, "atem.audio.preset.recall", { device: p.device, name: p.name, changed: xs.length });
    return { changed: xs.length };
  }
  presetRoutes(id: number) { const p = this.presets.find((x) => x.id === id); if (!p) throw new Error("unknown preset"); return p; }
  /** Record the current routing (or a stored preset) into an ATEM macro slot. */
  async recordMacro(device: number, b: { index: number; name: string; overwrite?: boolean; preset?: number; description?: string }, actor: string) {
    const { a, d } = this.atem(device); const snap = a.snapshot(); if (!snap?.audio) throw new Error(`${d.name} has no live audio routing`);
    const outs = new Set(snap.audio.outputs.map((o) => o.id));
    const routes = b.preset ? Object.entries(this.presetRoutes(b.preset).routes).map(([o, s]) => ({ output: +o, source: s })).filter((x) => outs.has(x.output))
      : snap.audio.outputs.map((o) => ({ output: o.id, source: o.source }));
    const r = await a.recordAudioMacro(b.index, b.name, routes, { overwrite: !!b.overwrite, description: b.description });
    this.log(actor, "atem.audio.macro.record", { device: d.name, macro: b.index + 1, name: r.name, routes: r.sent, preset: b.preset ?? null });
    return r;
  }
  deletePreset(id: number, actor: string) { const p = this.presets.find((x) => x.id === id); if (!p) throw new Error("unknown preset"); this.presets = this.presets.filter((x) => x !== p); this.savePresets(); this.log(actor, "atem.audio.preset.delete", { name: p.name }); this.notify(); }

  // ---------- state for the UI ----------
  snapshot() {
    return {
      bmd: [...this.devices.values()].map((d) => {
        const r = this.rt.get(d.id);
        if (d.kind === "videohub") {
          const vh = r?.vh;
          return { ...d, status: vh ? { ...vh.status, target: vh.target } : null, videohub: vh?.status.connected ? vh.state : null };
        }
        const a = r?.atem;
        return { ...d, status: a ? a.status : null, atem: a?.snapshot() ?? null, presets: this.presets.filter((p) => p.device === d.id).map(presetInfo) };
      }),
      audioLibrary: this.presets.filter((p) => !p.device).map(presetInfo),
    };
  }
}
const presetInfo = (p: AudioPreset) => ({ id: p.id, name: p.name, created: p.created, count: Object.keys(p.routes).length });
