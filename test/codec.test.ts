import { describe, it, expect } from "vitest";
import { encodeFrame, FrameParser, checksum } from "../src/swp08/codec.js";
import { decode, ext, std } from "../src/swp08/messages.js";

describe("SW-P-08 framing", () => {
  it("matches the documented example frame 10 02 02 00 00 06 01 05 F2 10 03", () => {
    expect([...encodeFrame([0x02, 0x00, 0x00, 0x06, 0x01])]).toEqual([0x10, 0x02, 0x02, 0x00, 0x00, 0x06, 0x01, 0x05, 0xf2, 0x10, 0x03]);
  });
  it("checksum makes data+btc+chk sum to 0 mod 256", () => {
    const d = [1, 2, 3, 200, 100]; expect((d.reduce((a, b) => a + b, 0) + checksum(d)) & 0xff).toBe(0);
  });
  it("DLE-stuffs 0x10 in data, BTC and checksum, and round-trips", () => {
    const data = Array.from({ length: 16 }, (_, i) => (i === 3 ? 0x10 : i)); // BTC = 0x10 too
    const f = encodeFrame(data);
    expect(f.subarray(2).includes(Buffer.from([0x10, 0x10]))).toBe(true);
    const out = new FrameParser().push(f);
    expect(out).toEqual([{ type: "message", data }]);
  });
  it("parses split chunks, ACK and NAK", () => {
    const p = new FrameParser(); const f = encodeFrame([0x84, 0, 1, 0, 0x10, 0, 0x10]);
    const all = [...p.push([0x10, 0x06]), ...p.push(f.subarray(0, 5)), ...p.push(f.subarray(5)), ...p.push([0x10, 0x15])];
    expect(all.map((x) => x.type)).toEqual(["ack", "message", "nak"]);
  });
  it("rejects bad checksum", () => {
    const f = [...encodeFrame([1, 2, 3])]; f[3] ^= 1;
    expect(new FrameParser().push(f)[0]).toMatchObject({ type: "error", reason: "checksum" });
  });
});

describe("SW-P-08 messages", () => {
  it("extended connect round-trips 16-bit addresses", () => {
    const x = { matrix: 0, level: 16, dest: 1500, src: 4095 };
    expect(decode(ext.connect(x))).toEqual({ kind: "connect", extended: true, xpt: x });
  });
  it("standard connect uses multiplier for dest/src DIV 128", () => {
    const d = std.connect({ matrix: 0, level: 2, dest: 300, src: 130 });
    expect(d).toEqual([2, 2, (2 << 4) | 1, 300 - 256, 2]);
    expect(decode(d)).toMatchObject({ xpt: { level: 2, dest: 300, src: 130 } });
  });
  it("matrix-mode swap swaps the matrix/level bytes", () => {
    const x = { matrix: 1, level: 5, dest: 3, src: 4 };
    expect(ext.connect(x, { matrixModeSwap: true }).slice(1, 3)).toEqual([5, 1]);
    expect(decode(ext.connect(x, { matrixModeSwap: true }), { matrixModeSwap: true })).toMatchObject({ xpt: x });
  });
  it("dump word encodes count + first dest + words", () => {
    expect(decode(ext.dumpWord(0, 3, 256, [1, 2, 300]))).toEqual({ kind: "dumpWord", matrix: 0, level: 3, firstDest: 256, srcs: [1, 2, 300] });
  });
});
