import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fstatic from "@fastify/static";
import { WebSocketServer, WebSocket } from "ws";
import { Engine, Target, SCHEMA_VERSION } from "../engine/engine.js";
import { Store } from "../engine/store.js";
import { Swp08Driver } from "../swp08/driver.js";
import { UltrixSimulator } from "../sim/simulator.js";
import { Auth } from "./auth.js";
import { TslHub } from "../tsl/hub.js";
import { importCsv, importRows, applyRows, toCsv, Kind, subsToCsv, importSubs, importSubsCsv } from "../engine/csv.js";

export interface AppConfig {
  routerHost: string; routerPort: number; sources: number; dests: number; levels: number;
  /** sources/dests are only the initial router size for a new (or v1-migrated) database; afterwards it is set on the Configuration page */
  dbFile?: string; dumpWaitMs?: number; httpPort: number; user: string; password: string; webDist?: string; host?: string; matrixModeSwap?: boolean; debugFrames?: boolean;
  /** first-start default for "Use built-in simulator" (connection settings in the DB win afterwards) */
  useSimulator?: boolean; simPort?: number;
  /** WebSocket keep-alive interval (default 15000 ms) */
  wsPingMs?: number;
}
const VERSION: string = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export interface ConnSettings { host: string; port: number; matrixModeSwap: boolean; debugFrames: boolean; useSimulator: boolean }

