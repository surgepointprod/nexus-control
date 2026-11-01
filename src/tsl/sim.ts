// TSL simulator: a fake switcher (sends tally) and a fake multiviewer (receives UMD + tally). Used by tests and `npm run tsl:sim`.
import dgram from "node:dgram";
import net from "node:net";
import { decode31All, decode5, encode31, encode5, splitRaw5, Unwrap5, wrap5, DLE, type Colour } from "./codec.js";

export interface SimOpts { protocol: "3.1" | "5.0"; transport: "udp" | "tcp"; host?: string; port: number }
export interface Tally { addr: number; pgm: boolean; pvw: boolean; text?: string }

/** Switcher side: like a Carbonite with a TSL device pointed at Nexus Control. 3.1 uses tally1 = program, tally2 = preview unless bits given. */
export class TslSwitcherSim {
  private udp?: dgram.Socket; private tcp?: net.Socket;
  constructor(private o: SimOpts & { pgmBit?: number; pvwBit?: number; wrapped?: boolean }) {}
  async open() {
    if (this.o.transport === "udp") { this.udp = dgram.createSocket("udp4"); return; }
    await new Promise<void>((res, rej) => { this.tcp = net.connect({ host: this.o.host ?? "127.0.0.1", port: this.o.port }, () => res()); this.tcp.once("error", rej); });
  }
  encode(t: Tally[]): Buffer[] {
    if (this.o.protocol === "3.1") return [Buffer.concat(t.map((x) => { const b: [boolean, boolean, boolean, boolean] = [false, false, false, false]; if (x.pgm) b[(this.o.pgmBit ?? 1) - 1] = true; if (x.pvw) b[(this.o.pvwBit ?? 2) - 1] = true; return encode31({ address: x.addr, tally: b, brightness: 3, text: x.text ?? `SRC ${x.addr}` }); }))];
    const col = (x: Tally): Colour => (x.pgm && x.pvw ? 3 : x.pgm ? 1 : x.pvw ? 2 : 0);
    return encode5(0, t.map((x) => ({ index: x.addr, text: x.text ?? `SRC ${x.addr}`, brightness: 3, tally: { rh: col(x), text: 0, lh: 0 } })));
  }
  async send(t: Tally[]) {
    for (const p of this.encode(t)) {
      if (this.udp) await new Promise<void>((res, rej) => this.udp!.send(p, this.o.port, this.o.host ?? "127.0.0.1", (e) => (e ? rej(e) : res())));
      else this.tcp!.write(this.o.protocol === "5.0" && this.o.wrapped !== false ? wrap5(p) : p);
    }
  }
  close() { this.udp?.close(); this.tcp?.destroy(); }
}

/** Display side: like an Ultrix multiviewer receiving TSL from Nexus Control. Keeps the latest state per address. */
export class TslDisplaySim {
  state = new Map<number, { text: string; pgm: boolean; pvw: boolean; raw: number }>();
  packets = 0; port = 0;
  private udp?: dgram.Socket; private srv?: net.Server; private conns = new Set<net.Socket>();
  constructor(private o: Omit<SimOpts, "host">) {}
  private take(b: Buffer, st?: { u: Unwrap5; raw: Buffer; wrapped: boolean | null }) {
    if (this.o.protocol === "3.1") {
      const buf = st ? Buffer.concat([st.raw, b]) : b; const r = decode31All(buf); if (st) st.raw = Buffer.from(r.rest);
      for (const m of r.msgs) { this.packets++; this.state.set(m.address, { text: m.text, pgm: m.tally[0], pvw: m.tally[1], raw: m.tally.reduce((a, x, i) => a | (x ? 1 << i : 0), 0) }); }
      return;
    }
    let pk: Buffer[] = [b];
    if (st) { if (st.wrapped === null) st.wrapped = b[0] === DLE; if (st.wrapped) pk = st.u.push(b); else { const r = splitRaw5(Buffer.concat([st.raw, b])); st.raw = Buffer.from(r.rest); pk = r.pkts; } }
    for (const p of pk) { const d = decode5(p); if (!d) continue; this.packets++; for (const m of d.msgs) this.state.set(m.index, { text: m.text, pgm: m.tally.text === 1 || m.tally.text === 3, pvw: m.tally.text === 2 || m.tally.text === 3, raw: m.tally.rh | (m.tally.text << 2) | (m.tally.lh << 4) }); }
  }
  listen(): Promise<number> {
    return new Promise((res, rej) => {
      if (this.o.transport === "udp") {
        const s = dgram.createSocket("udp4"); this.udp = s; s.on("error", rej); s.on("message", (m) => this.take(m));
        s.bind(this.o.port, "127.0.0.1", () => res((this.port = s.address().port)));
      } else {
        this.srv = net.createServer((c) => { this.conns.add(c); const st = { u: new Unwrap5(), raw: Buffer.alloc(0), wrapped: null as boolean | null }; c.on("data", (b: Buffer) => this.take(b, st)); c.on("close", () => this.conns.delete(c)); c.on("error", () => {}); });
        this.srv.on("error", rej); this.srv.listen(this.o.port, "127.0.0.1", () => res((this.port = (this.srv!.address() as net.AddressInfo).port)));
      }
    });
  }
  /** drop TCP clients (to test reconnects) */
  kick() { for (const c of this.conns) c.destroy(); }
  close(): Promise<void> { this.kick(); return new Promise((res) => { if (this.udp) this.udp.close(() => res()); else if (this.srv) this.srv.close(() => res()); else res(); }); }
}

/** A Carbonite both ways: sends tally to Nexus (its "TSL UMD" device, 3.1 program = tally 2) and receives TSL names for its inputs on TCP (5727 for 3.1, 5728 for 5). */
export class CarboniteSim {
  tally: TslSwitcherSim; names: TslDisplaySim;
  constructor(o: { protocol: "3.1" | "5.0"; tallyTransport: "udp" | "tcp"; nexusPort: number; namePort?: number }) {
    this.tally = new TslSwitcherSim({ protocol: o.protocol, transport: o.tallyTransport, port: o.nexusPort, pgmBit: 2, pvwBit: 1 });
    this.names = new TslDisplaySim({ protocol: o.protocol, transport: "tcp", port: o.namePort ?? 0 });
  }
  /** returns the TCP port the "Carbonite" accepts names on */
  async open() { const p = await this.names.listen(); await this.tally.open(); return p; }
  send(t: Tally[]) { return this.tally.send(t); }
  get state() { return this.names.state; }
  async close() { this.tally.close(); await this.names.close(); }
}
