// TSL tally hub: listens for tally from switchers (tally IN), resolves it through routes / virtuals / buses to logical
// sources, and drives UMD text + tally on multiviewers and other displays (tally/UMD OUT).
import dgram from "node:dgram";
import net from "node:net";
import { Engine } from "../engine/engine.js";
import { Store } from "../engine/store.js";
import { decode31All, decode5, encode31, encode5, splitRaw5, Unwrap5, wrap5, DLE, type Colour } from "./codec.js";

export type Protocol = "3.1" | "5.0";
export type Transport = "udp" | "tcp";
export type Direction = "in" | "out" | "both";
/** `router` is the router the destination lives on (1 = the default router) */
/** `me` (0-based, null = all M/Es) picks which ATEM M/E's program / preview an address carries; it only applies while tally is split per M/E */
export interface MapEntry { addr: number; vdest: number; router: number; me: number | null }
export interface TallySettings { tallySplit: "combined" | "perMe"; tallyMes: number[] }
/** What the hub needs from the routing side: any number of routers, each with its own engine, joined by tie lines. */
export interface TallySystem {
  /** default router's engine: event bus + audit log */
  engine: Engine;
  engineOf(router: number): Engine | undefined;
  onChange(fn: (ev: any) => void): void;
  begin(): { sourcesOn(router: number, vdest: number): Set<string>; shown(router: number, vdest: number): { router: number; vs: number } | null; atem?(): { router: number; me: number; pgm: Set<string>; pvw: Set<string> }[] };
  settings?(): TallySettings;
  /** most M/Es on any connected ATEM */
  meCount?(): number;
}
/** a lone engine as a one-router system (router 1) */
export function soloSystem(engine: Engine): TallySystem {
  const key = (vs: number) => `1:${vs}`;
  const ctx = {
    sourcesOn(_r: number, vd: number) { const r = engine.routes()[vd]; const out = new Set<number>(); if (r) for (const l of Object.values(r.levels)) if (l.vs !== null) engine.upstream(l.vs, out); return new Set([...out].map(key)); },
    shown(_r: number, vd: number) { const r = engine.routes()[vd]; const vs = r ? r.vs ?? Object.values(r.levels).map((l) => l.vs).find((x) => x !== null) ?? null : null; return vs === null ? null : { router: 1, vs }; },
  };
  return { engine, engineOf: (r) => (r === 1 ? engine : undefined), onChange: (fn) => { engine.on("change", fn); }, begin: () => ctx };
}
export interface TslDevice {
  id: number; name: string; enabled: boolean; protocol: Protocol; transport: Transport; direction: Direction;
  /** IN: sender IP to accept from (blank = any). OUT: display IP to send to. */
  host: string;
  /** OUT: port on the display (Ultrix: 3.1 UDP 4490 / TCP 5727, 5.0 UDP 4492 / TCP 5729) */
  port: number;
  /** IN: port Nexus Control listens on (0 = any free port, for tests) */
  listenPort: number;
  /** 5.0 OUT: screen index; brightness 0–3 */
  screen: number; brightness: number;
  /** 3.1 tally bits (1–4) that mean program / preview (Carbonite 3.1: program 2, preview 1) */
  pgmBit: number; pvwBit: number;
  /** IN: offline when nothing received for this many seconds (0 = never) */
  timeoutS: number;
  /** OUT: resend everything every N seconds */
  refreshS: number;
  inMap: MapEntry[]; outMap: MapEntry[];
  /** OUT: transport to the display (may differ from the tally-in transport; Carbonite accepts names on TCP only) */
  outTransport: Transport;
  /** OUT: include tally bits (default off for "both" so tally from a switcher is not echoed back to it) */
  sendTally: boolean;
  /** BOTH: send UMD names on the tally-in addresses (same address → destination map) instead of outMap */
  outUsesInMap: boolean;
  /** IN: accept tally only from this source IP (blank = any). Separate from host, because a Carbonite sends from its FRAME IP, which may not be the address names go to. */
  inFrom: string;
  /** OUT: gap between packets in ms; every packet is its own write/datagram (Carbonite mis-parses coalesced 3.1 packets) */
  txGapMs: number;
}
export interface SentName { addr: number; text: string; tally: string | null; ts: number }
export interface RxLogEntry { ts: number; listener: string; from: string; bytes: number; proto: string; addrs: number[]; matched: string[] }
export type TallyState = "pgm" | "pvw" | "both";
export type Override = TallyState | "off";
interface Rx { pgm: boolean; pvw: boolean; text: string; ts: number; from: string }
interface DevRt {
  rx: Map<number, Rx>; rxPackets: number; lastRx: number | null; rxOnline: boolean; rxError: string | null;
  tcp?: net.Socket; tcpUp: boolean; txPackets: number; lastTx: number | null; txError: string | null; retry?: NodeJS.Timeout; refresh?: NodeJS.Timeout;
  sent: Map<number, string>; backoff: number;
  q: Map<number, { pkt: Buffer; text: string; tally: string | null }>; pumpT?: NodeJS.Timeout; pumping: boolean;
  bytesTx: number; reconnects: number; errors: number; lastErrorAt: number | null; connectedAt: number | null; names: Map<number, SentName>;
}

export const ULTRIX_PORTS = { "3.1": { udp: 4490, tcp: 5727 }, "5.0": { udp: 4492, tcp: 5729 } } as const;
const ms = (o: unknown) => Number(o);
const both = (a: boolean, b: boolean): TallyState | null => (a && b ? "both" : a ? "pgm" : b ? "pvw" : null);

