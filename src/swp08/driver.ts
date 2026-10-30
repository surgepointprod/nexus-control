import net from "node:net";
import { EventEmitter } from "node:events";
import { encodeFrame, FrameParser, ACK_FRAME, NAK_FRAME } from "./codec.js";
import { decode, ext, std, Xpt, Opts } from "./messages.js";

export interface DriverOptions extends Opts {
  host: string; port: number; matrix?: number; levels: number;
  ackTimeoutMs?: number; dumpWaitMs?: number; debugFrames?: boolean; frameLogSize?: number; retries?: number; window?: number; reconnectMinMs?: number; reconnectMaxMs?: number;
}

/**
 * SW-P-08 TCP client driver. Events:
 *  'state' (up:boolean) · 'connected' (Xpt) from router · 'dump' (level, firstDest, srcs) · 'resynced'
 */
export class Swp08Driver extends EventEmitter {
  private sock?: net.Socket;
  private parser = new FrameParser();
  private queue: { frame: Buffer; tries: number; resolve: () => void; reject: (e: Error) => void }[] = [];
  /** frames written and awaiting ACK, oldest first (SW-P-08 ACKs arrive in order over TCP) */
  private outstanding: (typeof this.queue) = [];
  private ackTimer?: NodeJS.Timeout;
  /** false once we've seen the router not ACK at all (some Ultrix IP ports don't): then frames are fire-and-forget */
  private routerAcks = true; private ackSeen = false;
  private backoff: number;
  private stopped = false;
  up = false;
  /** ring buffer of raw TX/RX bytes (hex) for protocol verification; filled when debugFrames is on */
  frameLog: { ts: string; dir: "TX" | "RX"; hex: string; decoded?: string }[] = [];
  private trace(dir: "TX" | "RX", bytes: Buffer, decoded?: string) {
    if (!this.o.debugFrames) return;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
    const e = { ts: new Date().toISOString(), dir, hex, decoded };
    this.frameLog.push(e); if (this.frameLog.length > (this.o.frameLogSize ?? 1000)) this.frameLog.shift();
    console.log(`[swp08] ${dir} ${hex}${decoded ? "  ; " + decoded : ""}`);
  }
  stats = { tx: 0, rx: 0, naks: 0, timeouts: 0, reconnects: 0, dumpFrames: 0, dumpEntries: 0, levelsDumped: [] as number[], otherMatrix: 0, unknownCmds: [] as number[] };
  private dumped = new Set<number>();
  setMatrix(m: number) { this.o.matrix = m; }

  constructor(private o: DriverOptions) { super(); this.backoff = o.reconnectMinMs ?? 500; }

  /** connection status for the UI */
  status = { lastError: null as string | null, lastErrorAt: null as string | null, lastConnectAt: null as string | null, lastDisconnectAt: null as string | null, acks: true as boolean };
  private retryTimer?: NodeJS.Timeout;
  get target() { return { host: this.o.host, port: this.o.port, matrixModeSwap: !!this.o.matrixModeSwap, debugFrames: !!this.o.debugFrames }; }

  start() { this.stopped = false; this.connect(); }
  stop() { this.stopped = true; clearTimeout(this.retryTimer); clearTimeout(this.ackTimer); this.sock?.destroy(); this.flushQueue(new Error("stopped")); }
  /** Apply new connection settings live: drop the current socket, then connect to the new target. */
  reconfigure(n: { host: string; port: number; matrixModeSwap?: boolean; debugFrames?: boolean }) {
    this.stop();
    this.o.host = n.host; this.o.port = n.port; this.o.matrixModeSwap = !!n.matrixModeSwap; this.o.debugFrames = !!n.debugFrames;
    this.status.lastError = null; this.status.lastErrorAt = null; this.backoff = this.o.reconnectMinMs ?? 500;
    if (this.up) { this.up = false; this.emit("state", false); }
    this.start();
  }

  private noteError(m: string) { this.status.lastError = m; this.status.lastErrorAt = new Date().toISOString(); this.emit("status"); }

