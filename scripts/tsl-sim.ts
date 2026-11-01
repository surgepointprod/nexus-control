// TSL simulator CLI.
//   switcher: npx tsx scripts/tsl-sim.ts switcher --proto 5.0 --transport udp --host 127.0.0.1 --port 4492 --pgm 1 --pvw 2
//   display:  npx tsx scripts/tsl-sim.ts display --proto 5.0 --transport udp --port 4492
import { TslDisplaySim, TslSwitcherSim } from "../src/tsl/sim.js";
const a = process.argv.slice(2); const mode = a[0];
const opt = (k: string, d: string) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : d; };
const protocol = opt("proto", "5.0") === "3.1" ? "3.1" : "5.0", transport = opt("transport", "udp") === "tcp" ? "tcp" : "udp";
const port = +opt("port", protocol === "3.1" ? (transport === "udp" ? "4490" : "5727") : transport === "udp" ? "4492" : "5729");
if (mode === "display") {
  const d = new TslDisplaySim({ protocol, transport, port });
  d.listen().then((p) => console.log(`[tsl-sim] display listening ${transport.toUpperCase()} ${p} (TSL ${protocol})`));
  setInterval(() => { console.clear(); console.log(`TSL ${protocol} display — ${d.packets} packets`); for (const [k, s] of [...d.state].sort((x, y) => x[0] - y[0])) console.log(String(k).padStart(5), s.pgm ? "PGM" : "   ", s.pvw ? "PVW" : "   ", s.text); }, 500);
} else if (mode === "switcher") {
  const s = new TslSwitcherSim({ protocol, transport, host: opt("host", "127.0.0.1"), port, pgmBit: +opt("pgm", "1"), pvwBit: +opt("pvw", "2") });
  s.open().then(() => {
    console.log("[tsl-sim] switcher: type '<addr> pgm|pvw|both|off' then Enter");
    const st = new Map<number, { pgm: boolean; pvw: boolean }>();
    const all = () => s.send([...st].map(([addr, v]) => ({ addr, ...v })));
    setInterval(all, 5000);
    process.stdin.on("data", (b) => { const [x, y] = String(b).trim().split(/\s+/); const addr = +x; if (!Number.isInteger(addr)) return; st.set(addr, { pgm: y === "pgm" || y === "both", pvw: y === "pvw" || y === "both" }); all(); });
  });
} else { console.log("usage: tsl-sim.ts switcher|display [--proto 3.1|5.0] [--transport udp|tcp] [--host h] [--port n] [--pgm bit --pvw bit]"); process.exit(1); }