export class TslHub {
  devices = new Map<number, TslDevice>();
  /** tally keys are "router:id" */
  private ov = new Map<string, Override>();
  private srcFlat = new Map<string, TallyState>();
  private destFlat = new Map<string, TallyState>();
  /** per M/E (index) tally maps, router:id keys, only while split per M/E */
  private meFlat = new Map<number, Map<string, TallyState>>();
  /** per router: tally by source / destination id */
  tallyBy = new Map<number, { src: Map<number, TallyState>; dest: Map<number, TallyState> }>();
  /** the default router's tally (as before multiple routers) */
  get srcTally() { return this.tallyBy.get(1)?.src ?? new Map<number, TallyState>(); }
  get destTally() { return this.tallyBy.get(1)?.dest ?? new Map<number, TallyState>(); }
  get overrides() { return new Map([...this.ov].filter(([k]) => k.startsWith("1:")).map(([k, v]) => [+k.slice(2), v] as [number, Override])); }
  private sys: TallySystem; engine: Engine;
  private ctxV?: ReturnType<TallySystem["begin"]>; private ctxAt = 0;
  private rt = new Map<number, DevRt>();
  private listeners = new Map<string, { kind: Transport; port: number; udp?: dgram.Socket; tcp?: net.Server; error?: string; conns: Set<net.Socket> }>();
  private udpOut?: dgram.Socket;
  private nextId = 1;
  private timer?: NodeJS.Timeout; private tick?: NodeJS.Timeout;
  private stopped = false;

  constructor(system: Engine | TallySystem, private store: Store) {
    this.sys = system instanceof Engine ? soloSystem(system) : system; this.engine = this.sys.engine;
    const saved = store.all("SELECT value FROM setting WHERE key='tsl_devices'")[0]?.value as string | undefined;
    if (saved) for (const d of JSON.parse(saved) as TslDevice[]) { this.devices.set(d.id, this.normalise(d)); this.nextId = Math.max(this.nextId, d.id + 1); }
    this.sys.onChange((ev: any) => { if (ev?.type !== "alert" && ev?.type !== "srctally") this.schedule(); });
  }

  start() {
    this.stopped = false;
    for (const d of this.devices.values()) this.rt.set(d.id, this.newRt());
    this.applySockets();
    this.tick = setInterval(() => this.checkTimeouts(), 1000); this.tick.unref?.();
    this.schedule();
  }
  async stop() {
    this.stopped = true; clearInterval(this.tick); clearTimeout(this.timer);
    for (const r of this.rt.values()) { clearTimeout(r.retry); clearInterval(r.refresh); clearTimeout(r.pumpT); r.tcp?.destroy(); }
    for (const l of this.listeners.values()) await this.closeListener(l);
    for (const m of this.monitors.values()) await this.closeListener(m); this.monitors.clear();
    this.listeners.clear(); this.udpOut?.close(); this.udpOut = undefined;
  }