  private connect() {
    const s = net.createConnection({ host: this.o.host, port: this.o.port, timeout: 5000 });
    s.on("timeout", () => { if (!this.up) { this.noteError(`connect timeout to ${this.o.host}:${this.o.port}`); s.destroy(); } });
    this.sock = s; this.parser = new FrameParser();
    s.setNoDelay(true);
    s.on("connect", () => {
      if (s !== this.sock) return;
      this.ackSeen = false; this.routerAcks = true; this.up = true; this.status.lastConnectAt = new Date().toISOString(); this.status.lastError = null; this.backoff = this.o.reconnectMinMs ?? 500;
      this.emit("state", true);
      this.resync().catch(() => {});
    });
    s.on("data", (c: Buffer) => { if (s === this.sock) this.onData(c); });
    s.on("error", (e: any) => this.noteError(`${e.code ?? "error"}: ${e.message}`));
    s.on("close", () => {
      if (s !== this.sock) return;
      const was = this.up; this.up = false;
      if (was) { this.status.lastDisconnectAt = new Date().toISOString(); this.emit("state", false); }
      clearTimeout(this.ackTimer);
      this.queue.unshift(...this.outstanding); this.outstanding = [];
      if (this.stopped) return;
      this.stats.reconnects++;
      this.retryTimer = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, this.o.reconnectMaxMs ?? 5000);
    });
  }

  /**
   * Request a tally dump on every level (on connect / reconnect). Extended (149) first; levels that produced no dump
   * within dumpWaitMs are retried with the standard request (21, levels 0–15). Then 'resynced' fires and the engine
   * interrogates any mapped crosspoints still unknown, so a router that ignores or truncates dumps is still fully read.
   */
  async resync() {
    const m = this.o.matrix ?? 0; this.dumped.clear();
    const wait = () => new Promise((r) => setTimeout(r, this.o.dumpWaitMs ?? 1500));
    for (let l = 0; l < this.o.levels; l++) await this.send(ext.dumpRequest(m, l, this.o)).catch(() => {});
    await wait();
    const missing = Array.from({ length: this.o.levels }, (_, l) => l).filter((l) => !this.dumped.has(l) && l < 16 && m < 16);
    for (const l of missing) await this.send(std.dumpRequest(m, l)).catch(() => {});
    if (missing.length) await wait();
    this.stats.levelsDumped = [...this.dumped].sort((a, b) => a - b);
    this.emit("resynced");
  }

  connectXpt(level: number, dest: number, src: number) {
    return this.send(ext.connect({ matrix: this.o.matrix ?? 0, level, dest, src }, this.o));
  }
  interrogate(level: number, dest: number) {
    return this.send(ext.interrogate(this.o.matrix ?? 0, level, dest, this.o));
  }

  send(data: number[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.queue.push({ frame: encodeFrame(data), tries: 0, resolve, reject });
      this.pump();
    });
  }

  /** Write queued frames back-to-back (up to `window` un-ACKed), instead of one-per-ACK round-trip: a multi-level
   *  take reaches the router as one burst. ACK/NAK are matched to the oldest outstanding frame. */
  private pump() {
    if (!this.up) return;
    const win = this.o.window ?? 32;
    while (this.queue.length && this.outstanding.length < win) {
      const item = this.queue.shift()!;
      item.tries++; this.stats.tx++;
      this.sock!.write(item.frame); this.trace("TX", item.frame);
      if (this.routerAcks) this.outstanding.push(item); else item.resolve();
    }
    this.armTimer();
  }
  private armTimer() {
    clearTimeout(this.ackTimer);
    if (this.outstanding.length) this.ackTimer = setTimeout(() => this.onAckTimeout(), this.o.ackTimeoutMs ?? 1000);
  }
  private onAckTimeout() {
    this.stats.timeouts++;
    if (!this.ackSeen) {
      // never had a single ACK on this connection: the router doesn't ACK. Treat what we sent as delivered (tallies confirm).
      this.routerAcks = false; this.status.acks = false; this.emit("status");
      const sent = this.outstanding; this.outstanding = []; sent.forEach((i) => i.resolve()); this.pump(); return;
    }
    this.retry();
  }
  /** NAK / timeout: resend everything outstanding, in order (the oldest is the one the router rejected or lost). */
  private retry() {
    const items = this.outstanding; this.outstanding = []; clearTimeout(this.ackTimer);
    const again = items.filter((i) => { if (i.tries > (this.o.retries ?? 3)) { i.reject(new Error("no ACK")); return false; } return true; });
    this.queue.unshift(...again);
    this.pump();
  }

  private flushQueue(e: Error) { for (const q of [...this.outstanding, ...this.queue]) q.reject(e); this.queue = []; this.outstanding = []; }

  private onData(chunk: Buffer) {
    this.trace("RX", chunk);
    for (const it of this.parser.push(chunk)) {
      if (it.type === "ack") { this.ackSeen = true; if (!this.routerAcks) { this.routerAcks = true; this.status.acks = true; } this.outstanding.shift()?.resolve(); this.armTimer(); this.pump(); }
      else if (it.type === "nak") { this.ackSeen = true; this.stats.naks++; const i = this.outstanding.shift(); if (i) { if (i.tries > (this.o.retries ?? 3)) i.reject(new Error("NAK")); else this.queue.unshift(i); } this.pump(); }
      else if (it.type === "error") this.sock?.write(NAK_FRAME);
      else {
        this.stats.rx++;
        this.sock?.write(ACK_FRAME);
        const m = decode(it.data, this.o);
        if (this.o.debugFrames) console.log(`[swp08]    decoded cmd ${it.data[0]}: ${JSON.stringify(m)}`);
        const mine = (mx: number) => { if (mx === (this.o.matrix ?? 0)) return true; this.stats.otherMatrix++; return false; };
        if (m.kind === "connected" || m.kind === "tally") { if (mine(m.xpt.matrix)) this.emit("connected", m.xpt as Xpt); }
        else if (m.kind === "dumpWord") {
          if (!mine(m.matrix)) continue;
          this.stats.dumpFrames++; this.stats.dumpEntries += m.srcs.length; this.dumped.add(m.level);
          this.emit("dump", m.level, m.firstDest, m.srcs);
        } else if (m.kind === "unknown" && !this.stats.unknownCmds.includes(m.cmd)) this.stats.unknownCmds.push(m.cmd);
      }
    }
  }
}
