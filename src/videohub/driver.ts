// Videohub TCP client: connect / reconnect with backoff, cache of labels + routing + locks built only from what the
// Videohub sends (the protocol says never assume a request took effect), ACK/NAK tracking and PING keep-alive.
import net from "node:net";
import { EventEmitter } from "node:events";
import { BlockParser, block, cleanLabel, field, indexed, type Block, type LockState } from "./protocol.js";

export const VIDEOHUB_PORT = 9990;
export interface VideohubOptions { host: string; port?: number; reconnectMinMs?: number; reconnectMaxMs?: number; pingMs?: number; ackTimeoutMs?: number; connectTimeoutMs?: number }
export interface VideohubState {
  protocolVersion: string | null; present: "true" | "false" | "needs_update" | null;
  model: string; friendlyName: string; uniqueId: string;
  inputs: number; outputs: number; monitorOutputs: number;
  inputLabels: string[]; outputLabels: string[]; monitorLabels: string[];
  routing: number[]; monitorRouting: number[];
  locks: LockState[]; monitorLocks: LockState[];
  /** true once labels and routing have arrived */
  synced: boolean;
}
export interface VideohubStatus { connected: boolean; synced: boolean; error: string | null; connectedAt: number | null; reconnects: number; acks: number; naks: number; timeouts: number; lastRx: number | null }

const emptyState = (): VideohubState => ({ protocolVersion: null, present: null, model: "", friendlyName: "", uniqueId: "", inputs: 0, outputs: 0, monitorOutputs: 0, inputLabels: [], outputLabels: [], monitorLabels: [], routing: [], monitorRouting: [], locks: [], monitorLocks: [], synced: false });

export class VideohubDriver extends EventEmitter {
  state: VideohubState = emptyState();
  status: VideohubStatus = { connected: false, synced: false, error: null, connectedAt: null, reconnects: 0, acks: 0, naks: 0, timeouts: 0, lastRx: null };
  private sock?: net.Socket;
  private parser = new BlockParser();
  private pending: { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout; what: string }[] = [];
  private retry?: NodeJS.Timeout; private pinger?: NodeJS.Timeout;
  private backoff: number; private stopped = true; private missedPings = 0;
  private o: Required<VideohubOptions>;

  constructor(opts: VideohubOptions) {
    super();
    this.o = { port: VIDEOHUB_PORT, reconnectMinMs: 1000, reconnectMaxMs: 10000, pingMs: 10000, ackTimeoutMs: 3000, connectTimeoutMs: 5000, ...opts };
    this.backoff = this.o.reconnectMinMs;
  }
  get target() { return { host: this.o.host, port: this.o.port }; }

  start() { if (!this.stopped) return; this.stopped = false; this.connect(); }
  stop() {
    this.stopped = true; clearTimeout(this.retry); clearInterval(this.pinger);
    this.sock?.destroy(); this.sock = undefined; this.failPending("stopped");
    if (this.status.connected) { this.status.connected = false; this.status.synced = false; this.emit("status"); }
  }

  private connect() {
    if (this.stopped) return;
    this.parser.reset();
    const s = net.createConnection({ host: this.o.host, port: this.o.port });
    this.sock = s; s.setNoDelay(true); s.setKeepAlive(true, 5000); s.setEncoding("utf8");
    const ct = setTimeout(() => { this.status.error = `no answer from ${this.o.host}:${this.o.port} within ${this.o.connectTimeoutMs / 1000} s`; s.destroy(); }, this.o.connectTimeoutMs);
    s.on("connect", () => {
      clearTimeout(ct); this.backoff = this.o.reconnectMinMs; this.missedPings = 0;
      this.state = emptyState();
      this.status = { ...this.status, connected: true, synced: false, error: null, connectedAt: Date.now() };
      this.emit("status"); this.emit("change");
      clearInterval(this.pinger);
      this.pinger = setInterval(() => this.ping(), this.o.pingMs); this.pinger.unref?.();
    });
    s.on("data", (d: string) => { this.status.lastRx = Date.now(); for (const b of this.parser.feed(d)) this.onBlock(b); });
    s.on("error", (e: any) => { this.status.error = e.code === "ECONNREFUSED" ? `connection refused by ${this.o.host}:${this.o.port}` : e.code === "EHOSTUNREACH" || e.code === "ENETUNREACH" ? `${this.o.host} unreachable` : e.message; });
    s.on("close", () => {
      clearTimeout(ct); clearInterval(this.pinger);
      if (this.sock !== s) return;
      const was = this.status.connected;
      this.status.connected = false; this.status.synced = false; this.failPending("connection closed");
      if (was) { this.status.reconnects++; this.status.error ??= "connection closed"; }
      this.emit("status"); this.emit("change");
      if (!this.stopped) { this.retry = setTimeout(() => this.connect(), this.backoff); this.backoff = Math.min(this.backoff * 2, this.o.reconnectMaxMs); }
    });
  }

  private failPending(why: string) { for (const p of this.pending.splice(0)) { clearTimeout(p.timer); p.reject(new Error(`${p.what}: ${why}`)); } }

