// SW-P-08 framing: DLE STX <data> BTC CHK DLE ETX, DLE (0x10) stuffing, two's complement checksum.
// ACK = DLE 0x06, NAK = DLE 0x15 (unframed).
export const DLE = 0x10, STX = 0x02, ETX = 0x03, ACK = 0x06, NAK = 0x15;

export function checksum(bytes: number[]): number {
  const sum = bytes.reduce((a, b) => a + b, 0);
  return (-sum) & 0xff;
}

/** Encode a message (command byte + fields) into a full stuffed frame. */
export function encodeFrame(data: number[]): Buffer {
  if (data.length > 255) throw new Error("SW-P-08 data too long for 1-byte BTC");
  const body = [...data, data.length];
  body.push(checksum(body));
  const out = [DLE, STX];
  for (const b of body) { out.push(b); if (b === DLE) out.push(DLE); }
  out.push(DLE, ETX);
  return Buffer.from(out);
}

export const ACK_FRAME = Buffer.from([DLE, ACK]);
export const NAK_FRAME = Buffer.from([DLE, NAK]);

export type ParsedItem =
  | { type: "message"; data: number[] }
  | { type: "ack" }
  | { type: "nak" }
  | { type: "error"; reason: "checksum" | "bytecount"; raw: number[] };

/** Streaming parser: feed TCP chunks, get messages / ack / nak / errors. */
export class FrameParser {
  private inFrame = false;
  private sawDle = false;
  private buf: number[] = [];

  push(chunk: Buffer | number[]): ParsedItem[] {
    const out: ParsedItem[] = [];
    for (const b of chunk) {
      if (this.sawDle) {
        this.sawDle = false;
        if (b === DLE) { if (this.inFrame) this.buf.push(DLE); continue; }
        if (b === STX) { this.inFrame = true; this.buf = []; continue; }
        if (b === ETX) { if (this.inFrame) out.push(this.finish()); this.inFrame = false; continue; }
        if (b === ACK && !this.inFrame) { out.push({ type: "ack" }); continue; }
        if (b === NAK && !this.inFrame) { out.push({ type: "nak" }); continue; }
        // unknown DLE sequence: drop current frame
        this.inFrame = false; this.buf = [];
        continue;
      }
      if (b === DLE) { this.sawDle = true; continue; }
      if (this.inFrame) this.buf.push(b);
    }
    return out;
  }

  private finish(): ParsedItem {
    const raw = this.buf; this.buf = [];
    if (raw.length < 3) return { type: "error", reason: "bytecount", raw };
    const sum = raw.reduce((a, b) => a + b, 0) & 0xff;
    if (sum !== 0) return { type: "error", reason: "checksum", raw };
    const btc = raw[raw.length - 2];
    const data = raw.slice(0, raw.length - 2);
    if (btc !== data.length) return { type: "error", reason: "bytecount", raw };
    return { type: "message", data };
  }
}
