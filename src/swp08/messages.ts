// SW-P-08 message builders/parsers.
// Standard command numbers are verified (Lawo VSM list, Ross MC1-MK sheet).
// Standard Connect addressing (multiplier bits 4-6 = dest DIV 128) is verified;
// source DIV 128 in multiplier bits 0-2 and the matrix/level nibble byte are from common implementations (UNVERIFIED).
// Extended field layout below (matrix, level, 16-bit dest, 16-bit source, big endian) is UNVERIFIED: confirm against the Probel spec / real Ultrix.
export const CMD = {
  INTERROGATE: 1, CONNECT: 2, TALLY: 3, CONNECTED: 4,
  TALLY_DUMP_REQUEST: 21, TALLY_DUMP_BYTE: 22, TALLY_DUMP_WORD: 23,
  EXT_INTERROGATE: 129, EXT_CONNECT: 130, EXT_TALLY: 131, EXT_CONNECTED: 132,
  EXT_TALLY_DUMP_REQUEST: 149, EXT_TALLY_DUMP_WORD: 151,
} as const;

export interface Xpt { matrix: number; level: number; dest: number; src: number }
export interface Opts { matrixModeSwap?: boolean }

const hi = (n: number) => (n >> 8) & 0xff, lo = (n: number) => n & 0xff;
function ml(matrix: number, level: number, o?: Opts) { return o?.matrixModeSwap ? [level, matrix] : [matrix, level]; }
function unml(a: number, b: number, o?: Opts) { return o?.matrixModeSwap ? { matrix: b, level: a } : { matrix: a, level: b }; }

export const ext = {
  interrogate: (matrix: number, level: number, dest: number, o?: Opts) => [CMD.EXT_INTERROGATE, ...ml(matrix, level, o), hi(dest), lo(dest)],
  connect: (x: Xpt, o?: Opts) => [CMD.EXT_CONNECT, ...ml(x.matrix, x.level, o), hi(x.dest), lo(x.dest), hi(x.src), lo(x.src)],
  connected: (x: Xpt, o?: Opts) => [CMD.EXT_CONNECTED, ...ml(x.matrix, x.level, o), hi(x.dest), lo(x.dest), hi(x.src), lo(x.src)],
  tally: (x: Xpt, o?: Opts) => [CMD.EXT_TALLY, ...ml(x.matrix, x.level, o), hi(x.dest), lo(x.dest), hi(x.src), lo(x.src)],
  dumpRequest: (matrix: number, level: number, o?: Opts) => [CMD.EXT_TALLY_DUMP_REQUEST, ...ml(matrix, level, o)],
  /** count entries starting at firstDest, srcs as 16-bit words */
  dumpWord: (matrix: number, level: number, firstDest: number, srcs: number[], o?: Opts) =>
    [CMD.EXT_TALLY_DUMP_WORD, ...ml(matrix, level, o), srcs.length, hi(firstDest), lo(firstDest), ...srcs.flatMap((s) => [hi(s), lo(s)])],
};

export const std = {
  dumpRequest: (matrix: number, level: number) => [CMD.TALLY_DUMP_REQUEST, (matrix << 4) | level],
  /** cmd 22: count, first dest (byte), sources as bytes (ports < 256) */
  dumpByte: (matrix: number, level: number, firstDest: number, srcs: number[]) => [CMD.TALLY_DUMP_BYTE, (matrix << 4) | level, srcs.length, firstDest & 0xff, ...srcs.map((x) => x & 0xff)],
  /** cmd 23: count, first dest DIV/MOD 256, sources as DIV/MOD 256 pairs */
  dumpWord: (matrix: number, level: number, firstDest: number, srcs: number[]) => [CMD.TALLY_DUMP_WORD, (matrix << 4) | level, srcs.length, hi(firstDest), lo(firstDest), ...srcs.flatMap((x) => [hi(x), lo(x)])],
  connected: (x: Xpt) => [CMD.CONNECTED, (x.matrix << 4) | x.level, (((x.dest >> 7) & 7) << 4) | ((x.src >> 7) & 7), x.dest & 0x7f, x.src & 0x7f],
  connect: (x: Xpt) => {
    if (x.level > 15 || x.matrix > 15 || x.dest > 1023 || x.src > 1023) throw new Error("standard connect limited to 16 levels / 1024 ports");
    return [CMD.CONNECT, (x.matrix << 4) | x.level, (((x.dest >> 7) & 7) << 4) | ((x.src >> 7) & 7), x.dest & 0x7f, x.src & 0x7f];
  },
};

export type Decoded =
  | { kind: "connect" | "connected" | "tally"; xpt: Xpt; extended: boolean }
  | { kind: "interrogate"; matrix: number; level: number; dest: number; extended: boolean }
  | { kind: "dumpRequest"; matrix: number; level: number }
  | { kind: "dumpWord"; matrix: number; level: number; firstDest: number; srcs: number[] }
  | { kind: "unknown"; cmd: number };

export function decode(d: number[], o?: Opts): Decoded {
  const c = d[0];
  const w = (i: number) => (d[i] << 8) | d[i + 1];
  switch (c) {
    case CMD.EXT_CONNECT: case CMD.EXT_CONNECTED: case CMD.EXT_TALLY: {
      const kind = c === CMD.EXT_CONNECT ? "connect" : c === CMD.EXT_CONNECTED ? "connected" : "tally";
      return { kind, extended: true, xpt: { ...unml(d[1], d[2], o), dest: w(3), src: w(5) } };
    }
    case CMD.EXT_INTERROGATE: return { kind: "interrogate", extended: true, ...unml(d[1], d[2], o), dest: w(3) };
    case CMD.EXT_TALLY_DUMP_REQUEST: return { kind: "dumpRequest", ...unml(d[1], d[2], o) };
    case CMD.EXT_TALLY_DUMP_WORD: {
      const n = Math.min(d[3] ?? 0, Math.floor((d.length - 6) / 2)); const srcs: number[] = [];
      for (let i = 0; i < n; i++) srcs.push(w(6 + i * 2));
      return { kind: "dumpWord", ...unml(d[1], d[2], o), firstDest: w(4), srcs };
    }
    case CMD.TALLY_DUMP_REQUEST: return { kind: "dumpRequest", matrix: d[1] >> 4, level: d[1] & 15 };
    case CMD.TALLY_DUMP_BYTE: {
      const n = Math.min(d[2] ?? 0, d.length - 4);
      return { kind: "dumpWord", matrix: d[1] >> 4, level: d[1] & 15, firstDest: d[3], srcs: d.slice(4, 4 + n) };
    }
    case CMD.TALLY_DUMP_WORD: {
      const n = Math.min(d[2] ?? 0, Math.floor((d.length - 5) / 2)); const srcs: number[] = [];
      for (let i = 0; i < n; i++) srcs.push(w(5 + i * 2));
      return { kind: "dumpWord", matrix: d[1] >> 4, level: d[1] & 15, firstDest: w(3), srcs };
    }
    case CMD.CONNECT: case CMD.CONNECTED: case CMD.TALLY: {
      const kind = c === CMD.CONNECT ? "connect" : c === CMD.CONNECTED ? "connected" : "tally";
      const m = d[2];
      return { kind, extended: false, xpt: { matrix: d[1] >> 4, level: d[1] & 15, dest: ((m >> 4) & 7) * 128 + d[3], src: (m & 7) * 128 + d[4] } };
    }
    default: return { kind: "unknown", cmd: c };
  }
}
