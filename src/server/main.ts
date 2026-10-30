import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
// resolve paths from the repo, not the current directory (starting from another folder used to give a bare 404)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const e = process.env;
const a = await buildApp({
  routerHost: e.ROUTER_HOST ?? "127.0.0.1", routerPort: +(e.ROUTER_PORT ?? 8910),
  sources: +(e.SIM_SOURCES ?? 64), dests: +(e.SIM_DESTS ?? 64), levels: +(e.LEVELS ?? 17),
  dbFile: e.DB_FILE ?? path.join(root, "data/surge.db"), httpPort: +(e.PORT ?? 8787),
  user: e.SURGE_USER ?? "admin", password: e.SURGE_PASSWORD ?? "surge", webDist: path.join(root, "web/dist"), host: e.HOST ?? "localhost",
  matrixModeSwap: e.MATRIX_MODE_SWAP === "1", debugFrames: e.SWP08_DEBUG === "1",
  // first start only: built-in simulator unless a router host is given (USE_SIMULATOR=1/0 overrides)
  useSimulator: e.USE_SIMULATOR !== undefined ? e.USE_SIMULATOR === "1" : !e.ROUTER_HOST, simPort: +(e.SIM_PORT ?? 8910),
});
const port = await a.start();
const t = a.driver.target;
const h = e.HOST ?? "localhost";
console.log(`[server] Nexus Control on http://${h === "0.0.0.0" || h === "::" ? "<this-machine-ip>" : h}:${port}${h === "localhost" ? " (also http://127.0.0.1:" + port + ")" : ""}  (router ${t.host}:${t.port}${a.sim ? ", built-in simulator" : ""}; change it on Configuration → Router connection)`);
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { await a.stop(); process.exit(0); });
