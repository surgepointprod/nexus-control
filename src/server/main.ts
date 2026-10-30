import { buildApp } from "./app.js";
const e = process.env;
const a = await buildApp({
  routerHost: e.ROUTER_HOST ?? "127.0.0.1", routerPort: +(e.ROUTER_PORT ?? 8910),
  sources: +(e.SIM_SOURCES ?? 64), dests: +(e.SIM_DESTS ?? 64), levels: +(e.LEVELS ?? 17),
  dbFile: e.DB_FILE ?? "data/surge.db", httpPort: +(e.PORT ?? 8787),
  user: e.SURGE_USER ?? "admin", password: e.SURGE_PASSWORD ?? "surge", webDist: "web/dist",
  matrixModeSwap: e.MATRIX_MODE_SWAP === "1", debugFrames: e.SWP08_DEBUG === "1",
});
const port = await a.start();
console.log(`[server] Surge Router on http://127.0.0.1:${port}  (router ${e.ROUTER_HOST ?? "127.0.0.1"}:${e.ROUTER_PORT ?? 8910})`);
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { await a.stop(); process.exit(0); });
