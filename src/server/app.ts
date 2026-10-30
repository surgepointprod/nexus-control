import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fstatic from "@fastify/static";
import { WebSocketServer, WebSocket } from "ws";
import { Engine, Target } from "../engine/engine.js";
import { Store } from "../engine/store.js";
import { Swp08Driver } from "../swp08/driver.js";
import { Auth } from "./auth.js";

export interface AppConfig {
  routerHost: string; routerPort: number; sources: number; dests: number; levels: number;
  dbFile?: string; httpPort: number; user: string; password: string; webDist?: string; matrixModeSwap?: boolean; debugFrames?: boolean;
}

export async function buildApp(cfg: AppConfig) {
  const store = await Store.open(cfg.dbFile);
  const driver = new Swp08Driver({ host: cfg.routerHost, port: cfg.routerPort, levels: cfg.levels, matrixModeSwap: cfg.matrixModeSwap, debugFrames: cfg.debugFrames });
  const engine = new Engine(store, driver, { sources: cfg.sources, dests: cfg.dests, levels: cfg.levels });
  const auth = new Auth(store); auth.ensureUser(cfg.user, cfg.password);
  driver.on("state", (up) => engine.setRouterUp(up));
  driver.on("connected", (x) => engine.onConnected(x.level, x.dest, x.src));
  driver.on("dump", (l, f, s) => engine.onDump(l, f, s));

  const names = {
    sources: Array.from({ length: cfg.sources }, (_, i) => `SRC ${String(i + 1).padStart(3, "0")}`),
    dests: Array.from({ length: cfg.dests }, (_, i) => `DST ${String(i + 1).padStart(3, "0")}`),
  };

  const app = Fastify({ logger: false });
  const bearer = (h?: string) => (h?.startsWith("Bearer ") ? h.slice(7) : null);

  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url === "/api/login" || req.url === "/api/health") return;
    const user = auth.check(bearer(req.headers.authorization));
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    (req as any).user = user;
  });
  app.setErrorHandler((err: any, _req, reply) => { reply.code(err.statusCode ?? 400).send({ error: err.message }); });

  const parseTarget = (s: any): Target => {
    if (s && s.t === "v" && Number.isInteger(s.id)) return { t: "v", id: s.id };
    if (s && s.t === "p" && Number.isInteger(s.port)) return { t: "p", port: s.port };
    throw new Error("source must be {t:'p',port} or {t:'v',id}");
  };

  app.get("/api/health", async () => ({ ok: true, routerUp: engine.routerUp }));
  app.post("/api/login", async (req, reply) => {
    const { username, password } = (req.body ?? {}) as any;
    const token = auth.login(String(username ?? ""), String(password ?? ""));
    if (!token) return reply.code(401).send({ error: "bad credentials" });
    return { token };
  });
  app.post("/api/logout", async (req) => { auth.logout(bearer(req.headers.authorization)!); return { ok: true }; });
  app.get("/api/state", async () => ({ ...engine.snapshot(), names, driver: driver.stats }));
  app.get("/api/debug/frames", async () => ({ enabled: !!cfg.debugFrames, frames: driver.frameLog }));
  app.get("/api/log", async () => engine.recentLog());
  app.post("/api/take", async (req) => {
    const b = req.body as any;
    return engine.take(b.dest, parseTarget(b.source), b.levels, (req as any).user + (b.panel ? `@${b.panel}` : ""));
  });
  const checkName = (n: string) => { if (names.sources.some((s) => s.toLowerCase() === n.trim().toLowerCase())) throw new Error(`"${n}" is already a physical source name`); if (!n.trim()) throw new Error("name required"); };
  app.post("/api/vsources", async (req) => {
    const b = req.body as any; checkName(String(b.name ?? "")); const levels: Record<number, Target> = {};
    for (const [l, t] of Object.entries(b.levels ?? {})) levels[+l] = parseTarget(t);
    return engine.createVSource(String(b.name), levels, (req as any).user);
  });
  app.patch("/api/vsources/:id", async (req) => { checkName(String((req.body as any).name ?? "")); engine.renameVSource(+(req.params as any).id, String((req.body as any).name)); return { ok: true }; });
  app.delete("/api/vsources/:id", async (req) => { engine.deleteVSource(+(req.params as any).id, (req as any).user); return { ok: true }; });
  app.put("/api/vsources/:id/levels/:level", async (req) => {
    const p = req.params as any; const b = req.body as any;
    return engine.repoint(+p.id, +p.level, b?.target ? parseTarget(b.target) : null, (req as any).user);
  });
  app.delete("/api/subscriptions/:dest/:level", async (req) => { const p = req.params as any; engine.unsubscribe(+p.dest, +p.level, (req as any).user); return { ok: true }; });
  app.post("/api/divergence/:dest/:level", async (req) => {
    const p = req.params as any; engine.resolveDivergence(+p.dest, +p.level, (req.body as any)?.action === "release" ? "release" : "reassert", (req as any).user); return { ok: true };
  });
  app.put("/api/locks/:dest", async (req) => {
    const mode = (req.body as any)?.mode; engine.setLock(+(req.params as any).dest, mode === "lock" || mode === "protect" ? mode : null, (req as any).user); return { ok: true };
  });
  app.put("/api/policy", async (req) => { const p = (req.body as any)?.policy; if (!["flag", "follow", "reassert"].includes(p)) throw new Error("bad policy"); engine.setPolicy(p); return { ok: true }; });

  if (cfg.webDist && fs.existsSync(cfg.webDist)) {
    await app.register(fstatic, { root: path.resolve(cfg.webDist) });
    app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html")));
  }

  // WebSocket: /ws?token=... ; server pushes {type:'snapshot'} then {type:'event'} messages; snapshots re-sent (throttled) after changes.
  const wss = new WebSocketServer({ noServer: true });
  app.server.on("upgrade", (req, sock, head) => {
    const u = new URL(req.url ?? "", "http://x");
    if (u.pathname !== "/ws" || !auth.check(u.searchParams.get("token"))) { sock.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws) => { ws.send(JSON.stringify({ type: "snapshot", state: { ...engine.snapshot(), names } })); });
  });
  let snapTimer: NodeJS.Timeout | undefined;
  engine.on("change", (ev) => {
    const msg = JSON.stringify({ type: "event", event: ev });
    for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(msg);
    if (!snapTimer) snapTimer = setTimeout(() => {
      snapTimer = undefined;
      const s = JSON.stringify({ type: "snapshot", state: { ...engine.snapshot(), names } });
      for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s);
    }, 50);
  });

  return {
    app, engine, driver, store, auth,
    async start() { driver.start(); await app.listen({ port: cfg.httpPort, host: "127.0.0.1" }); return (app.server.address() as any).port as number; },
    async stop() { driver.stop(); for (const c of wss.clients) c.terminate(); await app.close(); store.flush(); },
  };
}
