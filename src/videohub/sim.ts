// Videohub simulator: a TCP server that speaks the Videohub Ethernet Protocol v2.3 (initial dump, ACK/NAK, status
// updates to every client, per-client O/L/U lock view, PING). Used by tests, screenshots and "Use built-in simulator".
import net from "node:net";
import { BlockParser, block, cleanLabel, indexed, type Block } from "./protocol.js";

export interface VideohubSimOptions { inputs?: number; outputs?: number; model?: string }

export class VideohubSimulator {
  inputs: number; outputs: number; model: string;
  inputLabels: string[]; outputLabels: string[]; routing: number[];
  /** output → owning client (undefined = unlocked) */
  lockOwner: (net.Socket | undefined)[];
  /** test knobs: never ACK (ACK timeout), answer NAK to everything */
  noAck = false; nakAll = false;
  received: Block[] = [];
  private server?: net.Server; private clients = new Set<net.Socket>();

  constructor(o: VideohubSimOptions = {}) {
    this.inputs = o.inputs ?? 40; this.outputs = o.outputs ?? 40; this.model = o.model ?? "Blackmagic Smart Videohub 40x40 12G (simulator)";
    this.inputLabels = Array.from({ length: this.inputs }, (_, i) => `Input ${i + 1}`);
    this.outputLabels = Array.from({ length: this.outputs }, (_, i) => `Output ${i + 1}`);
    this.routing = Array.from({ length: this.outputs }, (_, i) => i % this.inputs);
    this.lockOwner = Array(this.outputs).fill(undefined);
  }

  listen(port = 0, host = "127.0.0.1"): Promise<number> {
    return new Promise((res, rej) => {
      const srv = net.createServer((s) => this.onClient(s));
      srv.once("error", rej);
      srv.listen(port, host, () => { this.server = srv; res((srv.address() as net.AddressInfo).port); });
    });
  }
  async close() { for (const c of this.clients) c.destroy(); this.clients.clear(); await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())); this.server = undefined; }
  get clientCount() { return this.clients.size; }
  /** drop every client connection (tests reconnect handling) */
  kick() { for (const c of this.clients) c.destroy(); }

  private lockChar(o: number, s: net.Socket) { const w = this.lockOwner[o]; return !w ? "U" : w === s ? "O" : "L"; }
  private dump(s: net.Socket) {
    const n = (k: number) => Array.from({ length: k }, (_, i) => i);
    s.write(block("PROTOCOL PREAMBLE", ["Version: 2.3"]) +
      block("VIDEOHUB DEVICE", ["Device present: true", `Model name: ${this.model}`, `Friendly name: ${this.model}`, "Unique ID: 7C2E0D000000", `Video inputs: ${this.inputs}`, "Video processing units: 0", `Video outputs: ${this.outputs}`, "Video monitoring outputs: 0", "Serial ports: 0"]) +
      block("INPUT LABELS", n(this.inputs).map((i) => `${i} ${this.inputLabels[i]}`)) +
      block("OUTPUT LABELS", n(this.outputs).map((i) => `${i} ${this.outputLabels[i]}`)) +
      block("VIDEO OUTPUT LOCKS", n(this.outputs).map((i) => `${i} ${this.lockChar(i, s)}`)) +
      block("VIDEO OUTPUT ROUTING", n(this.outputs).map((i) => `${i} ${this.routing[i]}`)) +
      block("CONFIGURATION", ["Take Mode: false"]) + block("END PRELUDE"));
  }
  private onClient(s: net.Socket) {
    this.clients.add(s); s.setEncoding("utf8"); s.setNoDelay(true);
    const p = new BlockParser();
    s.on("data", (d: string) => { for (const b of p.feed(d)) this.onBlock(s, b); });
    s.on("close", () => { this.clients.delete(s); this.lockOwner = this.lockOwner.map((w) => (w === s ? undefined : w)); });
    s.on("error", () => {});
    this.dump(s);
  }
  private broadcast(header: string, lines: string[] | ((c: net.Socket) => string[])) {
    for (const c of this.clients) { const ls = typeof lines === "function" ? lines(c) : lines; if (ls.length) c.write(block(header, ls)); }
  }
  private ack(s: net.Socket, ok: boolean) { if (!this.noAck) s.write(ok && !this.nakAll ? "ACK\n\n" : "NAK\n\n"); }

  /** A route made by another panel. */
  externalRoute(output: number, input: number) { this.routing[output] = input; this.broadcast("VIDEO OUTPUT ROUTING", [`${output} ${input}`]); }

  private onBlock(s: net.Socket, b: Block) {
    this.received.push(b);
    const rows = b.lines.map(indexed);
    const bad = rows.some((r) => !r);
    switch (b.header) {
      case "PING": return this.ack(s, true);
      case "VIDEO OUTPUT ROUTING": {
        if (!rows.length) { this.ack(s, true); s.write(block(b.header, this.routing.map((v, i) => `${i} ${v}`))); return; }
        const xs = rows.map((r) => r && [r[0], Number(r[1])] as [number, number]);
        if (bad || xs.some((x) => !x || x[0] >= this.outputs || !Number.isInteger(x[1]) || x[1] < 0 || x[1] >= this.inputs)) return this.ack(s, false);
        this.ack(s, true); if (this.nakAll || this.noAck) return;
        const done: string[] = [];
        for (const [o, i] of xs as [number, number][]) { const w = this.lockOwner[o]; if (w && w !== s) continue; this.routing[o] = i; done.push(`${o} ${i}`); }
        // locked outputs are not changed; like the real unit, the status update shows only what really changed
        setImmediate(() => this.broadcast(b.header, done));
        return;
      }
      case "INPUT LABELS": case "OUTPUT LABELS": {
        const arr = b.header === "INPUT LABELS" ? this.inputLabels : this.outputLabels;
        if (!rows.length) { this.ack(s, true); s.write(block(b.header, arr.map((v, i) => `${i} ${v}`))); return; }
        if (bad || rows.some((r) => r![0] >= arr.length)) return this.ack(s, false);
        this.ack(s, true); if (this.nakAll || this.noAck) return;
        for (const r of rows) arr[r![0]] = cleanLabel(r![1]);
        setImmediate(() => this.broadcast(b.header, rows.map((r) => `${r![0]} ${arr[r![0]]}`)));
        return;
      }
      case "VIDEO OUTPUT LOCKS": {
        if (!rows.length) { this.ack(s, true); s.write(block(b.header, this.lockOwner.map((_, i) => `${i} ${this.lockChar(i, s)}`))); return; }
        if (bad || rows.some((r) => r![0] >= this.outputs || !["O", "U", "F"].includes(r![1].trim()))) return this.ack(s, false);
        this.ack(s, true); if (this.nakAll || this.noAck) return;
        const changed: number[] = [];
        for (const r of rows) {
          const o = r![0], c = r![1].trim(), w = this.lockOwner[o];
          if (c === "O" && (!w || w === s)) { this.lockOwner[o] = s; changed.push(o); }
          else if (c === "U" && w === s) { this.lockOwner[o] = undefined; changed.push(o); }
          else if (c === "F") { this.lockOwner[o] = undefined; changed.push(o); }
        }
        setImmediate(() => this.broadcast(b.header, (c) => changed.map((o) => `${o} ${this.lockChar(o, c)}`)));
        return;
      }
      default: return this.ack(s, false);
    }
  }
}
