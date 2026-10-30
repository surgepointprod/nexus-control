import { UltrixSimulator } from "./simulator.js";
const sources = +(process.env.SIM_SOURCES ?? 64), dests = +(process.env.SIM_DESTS ?? 64), port = +(process.env.SIM_PORT ?? 8910);
const sim = new UltrixSimulator({ sources, dests, levels: 17 });
sim.listen(port).then((p) => console.log(`[sim] Ultrix simulator ${sources}x${dests}, 17 levels, SW-P-08 on 127.0.0.1:${p}`));
// optional chaos: random external routes to exercise divergence flagging
const chaos = +(process.env.SIM_CHAOS_MS ?? 0);
if (chaos > 0) setInterval(() => sim.externalRoute(Math.floor(Math.random() * 17), Math.floor(Math.random() * dests), Math.floor(Math.random() * sources)), chaos);