  // ---------- config ----------
  private newRt(): DevRt { return { rx: new Map(), rxPackets: 0, lastRx: null, rxOnline: false, rxError: null, tcpUp: false, txPackets: 0, lastTx: null, txError: null, sent: new Map(), backoff: 1000, q: new Map(), pumping: false, bytesTx: 0, reconnects: 0, errors: 0, lastErrorAt: null, connectedAt: null, names: new Map() }; }
  normalise(b: any, cur?: TslDevice): TslDevice {
    const pick = <T,>(k: string, def: T): T => (b[k] === undefined ? (cur as any)?.[k] ?? def : b[k]);
    const protocol: Protocol = pick<string>("protocol", "5.0") === "3.1" ? "3.1" : "5.0";
    const transport: Transport = pick<string>("transport", "udp") === "tcp" ? "tcp" : "udp";
    const dir = pick<string>("direction", "in"); const direction: Direction = dir === "out" || dir === "both" ? dir : "in";
    const int = (k: string, def: number, lo: number, hi: number, what: string) => { const v = ms(pick(k, def)); if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${what} must be ${lo}–${hi}`); return v; };
    const name = String(pick("name", "")).trim(); if (!name) throw new Error("name required");
    const host = String(pick("host", "")).trim();
    if (host && !/^[A-Za-z0-9.\-:\[\]]+$/.test(host)) throw new Error("IP must be an IP address or hostname");
    const outs = direction !== "in";
    if (outs && !host) throw new Error("IP of the display is required to send tally/UMD out");
    const maxAddr = protocol === "3.1" ? 126 : 65534;
    const mapOf = (k: string): MapEntry[] => {
      const raw = pick<any[]>(k, []); if (!Array.isArray(raw)) throw new Error(`${k} must be a list`);
      const seen = new Set<number>();
      return raw.filter((m) => m && m.addr !== "" && m.addr !== undefined).map((m) => {
        const addr = Number(m.addr), vdest = Number(m.vdest), router = m.router === undefined || m.router === "" ? 1 : Number(m.router);
        if (!Number.isInteger(addr) || addr < 0 || addr > maxAddr) throw new Error(`TSL ${protocol} address must be 0–${maxAddr} (got ${m.addr})`);
        if (seen.has(addr)) throw new Error(`address ${addr} mapped twice`); seen.add(addr);
        const eng = this.sys.engineOf(router); if (!eng) throw new Error(`address ${addr}: unknown router`);
        if (!eng.vdests.has(vdest)) throw new Error(`address ${addr}: unknown destination`);
        const me = m.me === undefined || m.me === null || m.me === "" ? null : Number(m.me);
        if (me !== null && (!Number.isInteger(me) || me < 0 || me > 15)) throw new Error(`address ${addr}: M/E must be 1–16 or all`);
        return { addr, vdest, router, me };
      }).sort((a, z) => a.addr - z.addr);
    };
    const defPort = ULTRIX_PORTS[protocol][transport];
    return {
      id: cur?.id ?? b.id ?? 0, name, host, enabled: !!pick("enabled", true), protocol, transport, direction,
      port: int("port", defPort, 1, 65535, "port"), listenPort: int("listenPort", defPort, 0, 65535, "listen port"),
      screen: int("screen", 0, 0, 65534, "screen"), brightness: int("brightness", 3, 0, 3, "brightness"),
      pgmBit: int("pgmBit", 1, 1, 4, "program bit"), pvwBit: int("pvwBit", 2, 1, 4, "preview bit"),
      timeoutS: int("timeoutS", 0, 0, 3600, "offline timeout"), refreshS: int("refreshS", 3, 1, 3600, "refresh"), txGapMs: int("txGapMs", 5, 0, 500, "inter-packet delay"),
      inMap: mapOf("inMap"), outMap: mapOf("outMap"),
      outTransport: pick<string>("outTransport", transport) === "tcp" ? "tcp" : "udp",
      sendTally: !!pick("sendTally", direction !== "both"),
      outUsesInMap: direction === "both" && !!pick("outUsesInMap", true),
      inFrom: String(pick<string>("inFrom", direction === "in" ? host : "") ?? "").trim(),
    };
  }
  private save() { this.store.run("INSERT OR REPLACE INTO setting VALUES ('tsl_devices', ?)", [JSON.stringify([...this.devices.values()])]); }
  create(b: any, actor: string) {
    const d = this.normalise(b); d.id = this.nextId++;
    if ([...this.devices.values()].some((x) => x.name.toLowerCase() === d.name.toLowerCase())) throw new Error(`name "${d.name}" exists`);
    this.devices.set(d.id, d); this.rt.set(d.id, this.newRt()); this.save();
    this.engine.log(actor, "tsl.create", { id: d.id, name: d.name }); this.reapply(); return d;
  }
  update(id: number, b: any, actor: string) {
    const cur = this.devices.get(id); if (!cur) throw new Error("unknown TSL device");
    const d = this.normalise(b, cur);
    if ([...this.devices.values()].some((x) => x.id !== id && x.name.toLowerCase() === d.name.toLowerCase())) throw new Error(`name "${d.name}" exists`);
    const rt = this.rt.get(id);
    const netChanged = ["host", "port", "listenPort", "protocol", "transport", "outTransport", "direction", "enabled"].some((k) => (cur as any)[k] !== (d as any)[k]);
    this.devices.set(id, d); this.save();
    if (netChanged && rt) { clearTimeout(rt.retry); clearInterval(rt.refresh); clearTimeout(rt.pumpT); rt.tcp?.destroy(); this.rt.set(id, this.newRt()); }
    else if (rt) { rt.sent.clear(); if (cur.refreshS !== d.refreshS) { clearInterval(rt.refresh); rt.refresh = undefined; } }
    this.engine.log(actor, "tsl.update", { id, name: d.name }); this.reapply(); return d;
  }
  remove(id: number, actor: string) {
    if (!this.devices.delete(id)) throw new Error("unknown TSL device");
    const rt = this.rt.get(id); if (rt) { clearTimeout(rt.retry); clearInterval(rt.refresh); clearTimeout(rt.pumpT); rt.tcp?.destroy(); } this.rt.delete(id);
    this.save(); this.engine.log(actor, "tsl.delete", { id }); this.reapply();
  }
  /** a destination was deleted: drop it from the maps */
  private prune() {
    let changed = false;
    for (const d of this.devices.values()) for (const k of ["inMap", "outMap"] as const) { const n = d[k].filter((m) => this.sys.engineOf(m.router)?.vdests.has(m.vdest)); if (n.length !== d[k].length) { d[k] = n; changed = true; } }
    if (changed) this.save();
  }
  private reapply() { if (this.stopped) return; this.applySockets(); this.schedule(); this.engine.emit("change", { type: "tsl" }); }

  setOverride(vs: number, o: Override | null, actor: string, router = 1) {
    if (!this.sys.engineOf(router)?.vsources.has(vs)) throw new Error("unknown source");
    if (o === null) this.ov.delete(`${router}:${vs}`); else this.ov.set(`${router}:${vs}`, o);
    this.engine.log(actor, "tally.override", { router, vsource: vs, state: o }); this.schedule(0);
  }
  clearOverrides(actor: string) { this.ov.clear(); this.engine.log(actor, "tally.override.clear", {}); this.schedule(0); }

  // ---------- sockets ----------
  private wantsIn = (d: TslDevice) => d.enabled && d.direction !== "out";
  private wantsOut = (d: TslDevice) => d.enabled && d.direction !== "in";
  private applySockets() {
    const want = new Map<string, { kind: Transport; port: number }>();
    for (const d of this.devices.values()) if (this.wantsIn(d)) want.set(`${d.transport}:${d.listenPort}:${d.listenPort === 0 ? d.id : ""}`, { kind: d.transport, port: d.listenPort });
    for (const [k, l] of this.listeners) if (!want.has(k)) { this.closeListener(l); this.listeners.delete(k); }
    for (const w of want.values()) { const mk = `${w.kind}:${w.port}`; const m = this.monitors.get(mk); if (m) { this.monitors.delete(mk); void this.closeListener(m); } }
    for (const [k, w] of want) if (!this.listeners.has(k)) this.listeners.set(k, this.openListener(k, w.kind, w.port));
    for (const d of this.devices.values()) {
      const rt = this.rt.get(d.id) ?? this.newRt(); this.rt.set(d.id, rt);
      if (!this.wantsOut(d)) { clearInterval(rt.refresh); rt.refresh = undefined; rt.tcp?.destroy(); rt.tcp = undefined; continue; }
      if (d.outTransport === "tcp" && !rt.tcp && !rt.retry) this.connect(d);
      if (!rt.refresh) { const id = d.id; rt.refresh = setInterval(() => this.sendDevice(id, true), d.refreshS * 1000); rt.refresh.unref?.(); }
    }
  }
  private closeListener(l: { udp?: dgram.Socket; tcp?: net.Server; conns: Set<net.Socket> }) {
    return new Promise<void>((res) => { for (const c of l.conns) c.destroy(); if (l.udp) { try { l.udp.close(() => res()); } catch { res(); } } else if (l.tcp) l.tcp.close(() => res()); else res(); });
  }
  private devicesOn(key: string, remote: string) {
    const ip = remote.replace(/^::ffff:/, "");
    return [...this.devices.values()].filter((d) => { const f = d.inFrom ?? ""; return this.wantsIn(d) && `${d.transport}:${d.listenPort}:${d.listenPort === 0 ? d.id : ""}` === key && (!f || f === ip || f === "0.0.0.0" || (f === "localhost" && (ip === "127.0.0.1" || ip === "::1"))); });
  }
  private rxLog: RxLogEntry[] = [];
  /** every TSL packet/chunk received on any listener (incl. monitor ports), matched or not */
  private logRx(listener: string, remote: string, rport: number, buf: Buffer, matched: TslDevice[]) {
    const from = `${remote.replace(/^::ffff:/, "")}:${rport}`;
    let proto = "?", addrs: number[] = [];
    try {
      const b = buf[0] === DLE ? (new Unwrap5().push(buf)[0] ?? buf) : buf;
      const m5 = buf[0] !== undefined && buf[0] < 0x80 ? decode5(b) : null;
      if (m5 && m5.msgs.length) { proto = buf[0] === DLE ? "5.0 (wrapped)" : "5.0"; addrs = m5.msgs.map((x) => x.index); }
      else { const r = decode31All(buf); if (r.msgs.length) { proto = "3.1"; addrs = r.msgs.map((x) => x.address); } }
    } catch { /* unknown */ }
    this.rxLog.push({ ts: Date.now(), listener, from, bytes: buf.length, proto, addrs: addrs.slice(0, 32), matched: matched.map((d) => d.name) });
    if (this.rxLog.length > 300) this.rxLog.splice(0, this.rxLog.length - 300);
  }
  log() { return { entries: [...this.rxLog].reverse(), monitors: this.monitorList(), listening: [...this.listeners.values()].map((l) => ({ transport: l.kind, port: l.port, error: l.error ?? null })) }; }
  clearLog() { this.rxLog = []; }
  private monitors = new Map<string, any>();
  monitorList() { return [...this.monitors.values()].map((m) => ({ transport: m.kind as Transport, port: m.port as number, error: (m.error ?? null) as string | null })); }
  /** open a listen-only port just to see what arrives (nothing is ingested) */
  addMonitor(transport: Transport, port: number) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be 1–65535");
    const k = `${transport}:${port}`; if (this.monitors.has(k)) return this.monitorList();
    if ([...this.listeners.values()].some((l) => l.kind === transport && l.port === port)) throw new Error(`${transport.toUpperCase()} ${port} is already a device listen port — its packets are already logged`);
    const l: any = this.openListener(`monitor:${k}`, transport, port); l.monitor = true; this.monitors.set(k, l); return this.monitorList();
  }
  async removeMonitor(transport: Transport, port: number) { const k = `${transport}:${port}`; const l = this.monitors.get(k); if (l) { this.monitors.delete(k); await this.closeListener(l); } return this.monitorList(); }
  private openListener(key: string, kind: Transport, port: number) {
    const l: any = { kind, port, conns: new Set<net.Socket>() };
    const fail = (e: Error) => { l.error = e.message; for (const d of this.devices.values()) if (this.wantsIn(d) && `${d.transport}:${d.listenPort}:${d.listenPort === 0 ? d.id : ""}` === key) this.rxError(d, `cannot listen on ${kind.toUpperCase()} ${port}: ${e.message}`); };
    if (kind === "udp") {
      const s = dgram.createSocket({ type: "udp4", reuseAddr: true }); l.udp = s;
      s.on("error", fail);
      s.on("listening", () => { l.port = s.address().port; l.error = undefined; });
      s.on("message", (msg, r) => { const ds = this.devicesOn(key, r.address); this.logRx(`UDP ${l.port}`, r.address, r.port, msg, ds); for (const d of ds) this.ingest(d, msg, null, `${r.address.replace(/^::ffff:/, "")}:${r.port}`); });
      s.bind(port);
    } else {
      const srv = net.createServer((c) => {
        l.conns.add(c); const streams = new Map<number, { u: Unwrap5; raw: Buffer; wrapped: boolean | null }>();
        c.on("data", (chunk: Buffer) => { const ds = this.devicesOn(key, c.remoteAddress ?? ""); this.logRx(`TCP ${l.port}`, c.remoteAddress ?? "", c.remotePort ?? 0, chunk, ds); for (const d of ds) { let st = streams.get(d.id); if (!st) streams.set(d.id, (st = { u: new Unwrap5(), raw: Buffer.alloc(0), wrapped: null })); this.ingest(d, chunk, st, `${(c.remoteAddress ?? "").replace(/^::ffff:/, "")}:${c.remotePort}`); } });
        c.on("error", () => {}); c.on("close", () => l.conns.delete(c));
      });
      l.tcp = srv; srv.on("error", fail);
      srv.listen(port, () => { l.port = (srv.address() as net.AddressInfo).port; l.error = undefined; });
    }
    return l;
  }
  /** port actually listened on (useful when listenPort is 0) */
  boundPort(id: number): number | undefined {
    const d = this.devices.get(id); if (!d) return undefined;
    return this.listeners.get(`${d.transport}:${d.listenPort}:${d.listenPort === 0 ? d.id : ""}`)?.port;
  }

  private ingest(d: TslDevice, chunk: Buffer, st: { u: Unwrap5; raw: Buffer; wrapped: boolean | null } | null, from = "") {
    const rt = this.rt.get(d.id); if (!rt) return;
    const upd: { addr: number; pgm: boolean; pvw: boolean; text: string }[] = [];
    if (d.protocol === "3.1") {
      const buf = st ? Buffer.concat([st.raw, chunk]) : chunk;
      const r = decode31All(buf); if (st) st.raw = Buffer.from(r.rest);
      for (const m of r.msgs) upd.push({ addr: m.address, pgm: m.tally[d.pgmBit - 1], pvw: m.tally[d.pvwBit - 1], text: m.text });
    } else {
      let pkts: Buffer[];
      if (!st) pkts = [chunk];
      else {
        if (st.wrapped === null) st.wrapped = chunk[0] === DLE;
        if (st.wrapped) pkts = st.u.push(chunk);
        else { const r = splitRaw5(Buffer.concat([st.raw, chunk])); st.raw = Buffer.from(r.rest); pkts = r.pkts; }
      }
      for (const p of pkts) {
        const m = decode5(p); if (!m) continue;
        const red = (c: Colour) => c === 1 || c === 3, green = (c: Colour) => c === 2 || c === 3;
        for (const x of m.msgs) upd.push({ addr: x.index, pgm: red(x.tally.rh) || red(x.tally.lh) || red(x.tally.text), pvw: green(x.tally.rh) || green(x.tally.lh) || green(x.tally.text), text: x.text });
      }
    }
    if (!upd.length) return;
    const now = Date.now(); rt.rxPackets += upd.length; rt.lastRx = now;
    if (!rt.rxOnline) { rt.rxOnline = true; rt.rxError = null; this.engine.emit("change", { type: "tsl" }); }
    let changed = false;
    for (const u of upd) {
      const p = rt.rx.get(u.addr); if (!p || p.pgm !== u.pgm || p.pvw !== u.pvw) changed = true;
      rt.rx.set(u.addr, { pgm: u.pgm, pvw: u.pvw, text: u.text, ts: now, from });
    }
    if (rt.rx.size > 2048) for (const k of [...rt.rx.keys()].slice(0, rt.rx.size - 2048)) rt.rx.delete(k);
    if (changed) this.schedule(0);
  }
  private checkTimeouts() {
    const now = Date.now();
    for (const d of this.devices.values()) {
      const rt = this.rt.get(d.id); if (!rt || !this.wantsIn(d) || !d.timeoutS || !rt.rxOnline) continue;
      if (rt.lastRx !== null && now - rt.lastRx > d.timeoutS * 1000) {
        rt.rxOnline = false; rt.rx.clear(); this.schedule(0);
        this.alert(d, "warn", `TSL ${d.name}: no tally received for ${d.timeoutS} s — offline, its tally cleared`);
        this.engine.emit("change", { type: "tsl" });
      }
    }
  }
  private rxError(d: TslDevice, msg: string) { const rt = this.rt.get(d.id); if (rt && rt.rxError !== msg) { rt.rxError = msg; this.alert(d, "error", `TSL ${d.name}: ${msg}`); this.engine.emit("change", { type: "tsl" }); } }
  private txError(d: TslDevice, msg: string) { const rt = this.rt.get(d.id); if (rt) { rt.errors++; rt.lastErrorAt = Date.now(); } if (rt && rt.txError !== msg) { rt.txError = msg; this.alert(d, "error", `TSL ${d.name}: ${msg}`); this.engine.emit("change", { type: "tsl" }); } }
  /** one alert per device and message; the UI merges repeats into a ×n badge */
  private alert(d: TslDevice, severity: "warn" | "error", message: string) {
    this.engine.emit("change", { type: "alert", key: `tsl|${d.id}`, kind: "tsl", severity, dest: d.name, levels: [], levelNames: [], message });
    this.engine.log("tsl", "tsl.alert", { device: d.name, message });
  }

  /** TCP out. Everything is looked up by id at event time, so editing the device (which replaces its object) never orphans the socket or stops reconnects. */
  private connect(dv: TslDevice) {
    const id = dv.id, rt = this.rt.get(id); if (!rt) return; rt.retry = undefined;
    const cur = () => this.devices.get(id), live = () => !this.stopped && this.rt.get(id) === rt;
    const d0 = cur(); if (!live() || !d0 || !this.wantsOut(d0) || d0.outTransport !== "tcp") return;
    const where = `TCP ${d0.host}:${d0.port}`;
    const s = net.connect({ host: d0.host, port: d0.port }); rt.tcp = s; s.setNoDelay(true);
    s.setTimeout(5000, () => { if (rt.tcp === s && !rt.tcpUp) s.destroy(new Error("connect timeout")); });
    s.on("connect", () => {
      if (rt.tcp !== s || !live()) { s.destroy(); return; }
      s.setTimeout(0); s.setKeepAlive(true, 3000); // detects a half-open link (display rebooted / cable pulled)
      if (rt.connectedAt !== null) rt.reconnects++;
      rt.tcpUp = true; rt.connectedAt = Date.now(); rt.backoff = 1000; rt.txError = null; rt.sent.clear(); rt.q.clear();
      this.engine.emit("change", { type: "tsl" }); this.sendDevice(id, true);
    });
    s.on("data", () => {});
    s.on("error", (e) => { const d = cur(); if (rt.tcp === s && live() && d) this.txError(d, `${where} — ${e.message}`); });
    s.on("close", () => {
      if (rt.tcp !== s) return; // an older socket
      const was = rt.tcpUp; rt.tcpUp = false; rt.tcp = undefined; rt.q.clear(); rt.sent.clear();
      const d = cur(); if (!live() || !d) return;
      if (was) this.txError(d, `${where} — connection closed`);
      if (this.wantsOut(d) && d.outTransport === "tcp") { rt.retry = setTimeout(() => { const n = cur(); if (n) this.connect(n); }, rt.backoff); rt.retry.unref?.(); rt.backoff = Math.min(rt.backoff * 2, 5000); }
      this.engine.emit("change", { type: "tsl" });
    });
  }

  // ---------- tally resolution ----------
  private schedule(ms = 30) { if (this.stopped) return; clearTimeout(this.timer); this.timer = setTimeout(() => this.recompute(), ms); this.timer.unref?.(); }
  private ctx() { if (!this.ctxV || Date.now() - this.ctxAt > 20) { this.ctxV = this.sys.begin(); this.ctxAt = Date.now(); } return this.ctxV; }
  /** sources (router:id) on a destination right now: per level (follows count), everything they are built from, and what feeds them through tie lines */
  sourcesOn(vd: number, router = 1): Set<string> { return this.ctx().sourcesOn(router, vd); }
  private tallySettings(): TallySettings { return this.sys.settings?.() ?? { tallySplit: "combined", tallyMes: [] }; }
  recompute() {
    this.prune(); this.ctxV = this.sys.begin(); this.ctxAt = Date.now(); const ctx = this.ctxV;
    const set = this.tallySettings(), split = set.tallySplit === "perMe";
    const pgm = new Set<string>(), pvw = new Set<string>(); const dpgm = new Set<string>(), dpvw = new Set<string>();
    for (const d of this.devices.values()) {
      const rt = this.rt.get(d.id); if (!rt || !this.wantsIn(d)) continue;
      for (const m of d.inMap) {
        const st = rt.rx.get(m.addr); if (!st || (!st.pgm && !st.pvw)) continue;
        const dk = `${m.router}:${m.vdest}`;
        if (st.pgm) dpgm.add(dk); if (st.pvw) dpvw.add(dk);
        for (const vs of ctx.sourcesOn(m.router, m.vdest)) { if (st.pgm) pgm.add(vs); if (st.pvw) pvw.add(vs); }
      }
    }
    const dt = new Map<string, TallyState>(); for (const k of new Set([...dpgm, ...dpvw])) dt.set(k, both(dpgm.has(k), dpvw.has(k))!);
    // ATEM program / preview buses, per M/E; a view picks the M/Es it counts (all when combined)
    const atem = ctx.atem?.() ?? [];
    const view = (mes: number[] | null) => {
      const p = new Set(pgm), v = new Set(pvw);
      for (const a of atem) if (!mes || mes.includes(a.me)) { for (const k of a.pgm) p.add(k); for (const k of a.pvw) v.add(k); }
      const st = new Map<string, TallyState>(); for (const k of new Set([...p, ...v])) st.set(k, both(p.has(k), v.has(k))!);
      for (const [k, o] of this.ov) {
        if (o === "off") { st.delete(k); continue; }
        const cur = st.get(k); st.set(k, both(o !== "pvw" || cur === "pgm" || cur === "both", o !== "pgm" || cur === "pvw" || cur === "both")!);
      }
      return st;
    };
    const st = view(split && set.tallyMes.length ? set.tallyMes : null);
    const meMap = new Map<number, Map<string, TallyState>>();
    if (split) {
      let top = Math.max(this.sys.meCount?.() ?? 0, ...atem.map((a) => a.me + 1));
      for (const d of this.devices.values()) for (const m of this.outMapOf(d)) if (m.me !== null && m.me !== undefined) top = Math.max(top, m.me + 1);
      for (let me = 0; me < top; me++) meMap.set(me, view([me]));
    }
    const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
    const changed = !same(st, this.srcFlat) || !same(dt, this.destFlat) || meMap.size !== this.meFlat.size || [...meMap].some(([me, m]) => !this.meFlat.get(me) || !same(m, this.meFlat.get(me)!));
    this.srcFlat = st; this.destFlat = dt; this.meFlat = meMap;
    const by = new Map<number, { src: Map<number, TallyState>; dest: Map<number, TallyState> }>();
    const slot = (r: number) => { let x = by.get(r); if (!x) by.set(r, x = { src: new Map(), dest: new Map() }); return x; };
    for (const [k, v] of st) { const [r, id] = k.split(":").map(Number); slot(r).src.set(id, v); }
    for (const [k, v] of dt) { const [r, id] = k.split(":").map(Number); slot(r).dest.set(id, v); }
    this.tallyBy = by;
    if (changed) this.engine.emit("change", { type: "srctally", ...this.tallyView() });
    for (const d of this.devices.values()) if (this.wantsOut(d)) this.sendDevice(d.id, false);
  }
  /** per M/E source tally of one router: { me: { sourceId: state } } (only while split per M/E) */
  private meOf(router: number) {
    const out: Record<number, Record<number, TallyState>> = {};
    for (const [me, m] of this.meFlat) { const o: Record<number, TallyState> = {}; for (const [k, v] of m) { const [r, id] = k.split(":").map(Number); if (r === router) o[id] = v; } out[me] = o; }
    return out;
  }
  /** one router's tally + overrides, merged into that router's state */
  tallyOf(router: number) {
    const x = this.tallyBy.get(router);
    return { srcTally: Object.fromEntries(x?.src ?? []), destTally: Object.fromEntries(x?.dest ?? []), srcTallyMe: this.meOf(router), overrides: Object.fromEntries([...this.ov].filter(([k]) => k.startsWith(`${router}:`)).map(([k, v]) => [+k.split(":")[1], v])) };
  }
  /** router 1's tally at the top level (unchanged shape) plus every router's under `tallyBy` */
  tallyView() {
    return { srcTally: Object.fromEntries(this.srcTally), destTally: Object.fromEntries(this.destTally),
      srcTallyMe: this.meOf(1),
      tallyBy: Object.fromEntries([...this.tallyBy].map(([r, x]) => [r, { srcTally: Object.fromEntries(x.src), destTally: Object.fromEntries(x.dest), srcTallyMe: this.meOf(r) }])) };
  }
  /** address → destination map used for UMD/tally out */
  outMapOf(d: TslDevice) { return d.outUsesInMap ? d.inMap : d.outMap; }
  /** what an OUT address shows: UMD text of the source on its destination (the origin's name if it came through a tie line) + that source's tally */
  outFor(vd: number, withTally = true, router = 1, me: number | null = null): { text: string; vs: number | null; tally: TallyState | null } {
    const sh = this.ctx().shown(router, vd);
    return { text: sh ? this.sys.engineOf(sh.router)?.umdName(sh.vs) ?? "" : "", vs: sh?.vs ?? null, tally: !sh || !withTally ? null : (me !== null && this.meFlat.get(me) ? this.meFlat.get(me)! : this.srcFlat).get(`${sh.router}:${sh.vs}`) ?? null };
  }
  private sendDevice(id: number, all: boolean) {
    const d = this.devices.get(id), rt = this.rt.get(id); if (!d || !rt || !this.wantsOut(d) || this.stopped) return;
    if (d.outTransport === "tcp" && !rt.tcpUp) return;
    const items = this.outMapOf(d).map((m) => ({ m, o: this.outFor(m.vdest, d.sendTally, m.router, m.me) })).filter(({ m, o }) => all || rt.sent.get(m.addr) !== `${o.text}|${o.tally}`);
    if (!items.length) return;
    const col = (t: TallyState | null): Colour => (t === "pgm" ? 1 : t === "pvw" ? 2 : t === "both" ? 3 : 0);
    for (const { m, o } of items) {
      let pkt: Buffer;
      if (d.protocol === "3.1") {
        const t: [boolean, boolean, boolean, boolean] = [false, false, false, false];
        if (o.tally === "pgm" || o.tally === "both") t[d.pgmBit - 1] = true; if (o.tally === "pvw" || o.tally === "both") t[d.pvwBit - 1] = true;
        pkt = encode31({ address: m.addr, tally: t, brightness: d.brightness, text: o.text });
      } else {
        pkt = encode5(d.screen, [{ index: m.addr, text: o.text, brightness: d.brightness, tally: { rh: col(o.tally), text: col(o.tally), lh: col(o.tally) } }])[0];
        if (d.outTransport === "tcp") pkt = wrap5(pkt);
      }
      rt.sent.set(m.addr, `${o.text}|${o.tally}`);
      rt.q.delete(m.addr); rt.q.set(m.addr, { pkt, text: o.text, tally: o.tally }); // latest wins, no duplicates queued
    }
    this.pump(d.id);
  }
  /** one packet per write/datagram, paced by txGapMs */
  private pump(id: number) {
    const rt = this.rt.get(id); if (!rt || rt.pumping) return;
    const next = () => {
      rt.pumping = false; rt.pumpT = undefined;
      const d = this.devices.get(id);
      if (this.stopped || !d || this.rt.get(id) !== rt || !rt.q.size) return;
      if (d.outTransport === "tcp" && (!rt.tcpUp || !rt.tcp)) { rt.q.clear(); return; }
      const [addr, e] = rt.q.entries().next().value!; rt.q.delete(addr);
      const ok = () => { rt.txPackets++; rt.bytesTx += e.pkt.length; rt.lastTx = Date.now(); rt.names.set(addr, { addr, text: e.text, tally: e.tally, ts: rt.lastTx }); };
      if (d.outTransport === "tcp") {
        const s = rt.tcp!;
        if (s.writableLength > 65536) { s.destroy(new Error("display not reading (send buffer full)")); return; }
        s.write(e.pkt, (err) => { if (err) { rt.sent.clear(); this.txError(d, `TCP ${d.host}:${d.port} — write failed: ${err.message}`); s.destroy(); } });
        ok();
      } else {
        this.udpOut ??= (() => { const u = dgram.createSocket("udp4"); u.on("error", () => {}); u.unref(); return u; })();
        this.udpOut.send(e.pkt, d.port, d.host, (err) => { if (err) { rt.sent.clear(); this.txError(d, `UDP ${d.host}:${d.port} — ${err.message}`); } else if (rt.txError) { rt.txError = null; this.engine.emit("change", { type: "tsl" }); } });
        ok();
      }
      if (rt.q.size) { rt.pumping = true; rt.pumpT = setTimeout(next, Number.isFinite(d.txGapMs) ? d.txGapMs : 5); rt.pumpT.unref?.(); }
    };
    next();
  }
  /** forget what was sent and send every name again now */
  resend(id: number) { const rt = this.rt.get(id); if (!rt || !this.devices.has(id)) throw new Error("unknown TSL device"); rt.sent.clear(); this.sendDevice(id, true); return this.outStatus(id); }
  outStatus(id: number) {
    const d = this.devices.get(id), rt = this.rt.get(id); if (!d || !rt) throw new Error("unknown TSL device");
    return { transport: d.outTransport, protocol: d.protocol, target: `${d.host}:${d.port}`,
      state: !this.wantsOut(d) ? "off" : d.outTransport === "udp" ? "udp" : rt.tcpUp ? "connected" : rt.retry ? "reconnecting" : "connecting",
      connectedAt: rt.connectedAt, reconnects: rt.reconnects, packets: rt.txPackets, bytes: rt.bytesTx, queued: rt.q.size,
      errors: rt.errors, lastError: rt.txError, lastErrorAt: rt.lastErrorAt, refreshS: d.refreshS, txGapMs: d.txGapMs,
      names: [...rt.names.values()].sort((a, z) => a.addr - z.addr), ...this.outReason(d, rt) };
  }
  /** one plain sentence saying why names are / are not going out */
  private outReason(d: TslDevice, rt: DevRt): { ok: boolean; reason: string } {
    if (!d.enabled) return { ok: false, reason: "Device is disabled — enable it to send names." };
    if (d.direction === "in") return { ok: false, reason: "Direction is In only — set Out or Both to send names." };
    const map = this.outMapOf(d);
    if (!map.length) return { ok: false, reason: d.outUsesInMap ? "No mapped addresses — the In map is empty (Out uses the In map)." : "No mapped addresses — add Out map rows (address → destination)." };
    if (d.outTransport === "tcp" && !rt.tcpUp) {
      const err = rt.txError ? ` Last error: ${rt.txError}.` : "";
      return { ok: false, reason: rt.retry ? `Not connected to ${d.host}:${d.port} — retrying.${err}` : `Connecting to ${d.host}:${d.port}…${err}` };
    }
    if (map.every((m) => !this.outFor(m.vdest, d.sendTally, m.router, m.me).text)) return { ok: false, reason: "Mapped destinations have no source routed, so names are blank." };
    if (rt.q.size) return { ok: true, reason: `Sending (${rt.q.size} queued).` };
    const last = Math.max(0, ...[...rt.names.values()].map((n) => n.ts));
    return { ok: true, reason: last ? `OK — ${map.length} addresses, queue idle, last packet ${Math.round((Date.now() - last) / 1000)} s ago, refresh every ${d.refreshS} s.` : "Connected, nothing sent yet." };
  }

  // ---------- views ----------
  status() {
    return [...this.devices.values()].map((d) => {
      const rt = this.rt.get(d.id);
      return { id: d.id, name: d.name, enabled: d.enabled, direction: d.direction,
        in: this.wantsIn(d) ? { port: this.boundPort(d.id) ?? null, online: !!rt?.rxOnline, lastRx: rt?.lastRx ?? null, packets: rt?.rxPackets ?? 0, error: rt?.rxError ?? null } : null,
        out: this.wantsOut(d) ? { connected: d.outTransport === "udp" ? true : !!rt?.tcpUp, lastTx: rt?.lastTx ?? null, packets: rt?.txPackets ?? 0, error: rt?.txError ?? null } : null };
    });
  }
  seen(id: number) {
    const rt = this.rt.get(id); const d = this.devices.get(id); if (!rt || !d) return [];
    const map = new Map(d.inMap.map((m) => [m.addr, m]));
    return [...rt.rx].sort((a, b) => a[0] - b[0]).map(([addr, r]) => ({ addr, ...r, vdest: map.get(addr)?.vdest ?? null, router: map.get(addr)?.router ?? null }));
  }
  snapshot() {
    return { ...this.tallyView(), overrides: Object.fromEntries(this.overrides), overridesBy: Object.fromEntries([...this.ov].map(([k, v]) => [k, v])), tsl: this.status() };
  }
}
