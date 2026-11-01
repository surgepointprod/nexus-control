// TSL UMD protocol codecs: v3.1 (18-byte packets) and v5.0 (variable length, UDP raw / TCP with DLE/STX wrapper).

/** colour in a v5.0 tally field */
export type Colour = 0 | 1 | 2 | 3; // off, red, green, amber
export interface UmdMsg { index: number; text: string; tally: { rh: Colour; text: Colour; lh: Colour }; brightness: number }
export interface Umd31 { address: number; tally: [boolean, boolean, boolean, boolean]; brightness: number; text: string }

// ---------- v3.1 ----------
export const V31_LEN = 18;
const ascii = (s: string, n: number) => {
  const b = Buffer.alloc(n, 0x20);
  s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, ""); // é → e, so accented names stay readable in 7-bit ASCII
  for (let i = 0; i < Math.min(n, s.length); i++) { const c = s.charCodeAt(i); b[i] = c >= 0x20 && c <= 0x7e ? c : 0x3f; }
  return b;
};
export function encode31(m: Umd31): Buffer {
  if (!Number.isInteger(m.address) || m.address < 0 || m.address > 126) throw new Error("TSL 3.1 address must be 0–126");
  const b = Buffer.alloc(V31_LEN);
  b[0] = 0x80 + m.address;
  b[1] = (m.tally[0] ? 1 : 0) | (m.tally[1] ? 2 : 0) | (m.tally[2] ? 4 : 0) | (m.tally[3] ? 8 : 0) | ((Math.max(0, Math.min(3, m.brightness)) & 3) << 4);
  ascii(m.text, 16).copy(b, 2);
  return b;
}
export function decode31(b: Buffer, at = 0): Umd31 | null {
  if (b.length - at < V31_LEN || b[at] < 0x80 || b[at] > 0xfe || b[at + 1] & 0x80) return null;
  const c = b[at + 1];
  return { address: b[at] - 0x80, tally: [!!(c & 1), !!(c & 2), !!(c & 4), !!(c & 8)], brightness: (c >> 4) & 3, text: b.subarray(at + 2, at + V31_LEN).toString("latin1").replace(/\s+$/, "") };
}
/** a datagram / stream chunk may carry several 3.1 packets back to back; resyncs on the next header byte */
export function decode31All(b: Buffer): { msgs: Umd31[]; rest: Buffer } {
  const msgs: Umd31[] = []; let i = 0;
  while (b.length - i >= V31_LEN) { const m = decode31(b, i); if (m) { msgs.push(m); i += V31_LEN; } else i++; }
  return { msgs, rest: b.subarray(i) };
}

// ---------- v5.0 ----------
export const DLE = 0xfe, STX = 0x02;
const ctl = (m: UmdMsg) => (m.tally.rh & 3) | ((m.tally.text & 3) << 2) | ((m.tally.lh & 3) << 4) | ((Math.max(0, Math.min(3, m.brightness)) & 3) << 6);
/** One or more display messages for a screen → v5.0 packets (split to stay under 2048 bytes). */
export function encode5(screen: number, msgs: UmdMsg[], o: { unicode?: boolean } = {}): Buffer[] {
  const out: Buffer[] = []; let cur: Buffer[] = []; let size = 6;
  const flush = () => { if (!cur.length) return; const body = Buffer.concat(cur); const h = Buffer.alloc(6); h.writeUInt16LE(body.length + 4, 0); h[2] = 0; h[3] = o.unicode ? 1 : 0; h.writeUInt16LE(screen & 0xffff, 4); out.push(Buffer.concat([h, body])); cur = []; size = 6; };
  for (const m of msgs) {
    if (!Number.isInteger(m.index) || m.index < 0 || m.index > 0xffff) throw new Error("TSL 5 index must be 0–65535");
    const txt = o.unicode ? Buffer.from(m.text, "utf16le") : ascii(m.text, Math.min(m.text.length, 200));
    const d = Buffer.alloc(6 + txt.length); d.writeUInt16LE(m.index, 0); d.writeUInt16LE(ctl(m), 2); d.writeUInt16LE(txt.length, 4); txt.copy(d, 6);
    if (size + d.length > 2048) flush();
    cur.push(d); size += d.length;
  }
  flush();
  return out;
}
export function decode5(p: Buffer): { screen: number; msgs: UmdMsg[] } | null {
  if (p.length < 6) return null;
  const pbc = p.readUInt16LE(0); if (pbc + 2 > p.length || p[2] !== 0) return null;
  const flags = p[3], screen = p.readUInt16LE(4), end = pbc + 2; const msgs: UmdMsg[] = [];
  if (flags & 2) return { screen, msgs }; // screen control data: ignored
  let i = 6;
  while (i + 6 <= end) {
    const index = p.readUInt16LE(i), c = p.readUInt16LE(i + 2), len = p.readUInt16LE(i + 4); i += 6;
    if (i + len > end) return null;
    if (c & 0x8000) { i += len; continue; } // control data, not display data
    const raw = p.subarray(i, i + len); i += len;
    msgs.push({ index, tally: { rh: (c & 3) as Colour, text: ((c >> 2) & 3) as Colour, lh: ((c >> 4) & 3) as Colour }, brightness: (c >> 6) & 3, text: (flags & 1 ? raw.toString("utf16le") : raw.toString("latin1")).replace(/\0+$/, "").replace(/\s+$/, "") });
  }
  return { screen, msgs };
}
/** TCP framing: DLE/STX then the packet with every DLE byte doubled */
export function wrap5(p: Buffer): Buffer {
  const out: number[] = [DLE, STX]; for (const x of p) { out.push(x); if (x === DLE) out.push(DLE); }
  return Buffer.from(out);
}
/** Stream decoder for TCP v5.0: feed chunks, get whole packets. */
export class Unwrap5 {
  private buf: number[] = []; private inPkt = false; private esc = false;
  push(chunk: Buffer): Buffer[] {
    const out: Buffer[] = [];
    const end = () => { if (this.inPkt && this.buf.length) out.push(Buffer.from(this.buf)); this.buf = []; };
    for (const x of chunk) {
      if (this.esc) {
        this.esc = false;
        if (x === DLE) { if (this.inPkt) this.buf.push(DLE); continue; }
        if (x === STX) { end(); this.inPkt = true; continue; }
        continue;
      }
      if (x === DLE) { this.esc = true; continue; }
      if (this.inPkt) this.buf.push(x);
      // a complete packet is known once PBC bytes are in
      if (this.inPkt && this.buf.length >= 2 && this.buf.length === (this.buf[0] | (this.buf[1] << 8)) + 2) { out.push(Buffer.from(this.buf)); this.buf = []; this.inPkt = false; }
    }
    return out;
  }
}
/** Some senders put v5.0 on TCP without the wrapper; accept a raw stream too (length-prefixed). */
export function splitRaw5(b: Buffer): { pkts: Buffer[]; rest: Buffer } {
  const pkts: Buffer[] = []; let i = 0;
  while (b.length - i >= 2) { const n = b.readUInt16LE(i) + 2; if (n < 6 || n > 4096) { i++; continue; } if (b.length - i < n) break; pkts.push(b.subarray(i, i + n)); i += n; }
  return { pkts, rest: b.subarray(i) };
}