export async function buildApp(cfg: AppConfig) {
  const store = await Store.open(cfg.dbFile);
  // connection settings: DB wins; env/config values are only first-start defaults
  const getSetting = (k: string) => store.all("SELECT value FROM setting WHERE key=?", [k])[0]?.value as string | undefined;
  let conn: ConnSettings = { host: cfg.routerHost, port: cfg.routerPort, matrixModeSwap: !!cfg.matrixModeSwap, debugFrames: !!cfg.debugFrames, useSimulator: !!cfg.useSimulator };
  const saved = getSetting("connection");
  if (saved) conn = { ...conn, ...JSON.parse(saved) }; else store.run("INSERT OR REPLACE INTO setting VALUES ('connection', ?)", [JSON.stringify(conn)]);
  let sim: UltrixSimulator | undefined; let simPort: number | undefined;
  const ensureSim = async (on: boolean) => {
    if (on && !sim) {
      sim = new UltrixSimulator({ sources: cfg.sources, dests: cfg.dests, levels: cfg.levels });
  for (const n of engine.notices) console.warn(`[migrate v5] ${n}`);
      simPort = await sim.listen(cfg.simPort ?? 8910).catch(() => sim!.listen(0));
      console.log(`[sim] built-in Ultrix simulator on 127.0.0.1:${simPort}`);
    } else if (!on && sim) { await sim.close(); sim = undefined; simPort = undefined; }
  };
  const target = () => (conn.useSimulator ? { ...conn, host: "127.0.0.1", port: simPort! } : conn);
  const driver = new Swp08Driver({ host: conn.host, port: conn.port, levels: cfg.levels, matrixModeSwap: conn.matrixModeSwap, debugFrames: conn.debugFrames, dumpWaitMs: cfg.dumpWaitMs });
  const engine = new Engine(store, driver, { sources: cfg.sources, dests: cfg.dests, levels: cfg.levels });
  const tsl = new TslHub(engine, store);
  const auth = new Auth(store); auth.ensureUser(cfg.user, cfg.password);
  driver.on("state", (up) => engine.setRouterUp(up));
  driver.on("status", () => engine.emit("change", { type: "connstatus" }));
  driver.on("connected", (x) => engine.onConnected(x.level, x.dest, x.src));
  driver.on("dump", (l, f, s) => engine.onDump(l, f, s));
  driver.setMatrix(engine.matrix);
  driver.on("resynced", () => engine.fillGaps().then((n) => n && engine.emit("change", { type: "resync", interrogated: n })));

  const app = Fastify({ logger: false });
  const bearer = (h?: string) => (h?.startsWith("Bearer ") ? h.slice(7) : null);

  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url === "/api/login" || req.url === "/api/health" || req.url === "/api/version") return;
    const user = auth.check(bearer(req.headers.authorization));
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    (req as any).user = user;
  });
  app.setErrorHandler((err: any, _req, reply) => { reply.code(err.statusCode ?? 400).send({ error: err.message }); });

  const parseTarget = (s: any): Target => {
    if (s && s.t === "v" && Number.isInteger(s.id)) return Number.isInteger(s.level) ? { t: "v", id: s.id, level: s.level } : { t: "v", id: s.id };
    if (s && s.t === "p" && Number.isInteger(s.port)) return { t: "p", port: s.port };
    throw new Error("source must be {t:'p',port} or {t:'v',id}");
  };

  app.get("/api/health", async () => ({ ok: true, routerUp: engine.routerUp }));
  /** For clients (Companion) to check compatibility before logging in. `api` bumps on breaking changes. */
  app.get("/api/version", async () => ({ name: "Nexus Control", version: VERSION, api: 1, schema: SCHEMA_VERSION, features: ["apiTokens", "routes", "panelLocks", "wsPing", "tsl", "umd"] }));
  // named, revocable API tokens (Configuration → API tokens); the secret is shown once on create
  app.get("/api/tokens", async () => auth.listApiTokens());
  app.post("/api/tokens", async (req) => { const t = auth.createApiToken(String((req.body as any)?.name ?? ""), user(req).split(":")[0]); engine.log(user(req), "token.create", { name: t.name }); return t; });
  app.delete("/api/tokens/:id", async (req) => { auth.revokeApiToken(id(req)); engine.log(user(req), "token.revoke", { id: id(req) }); for (const c of wss.clients) if (!auth.check((c as any).token)) c.close(4001, "token revoked"); return { ok: true }; });
  app.post("/api/login", async (req, reply) => {
    const { username, password } = (req.body ?? {}) as any;
    const token = auth.login(String(username ?? ""), String(password ?? ""));
    if (!token) return reply.code(401).send({ error: "bad credentials" });
    return { token };
  });
  app.post("/api/logout", async (req) => { auth.logout(bearer(req.headers.authorization)!); return { ok: true }; });
  app.get("/api/state", async () => (fullState()));
  app.get("/api/debug/frames", async () => ({ enabled: conn.debugFrames, frames: driver.frameLog }));
  const fullState = () => ({ ...engine.snapshot(), ...tsl.snapshot(), driver: driver.stats, connection: connStatus() });
  const connStatus = () => ({ settings: conn, connected: driver.up, target: { host: driver.target.host, port: driver.target.port }, simulator: sim ? { port: simPort } : null, ...driver.status });
  app.get("/api/config/connection", async () => connStatus());
  app.put("/api/config/connection", async (req) => {
    const b = (req.body ?? {}) as any;
    const n: ConnSettings = {
      host: String(b.host ?? conn.host).trim(), port: b.port === undefined || b.port === "" ? 8910 : Number(b.port),
      matrixModeSwap: b.matrixModeSwap === undefined ? conn.matrixModeSwap : !!b.matrixModeSwap,
      debugFrames: b.debugFrames === undefined ? conn.debugFrames : !!b.debugFrames,
      useSimulator: b.useSimulator === undefined ? conn.useSimulator : !!b.useSimulator,
    };
    if (!n.useSimulator && !/^[A-Za-z0-9.\-:\[\]]+$/.test(n.host)) throw new Error("host must be an IP address or hostname");
    if (!Number.isInteger(n.port) || n.port < 1 || n.port > 65535) throw new Error("port must be 1–65535");
    conn = n; store.run("INSERT OR REPLACE INTO setting VALUES ('connection', ?)", [JSON.stringify(conn)]);
    await ensureSim(conn.useSimulator);
    driver.reconfigure(target());
    engine.emit("change", { type: "connection", host: driver.target.host, port: driver.target.port });
    return connStatus();
  });
  app.get("/api/log", async () => engine.recentLog());
  // TSL tally / UMD
  app.get("/api/tsl/devices", async () => ({ devices: [...tsl.devices.values()], status: tsl.status() }));
  app.post("/api/tsl/devices", async (req) => tsl.create(req.body ?? {}, user(req)));
  app.put("/api/tsl/devices/:id", async (req) => tsl.update(id(req), req.body ?? {}, user(req)));
  app.delete("/api/tsl/devices/:id", async (req) => { tsl.remove(id(req), user(req)); return { ok: true }; });
  app.get("/api/tsl/devices/:id/seen", async (req) => tsl.seen(id(req)));
  app.get("/api/tsl/devices/:id/out", async (req) => tsl.outStatus(id(req)));
  app.post("/api/tsl/devices/:id/resend", async (req) => tsl.resend(id(req)));
  app.get("/api/tsl/log", async () => tsl.log());
  app.delete("/api/tsl/log", async () => { tsl.clearLog(); return { ok: true }; });
  app.post("/api/tsl/monitors", async (req) => { const b = (req.body ?? {}) as any; return tsl.addMonitor(b.transport === "tcp" ? "tcp" : "udp", Number(b.port)); });
  app.delete("/api/tsl/monitors/:transport/:port", async (req) => { const p = req.params as any; return tsl.removeMonitor(p.transport === "tcp" ? "tcp" : "udp", Number(p.port)); });
  app.get("/api/tally", async () => tsl.snapshot());
  app.put("/api/tally/override/:id", async (req) => { const s = (req.body as any)?.state; if (!["pgm", "pvw", "both", "off", null].includes(s)) throw new Error("state must be pgm, pvw, both, off or null"); tsl.setOverride(id(req), s, user(req)); return tsl.snapshot(); });
  app.delete("/api/tally/override", async (req) => { tsl.clearOverrides(user(req)); return tsl.snapshot(); });
  const user = (req: any) => req.user as string;
  const id = (req: any) => +(req.params as any).id;
  app.post("/api/take", async (req) => {
    const b = req.body as any;
    if (Number.isInteger(b?.bus) && Number.isInteger(b?.vsource)) return engine.routeToSubscription(b.bus, b.vsource, b.levels, user(req) + (b.panel ? `@${b.panel}` : ""));
    if (!Number.isInteger(b?.vdest) || !Number.isInteger(b?.vsource)) throw new Error("body must be {vdest | bus, vsource, levels?}");
    return engine.takeV(b.vdest, b.vsource, b.levels, user(req) + (b.panel ? `@${b.panel}` : ""));
  });
  // virtual sources: levels map to {t:'p',port} (physical, 0-based) or {t:'v',id} (follows another virtual source)
  app.post("/api/vsources", async (req) => {
    const b = req.body as any; const levels: Record<number, Target> = {};
    if (!String(b.name ?? "").trim()) throw new Error("name required");
    for (const [l, t] of Object.entries(b.levels ?? {})) levels[+l] = parseTarget(t);
    if (b.kind === "bus") return engine.createSubscription(String(b.name).trim(), { description: b.description, carries: b.carries }, user(req));
    return engine.createVSource(String(b.name).trim(), levels, user(req), b.kind === "virtual" ? "virtual" : b.kind === "source" ? "source" : undefined);
  });
  app.patch("/api/vsources/:id", async (req) => {
    const b = req.body as any;
    if (b.description !== undefined || b.carries !== undefined) engine.updateSubscription(id(req), { description: b.description, carries: b.carries }, user(req));
    if (b.umd !== undefined) engine.setUmd(id(req), String(b.umd ?? ""), user(req));
    if (b.name === undefined) return { ok: true };
    const n = String(b.name ?? "").trim(); if (!n) throw new Error("name required");
    if ([...engine.vsources.values()].some((v) => v.id !== id(req) && v.name.toLowerCase() === n.toLowerCase())) throw new Error(`name "${n}" exists`);
    engine.renameVSource(id(req), n); return { ok: true };
  });
  app.get("/api/vsources/:id/usage", async (req) => engine.usage(id(req)));
  app.delete("/api/vsources/:id", async (req, reply) => {
    try { engine.deleteVSource(id(req), user(req), (req.query as any)?.force === "1"); return { ok: true }; }
    catch (e: any) { if (e.inUse) { reply.code(409); return { error: e.message, inUse: e.inUse }; } throw e; }
  });
  app.put("/api/vsources/:id/levels/:level", async (req) => {
    const p = req.params as any; const b = req.body as any;
    return engine.repoint(+p.id, +p.level, b?.target ? parseTarget(b.target) : null, user(req));
  });
  // virtual destinations: levels map to physical destination numbers (0-based)
  app.post("/api/vdests", async (req) => {
    const b = req.body as any; const levels: Record<number, number> = {};
    for (const [l, d] of Object.entries(b.levels ?? {})) levels[+l] = Number(d);
    return engine.createVDest(String(b.name ?? ""), levels, user(req));
  });
  app.patch("/api/vdests/:id", async (req) => { engine.renameVDest(id(req), String((req.body as any).name ?? "")); return { ok: true }; });
  app.delete("/api/vdests/:id", async (req) => { engine.deleteVDest(id(req), user(req)); return { ok: true }; });
  app.put("/api/vdests/:id/levels/:level", async (req) => {
    const p = req.params as any; const d = (req.body as any)?.dest;
    engine.setVDestLevel(+p.id, +p.level, d === null || d === undefined ? null : Number(d), user(req)); return { ok: true };
  });
  // configuration: router size, CSV, bulk
  const kind = (req: any): Kind | "subs" => { const k = (req.params as any).kind; if (k !== "sources" && k !== "dests" && k !== "virtuals" && k !== "subs") throw new Error("kind must be sources|dests|virtuals|subs"); return k; };
  app.get("/api/config/size", async () => ({ ...engine.size, matrix: engine.matrix }));
  app.put("/api/config/size", async (req) => {
    const b = req.body as any; engine.setSize({ sources: +b.sources, dests: +b.dests, matrix: b.matrix === undefined ? undefined : +b.matrix }, user(req));
    driver.setMatrix(engine.matrix); if (driver.up) driver.resync().catch(() => {});
    return { ok: true };
  });
  app.post("/api/resync", async () => { driver.resync().catch(() => {}); return { ok: true }; });
  app.get("/api/config/:kind/csv", async (req, reply) => {
    const k = kind(req);
    reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="surge-${k}.csv"`);
    return k === "subs" ? subsToCsv(engine) : toCsv(engine, k);
  });
  app.post("/api/config/:kind/import", async (req, reply) => {
    const b = req.body as any, k = kind(req); const r = k === "subs" ? importSubsCsv(engine, String(b?.csv ?? ""), { replace: !!b?.replace, actor: user(req) }) : importCsv(engine, k, String(b?.csv ?? ""), { replace: !!b?.replace, actor: user(req) });
    if (!r.ok) reply.code(400); return r;
  });
  app.post("/api/config/:kind/bulk", async (req, reply) => {
    const b = req.body as any, k = kind(req); const r = k === "subs" ? importSubs(engine, b?.rows ?? [], { actor: user(req) }) : applyRows(engine, k, b?.rows ?? [], { replace: false, actor: user(req) });
    if (!r.ok) reply.code(400); return r;
  });
  /** Create 1:1 virtual entries (e.g. "SRC 001" → source 1 on every level) for physical ports not already used. */
  app.post("/api/config/:kind/generate", async (req) => {
    const k = kind(req), b = (req.body ?? {}) as any; if (k === "virtuals" || k === "subs") throw new Error("generate 1:1 applies to sources and destinations");
    const n = Math.min(+(b.count ?? (k === "dests" ? engine.size.dests : engine.size.sources)), k === "dests" ? engine.size.dests : engine.size.sources);
    const prefix = String(b.prefix ?? (k === "dests" ? "DST" : "SRC")); const pad = String(n).length < 3 ? 3 : String(n).length;
    const rows = []; const have = new Set([...(k === "dests" ? engine.vdests : engine.vsources).values()].map((v) => v.name.toLowerCase()));
    for (let i = 0; i < n; i++) { const name = `${prefix} ${String(i + 1).padStart(pad, "0")}`; if (!have.has(name.toLowerCase())) rows.push({ name, levels: Object.fromEntries(engine.levels.map((_, l) => [l, String(i + 1)])) }); }
    return importRows(engine, k, rows, { actor: user(req) });
  });
  // a destination level following a source ("follow"); /api/subscriptions/… is the old name, kept for compatibility
  for (const p of ["/api/follows/:dest/:level", "/api/subscriptions/:dest/:level"]) app.delete(p, async (req) => { const p = req.params as any; engine.unsubscribe(+p.dest, +p.level, (req as any).user); return { ok: true }; });
  app.post("/api/divergence/:dest/:level", async (req) => {
    const p = req.params as any; engine.resolveDivergence(+p.dest, +p.level, (req.body as any)?.action === "release" ? "release" : "reassert", (req as any).user); return { ok: true };
  });
  app.put("/api/locks/:dest", async (req) => {
    // owner = "<user>" or "<user>@<panel>" (e.g. a Companion deck) so the UI/log shows who holds it; protect lets that same owner keep routing
    const b = req.body as any; const owner = (req as any).user + (b?.panel ? `@${String(b.panel).slice(0, 40)}` : "");
    engine.setLock(+(req.params as any).dest, b?.mode === "lock" || b?.mode === "protect" ? b.mode : null, owner); return { ok: true };
  });
  app.put("/api/policy", async (req) => { const p = (req.body as any)?.policy; if (!["flag", "follow", "reassert"].includes(p)) throw new Error("bad policy"); engine.setPolicy(p); return { ok: true }; });

  if (cfg.webDist && !fs.existsSync(path.join(cfg.webDist, "index.html"))) {
    // UI not built: say so instead of a bare 404
    app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "not found" })
      : reply.code(503).type("text/html").send(`<h2>Nexus Control: web UI not built</h2><p>No <code>${path.resolve(cfg.webDist!)}/index.html</code>. Run <code>npm start</code> (or <code>npm run build:web</code>) inside the surge-router folder.</p>`)));
  } else if (cfg.webDist) {
    // index.html must never be cached (assets are content-hashed, so they can be)
    await app.register(fstatic, { root: path.resolve(cfg.webDist) });
    app.addHook("onSend", async (_req, reply, payload) => { if (String(reply.getHeader("content-type") ?? "").startsWith("text/html")) reply.header("cache-control", "no-cache, no-store, must-revalidate"); return payload; });
    app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "not found" })
      : reply.header("Cache-Control", "no-cache, no-store, must-revalidate").sendFile("index.html")));
  }

  // WebSocket: /ws?token=... ; server pushes {type:'snapshot'} then {type:'event'} messages; snapshots re-sent (throttled) after changes.
  const wss = new WebSocketServer({ noServer: true });
  app.server.on("upgrade", (req, sock, head) => {
    const u = new URL(req.url ?? "", "http://x");
    if (u.pathname !== "/ws" || !auth.check(u.searchParams.get("token"))) { sock.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws: any) => {
      ws.token = u.searchParams.get("token"); ws.alive = true;
      ws.on("pong", () => { ws.alive = true; });
      ws.on("message", (m: any) => { try { if (JSON.parse(String(m)).type === "ping") ws.send(JSON.stringify({ type: "pong", ts: Date.now() })); } catch { /* ignore */ } });
      ws.send(JSON.stringify({ type: "snapshot", state: fullState() }));
    });
  });
  // keep-alive: protocol ping every WS_PING_MS; a client that misses one is dropped (it reconnects and gets a fresh snapshot)
  const pinger = setInterval(() => { for (const c of wss.clients as Set<any>) { if (!c.alive) { c.terminate(); continue; } c.alive = false; try { c.ping(); } catch { /* closed */ } } }, cfg.wsPingMs ?? 15000);
  pinger.unref();
  let snapTimer: NodeJS.Timeout | undefined;
  engine.on("change", (ev) => {
    const msg = JSON.stringify({ type: "event", event: ev });
    for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(msg);
    if (!snapTimer) snapTimer = setTimeout(() => {
      snapTimer = undefined;
      const s = JSON.stringify({ type: "snapshot", state: fullState() });
      for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s);
    }, 50);
  });

  return {
    app, engine, driver, store, auth, get sim() { return sim; },
    tsl,
    async start() { tsl.start(); await ensureSim(conn.useSimulator); driver.reconfigure(target()); await app.listen({ port: cfg.httpPort, host: cfg.host ?? "127.0.0.1" }); return (app.server.address() as any).port as number; },
    async stop() { await tsl.stop(); clearInterval(pinger); driver.stop(); await ensureSim(false); for (const c of wss.clients) c.terminate(); await app.close(); store.flush(); },
  };
}
