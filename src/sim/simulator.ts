import net from "node:net";
import { encodeFrame, FrameParser, ACK_FRAME, NAK_FRAME } from "../swp08/codec.js";
import { decode, ext, std } from "../swp08/messages.js";

/** Minimal Ultrix-like SW-P-08 router simulator (TCP server). Levels default 17 (V + A1..A16). */
export class UltrixSimulator {
  server: net.Server;
  clients = new Set<net.Socket>();
  xpt: number[][];
  log: string[] = [];
  /** test hook: NAK the next N frames */
  nakNext = 0;
  /** test hooks: delay every ACK by ackDelayMs; noAck = never ACK (some router IP ports) */
  ackDelayMs = 0; noAck = false;

  /**
   * dumpMode: how the sim answers tally dump requests — "ext" (151 to 149), "std" (ignores 149, answers 21 with cmd 23),
   * "none" (ignores all dump requests; only interrogate works). Used to test that discovery copes with real-router variety.
   */
  constructor(public o: { sources: number; dests: number; levels?: number; port?: number; dumpMode?: "ext" | "std" | "none" }) {
    const L = o.levels ?? 17;
    this.xpt = Array.from({ length: L }, () => Array.from({ length: o.dests }, (_, d) => d % o.sources));
    this.server = net.createServer((s) => this.onClient(s));
  }

  listen(port = this.o.port ?? 8910, host = "127.0.0.1"): Promise<number> {
    return new Promise((r) => this.server.listen(port, host, () => r((this.server.address() as net.AddressInfo).port)));
  }
  close() { for (const c of this.clients) c.destroy(); return new Promise<void>((r) => this.server.close(() => r())); }
  /** drop all controller connections (to test reconnect) */
  kick() { for (const c of this.clients) c.destroy(); }

  /** Simulate a route made by another panel: change state and broadcast Connected. */
  externalRoute(level: number, dest: number, src: number) { this.apply(level, dest, src); }

  private apply(level: number, dest: number, src: number) {
    if (!this.xpt[level] || dest >= this.o.dests || src >= this.o.sources) return;
    this.xpt[level][dest] = src;
    const f = encodeFrame(ext.connected({ matrix: 0, level, dest, src }));
    for (const c of this.clients) c.write(f);
  }

  private onClient(s: net.Socket) {
    this.clients.add(s);
    const p = new FrameParser();
    s.on("close", () => this.clients.delete(s));
    s.on("error", () => {});
    s.on("data", (chunk: Buffer) => {
      for (const it of p.push(chunk)) {
        if (it.type !== "message") { if (it.type === "error") s.write(NAK_FRAME); continue; }
        if (this.nakNext > 0) { this.nakNext--; s.write(NAK_FRAME); continue; }
        if (!this.noAck) { if (this.ackDelayMs) setTimeout(() => s.write(ACK_FRAME), this.ackDelayMs); else s.write(ACK_FRAME); }
        const m = decode(it.data);
        this.log.push(m.kind);
        if (m.kind === "connect") this.apply(m.xpt.level, m.xpt.dest, m.xpt.src);
        else if (m.kind === "interrogate") {
          const src = this.xpt[m.level]?.[m.dest] ?? 0;
          s.write(encodeFrame(ext.tally({ matrix: 0, level: m.level, dest: m.dest, src })));
        } else if (m.kind === "dumpRequest") {
          const row = this.xpt[m.level]; if (!row) continue;
          const mode = this.o.dumpMode ?? "ext", extReq = it.data[0] === 149;
          if (mode === "none" || (mode === "ext") !== extReq) continue;
          for (let i = 0; i < row.length; i += 64)
            s.write(encodeFrame(extReq ? ext.dumpWord(0, m.level, i, row.slice(i, i + 64)) : std.dumpWord(0, m.level, i, row.slice(i, i + 64))));
        }
      }
    });
  }
}
