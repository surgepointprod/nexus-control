import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { UltrixSimulator } from "../src/sim/simulator.js";
import { buildApp } from "../src/server/app.js";

/** sources/dests size the simulated Ultrix; appSize is the initial router size the app is configured with (defaults to the same). */
export async function startStack(opts: { sources?: number; dests?: number; appSize?: { sources: number; dests: number }; dumpMode?: "ext" | "std" | "none"; dbFile?: string; httpPort?: number } = {}) {
  const simSources = opts.sources ?? 64, simDests = opts.dests ?? 64;
  const { sources, dests } = opts.appSize ?? { sources: simSources, dests: simDests };
  const sim = new UltrixSimulator({ sources: simSources, dests: simDests, levels: 17, dumpMode: opts.dumpMode }); const simPort = await sim.listen(0);
  const dbFile = opts.dbFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surge-")), "surge.db");
  const mk = () => buildApp({ routerHost: "127.0.0.1", routerPort: simPort, sources, dests, levels: 17, dbFile, httpPort: opts.httpPort ?? 0, user: "admin", password: "surge", webDist: "web/dist", dumpWaitMs: 300, host: "localhost" });
  let a = await mk(); let port = await a.start();
  const base = () => `http://127.0.0.1:${port}`;
  let token = "";
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base() + p, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const txt = await r.text(); let j: any; try { j = JSON.parse(txt); } catch { j = txt; }
    if (!r.ok) throw Object.assign(new Error(j.error ?? j.errors?.join("; ")), { status: r.status, body: j }); return j;
  };
  const login = async () => { token = (await call("POST", "/api/login", { username: "admin", password: "surge" })).token; return token; };
  return {
    sim, get app() { return a; }, base, call, login, get token() { return token; }, dbFile,
    async restart() { await a.stop(); a = await mk(); port = await a.start(); },
    async stop() { await a.stop(); await sim.close(); },
  };
}
export const waitFor = async (fn: () => boolean | Promise<boolean>, ms = 4000, what = "condition") => {
  const t = Date.now(); while (!(await fn())) { if (Date.now() - t > ms) throw new Error("timeout waiting for " + what); await new Promise((r) => setTimeout(r, 20)); }
};
