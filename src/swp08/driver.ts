import net from "node:net";
import { EventEmitter } from "node:events";
import { encodeFrame, FrameParser, ACK_FRAME, NAK_FRAME } from "./codec.js";
import { decode, ext, std, Xpt, Opts } from "./messages.js";

export interface DriverOptions extends Opts {
  host: string; port: number; matrix?: number; levels: number;
  ackTimeoutMs?: number; dumpWaitMs?: number; debugFrames?: boolean; frameLogSize?: number; retries?: number; reconnectMinMs?: number; reconnectMaxMs?: number;
}

/**
 * SW-P-08 TCP client driver. Events:
 *  'state' (up:boolean) · 'connected' (Xpt) from router · 'dump' (level, firstDest, srcs) · 'resynced'
 */
export class Swp08Driver extends EventEmitter {
  private sock?: net.Socket;
  private parser = new FrameParser();
  private queue: { frame: Buffer; tries: number; resolve: () => void; reject: (e: Error) => void }[] = [];
  private inflight?: (typeof this.queue)[0];
  private ackTimer?: NodeJS.Timeout;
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

  start() { this.stopped = false; this.connect(); }
  stop() { this.stopped = true; this.sock?.destroy(); this.flushQueue(new Error("stopped")); }

  private connect() {
    const s = net.createConnection({ host: this.o.host, port: this.o.port });
    this.sock = s; this.parser = new FrameParser();
    s.setNoDelay(true);
    s.on("connect", () => {
      this.up = true; this.backoff = this.o.reconnectMinMs ?? 500;
      this.emit("state", true);
      this.resync().catch(() => {});
    });
    s.on("data", (c: Buffer) => this.onData(c));
    s.on("error", () => {});
    s.on("close", () => {
      const was = this.up; this.up = false;
      if (was) this.emit("state", false);
      clearTimeout(this.ackTimer);
      if (this.inflight) { this.queue.unshift(this.inflight); this.inflight = undefined; }
      if (this.stopped) return;
      this.stats.reconnects++;
      setTimeout(() => this.connect(), this.backoff);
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

  private pump() {
    if (this.inflight || !this.up || !this.queue.length) return;
    const item = (this.inflight = this.queue.shift()!);
    item.tries++; this.stats.tx++;
    this.sock!.write(item.frame); this.trace("TX", item.frame);
    this.ackTimer = setTimeout(() => { this.stats.timeouts++; this.retry(); }, this.o.ackTimeoutMs ?? 1000);
  }

  private retry() {
    const item = this.inflight; if (!item) return;
    this.inflight = undefined; clearTimeout(this.ackTimer);
    if (item.tries > (this.o.retries ?? 3)) item.reject(new Error("no ACK"));
    else this.queue.unshift(item);
    this.pump();
  }

  private flushQueue(e: Error) { for (const q of this.queue) q.reject(e); this.queue = []; this.inflight?.reject(e); this.inflight = undefined; }

  private onData(chunk: Buffer) {
    this.trace("RX", chunk);
    for (const it of this.parser.push(chunk)) {
      if (it.type === "ack") { clearTimeout(this.ackTimer); const i = this.inflight; this.inflight = undefined; i?.resolve(); this.pump(); }
      else if (it.type === "nak") { this.stats.naks++; this.retry(); }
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