  private ping() {
    if (!this.status.connected) return;
    this.send("PING", [], "ping").then(() => { this.missedPings = 0; }).catch(() => {
      if (++this.missedPings >= 2) { this.status.error = "Videohub stopped answering PING"; this.sock?.destroy(); }
    });
  }

  /** Send one block; resolves on ACK, rejects on NAK / timeout / disconnect. */
  send(header: string, lines: string[], what = header): Promise<void> {
    if (!this.sock || !this.status.connected) return Promise.reject(new Error(`Videohub ${this.o.host} not connected`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.pending.findIndex((p) => p.timer === timer); if (i >= 0) this.pending.splice(i, 1);
        this.status.timeouts++; reject(new Error(`${what}: no ACK from the Videohub`));
      }, this.o.ackTimeoutMs);
      this.pending.push({ resolve, reject, timer, what });
      this.sock!.write(block(header, lines));
    });
  }

  private onBlock(b: Block) {
    if (b.header === "ACK" || b.header === "NAK") {
      const p = this.pending.shift(); if (!p) return;
      clearTimeout(p.timer);
      if (b.header === "ACK") { this.status.acks++; p.resolve(); } else { this.status.naks++; p.reject(new Error(`${p.what}: Videohub answered NAK (request not understood)`)); }
      return;
    }
    const st = this.state; let changed = true;
    const setIdx = <T,>(arr: T[], conv: (v: string) => T | undefined) => { for (const l of b.lines) { const x = indexed(l); if (!x) continue; const v = conv(x[1]); if (v !== undefined) arr[x[0]] = v; } };
    const num = (v: string) => { const n = Number(v.trim()); return Number.isInteger(n) ? n : undefined; };
    const lock = (v: string): LockState | undefined => { const c = v.trim(); return c === "O" || c === "L" || c === "U" ? c : undefined; };
    switch (b.header) {
      case "PROTOCOL PREAMBLE": for (const l of b.lines) { const f = field(l); if (f?.[0] === "Version") st.protocolVersion = f[1]; } break;
      case "VIDEOHUB DEVICE":
        for (const l of b.lines) {
          const f = field(l); if (!f) continue; const [k, v] = f;
          if (k === "Device present") st.present = v === "true" ? "true" : v === "false" ? "false" : "needs_update";
          else if (k === "Model name") st.model = v; else if (k === "Friendly name") st.friendlyName = v; else if (k === "Unique ID") st.uniqueId = v;
          else if (k === "Video inputs") st.inputs = +v || 0; else if (k === "Video outputs") st.outputs = +v || 0; else if (k === "Video monitoring outputs") st.monitorOutputs = +v || 0;
        }
        break;
      case "INPUT LABELS": setIdx(st.inputLabels, (v) => v); break;
      case "OUTPUT LABELS": setIdx(st.outputLabels, (v) => v); break;
      case "MONITORING OUTPUT LABELS": setIdx(st.monitorLabels, (v) => v); break;
      case "VIDEO OUTPUT ROUTING": setIdx(st.routing, num); break;
      case "VIDEO MONITORING OUTPUT ROUTING": setIdx(st.monitorRouting, num); break;
      case "VIDEO OUTPUT LOCKS": setIdx(st.locks, lock); break;
      case "MONITORING OUTPUT LOCKS": setIdx(st.monitorLocks, lock); break;
      default: changed = false; // ignore blocks we do not use (the protocol requires clients to)
    }
    if (!st.synced && st.inputs > 0 && st.outputs > 0 && st.routing.length >= st.outputs && st.inputLabels.length >= st.inputs && st.outputLabels.length >= st.outputs) {
      st.synced = true; this.status.synced = true; this.emit("status"); changed = true;
    }
    if (changed) this.emit("change", b.header);
  }

  // ---------- requests (0-based ports, as in the protocol) ----------
  private checkOut(o: number) { if (!Number.isInteger(o) || o < 0 || (this.state.outputs && o >= this.state.outputs)) throw new Error(`output ${o + 1} out of range (1–${this.state.outputs})`); }
  private checkIn(i: number) { if (!Number.isInteger(i) || i < 0 || (this.state.inputs && i >= this.state.inputs)) throw new Error(`input ${i + 1} out of range (1–${this.state.inputs})`); }
  route(output: number, input: number) { return this.routeMany([{ output, input }]); }
  /** Several crosspoints in one block (one ACK). */
  async routeMany(xs: { output: number; input: number }[]) {
    if (!xs.length) return;
    for (const x of xs) { this.checkOut(x.output); this.checkIn(x.input); }
    await this.send("VIDEO OUTPUT ROUTING", xs.map((x) => `${x.output} ${x.input}`), "route");
  }
  async setLabel(kind: "input" | "output", index: number, text: string) {
    if (kind === "input") this.checkIn(index); else this.checkOut(index);
    await this.send(kind === "input" ? "INPUT LABELS" : "OUTPUT LABELS", [`${index} ${cleanLabel(text)}`], "label");
  }
  /** lock = take ownership (O), unlock = release our lock (U), force = break another client's lock (F). */
  async setLock(output: number, mode: "lock" | "unlock" | "force") {
    this.checkOut(output);
    await this.send("VIDEO OUTPUT LOCKS", [`${output} ${mode === "lock" ? "O" : mode === "force" ? "F" : "U"}`], "lock");
  }
}
