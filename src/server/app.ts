import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fstatic from "@fastify/static";
import { WebSocketServer, WebSocket } from "ws";
import { Target, SCHEMA_VERSION } from "../engine/engine.js";
import { Store } from "../engine/store.js";
import { Auth } from "./auth.js";
import { TslHub } from "../tsl/hub.js";
import type { AtemLike } from "../atem/device.js";
import { RouterManager, DEFAULT_ROUTER } from "../routers/manager.js";
import { UltrixRouter } from "../routers/ultrix.js";
import { VideohubRouter, AtemRouter } from "../routers/bmd.js";
import type { RouterRt } from "../routers/types.js";
import { summarize, applyEdits, extractSections, routesToEdits } from "../atem/xml.js";
import { importCsv, applyRows, toCsv, Kind, subsToCsv, importSubs, importSubsCsv } from "../engine/csv.js";

export interface AppConfig {
  routerHost: string; routerPort: number; sources: number; dests: number; levels: number;
  /** sources/dests are only the initial router size for a new (or v1-migrated) database; afterwards it is set on the Configuration page */
  dbFile?: string; dumpWaitMs?: number; httpPort: number; user: string; password: string; webDist?: string; host?: string; matrixModeSwap?: boolean; debugFrames?: boolean;
  /** first-start default for "Use built-in simulator" (connection settings in the DB win afterwards) */
  useSimulator?: boolean; simPort?: number;
  /** WebSocket keep-alive interval (default 15000 ms) */
  wsPingMs?: number;
  /** ATEM connection factory (tests inject a fake; default = atem-connection) */
  atemFactory?: () => AtemLike;
  /** system-route reassert limits (tests): at most `max` per route per `windowMs`, first check `delayMs` after a change */
  reassert?: { max?: number; windowMs?: number; delayMs?: number };
  /** Videohub driver timing (tests) */
  videohub?: { reconnectMinMs?: number; pingMs?: number; ackTimeoutMs?: number };
}
const VERSION: string = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export type { ConnSettings } from "../routers/ultrix.js";

export async function buildApp(cfg: AppConfig) {
  const store = await Store.open(cfg.dbFile);
  let logTo: (a: string, act: string, d: unknown) => void = () => {};
  const routers = new RouterManager(store, {
    ultrix: { host: cfg.routerHost, port: cfg.routerPort, sources: cfg.sources, dests: cfg.dests, levels: cfg.levels, matrixModeSwap: cfg.matrixModeSwap, debugFrames: cfg.debugFrames, useSimulator: cfg.useSimulator, simPort: cfg.simPort, dumpWaitMs: cfg.dumpWaitMs },
    bmd: { atemFactory: cfg.atemFactory, videohub: cfg.videohub },
    log: (a, act, d) => logTo(a, act, d), reassert: cfg.reassert,
  });
  const ultrix = routers.default; const engine = ultrix.engine; const driver = ultrix.driver;
  logTo = (a, act, d) => engine.log(a, act, d);
  const tsl = new TslHub(routers.tallySystem(), store);
  const auth = new Auth(store); auth.ensureUser(cfg.user, cfg.password);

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
  const user = (req: any) => req.user as string;
  const id = (req: any) => +(req.params as any).id;
  const num = (v: any, what: string) => { const n = Number(v); if (v === undefined || v === null || v === "" || !Number.isInteger(n)) throw new Error(`${what} must be a whole number`); return n; };

  app.get("/api/health", async () => ({ ok: true, routerUp: engine.routerUp }));
  /** For clients (Companion) to check compatibility before logging in. `api` bumps on breaking changes. */
  app.get("/api/version", async () => ({ name: "Nexus Control", version: VERSION, api: 1, schema: SCHEMA_VERSION, features: ["apiTokens", "routes", "panelLocks", "wsPing", "tsl", "umd", "routers", "videohub", "atem", "atemAudioRouting", "atemAudioMacro", "atemXmlMapping", "tieLines", "systemTake", "tallyAllRouters", "reassertSetting", "atemTally", "tallyPerMe"] }));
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
  app.get("/api/debug/frames", async () => ({ enabled: ultrix.conn.debugFrames, frames: driver.frameLog }));
  // top level = the default router (v0.11 shape, what Companion reads); every router (incl. the default) is also under routerStates
  const fullState = () => {
    const r = routers.snapshot();
    return { ...engine.snapshot(), ...ultrix.extra(), ...routers.flowState(DEFAULT_ROUTER), ...tsl.snapshot(), ...r,
      routerStates: Object.fromEntries(Object.entries(r.routerStates).map(([k, v]) => [k, { ...v, ...tsl.tallyOf(+k) }])) };
  };

  // ---------- routers ----------
  app.get("/api/routers", async () => routers.snapshot().routers);
  app.post("/api/routers", async (req) => routers.create(req.body ?? {}, user(req)));
  app.put("/api/routers/:id", async (req) => routers.update(id(req), req.body ?? {}, user(req)));
  app.delete("/api/routers/:id", async (req) => { await routers.remove(id(req), user(req)); return { ok: true }; });
  app.post("/api/routers/:id/reconnect", async (req) => { const r = routers.get(id(req)); await r.stop(); await r.start(); return { ok: true }; });
  app.get("/api/ties", async () => routers.ties);
  app.post("/api/ties", async (req) => routers.createTie(req.body ?? {}, user(req)));
  app.put("/api/ties/:id", async (req) => routers.updateTie(id(req), req.body ?? {}, user(req)));
  app.delete("/api/ties/:id", async (req) => { routers.deleteTie(id(req), user(req)); return { ok: true }; });

  /** Register a routing endpoint for the default router (/api/…) and for any router (/api/routers/:rid/…). */
  type H = (req: any, rt: RouterRt, reply: any) => Promise<unknown>;
  const rr = (method: "get" | "post" | "put" | "patch" | "delete", path: string, h: H, opts: any = {}) => {
    app[method](`/api${path}`, opts, async (req: any, reply: any) => h(req, routers.default, reply));
    app[method](`/api/routers/:rid${path}`, opts, async (req: any, reply: any) => h(req, routers.get(num((req.params as any).rid, "router")), reply));
  };
  const actorOf = (req: any) => user(req) + ((req.body as any)?.panel ? `@${(req.body as any).panel}` : "");
  app.get("/api/routers/:rid/state", async (req) => routers.snapshotOf(routers.get(num((req.params as any).rid, "router"))));
  rr("get", "/config/connection", async (_req, rt) => rt instanceof UltrixRouter ? rt.connStatus() : { ...rt.status(), ...(rt.extra() as any).device });
  rr("put", "/config/connection", async (req, rt) => {
    if (rt instanceof UltrixRouter) { await rt.configure(req.body ?? {}); return rt.connStatus(); }
    await routers.update(rt.row.id, req.body ?? {}, user(req)); return { ...rt.status(), ...(rt.extra() as any).device };
  });
  rr("get", "/log", async (_req, rt) => rt.engine.recentLog());
  rr("post", "/take", async (req, rt) => {
    const b = req.body as any; const e = rt.engine;
    if (Number.isInteger(b?.srcRouter) && b.srcRouter !== rt.row.id) {
      if (!Number.isInteger(b?.vdest) || !Number.isInteger(b?.vsource)) throw new Error("body must be {vdest, vsource, srcRouter, levels?}");
      return routers.systemTake({ router: rt.row.id, vdest: b.vdest, srcRouter: b.srcRouter, vsource: b.vsource, levels: b.levels }, actorOf(req));
    }
    if (Number.isInteger(b?.bus) && Number.isInteger(b?.vsource)) return e.routeToSubscription(b.bus, b.vsource, b.levels, actorOf(req));
    if (!Number.isInteger(b?.vdest) || !Number.isInteger(b?.vsource)) throw new Error("body must be {vdest | bus, vsource, levels?}");
    return e.takeV(b.vdest, b.vsource, b.levels, actorOf(req));
  });
  // virtual sources: levels map to {t:'p',port} (physical, 0-based) or {t:'v',id} (follows another virtual source)
  rr("post", "/vsources", async (req, rt) => {
    const b = req.body as any; const levels: Record<number, Target> = {}; const e = rt.engine;
    if (!String(b.name ?? "").trim()) throw new Error("name required");
    for (const [l, t] of Object.entries(b.levels ?? {})) levels[+l] = parseTarget(t);
    if (b.kind === "bus") return e.createSubscription(String(b.name).trim(), { description: b.description, carries: b.carries }, user(req));
    return e.createVSource(String(b.name).trim(), levels, user(req), b.kind === "virtual" ? "virtual" : b.kind === "source" ? "source" : undefined);
  });
  rr("patch", "/vsources/:id", async (req, rt) => {
    const b = req.body as any; const e = rt.engine;
    if (b.description !== undefined || b.carries !== undefined) e.updateSubscription(id(req), { description: b.description, carries: b.carries }, user(req));
    if (b.umd !== undefined) e.setUmd(id(req), String(b.umd ?? ""), user(req));
    if (b.name === undefined) return { ok: true };
    const n = String(b.name ?? "").trim(); if (!n) throw new Error("name required");
    if ([...e.vsources.values()].some((v) => v.id !== id(req) && v.name.toLowerCase() === n.toLowerCase())) throw new Error(`name "${n}" exists`);
    e.renameVSource(id(req), n); return { ok: true };
  });
  rr("get", "/vsources/:id/usage", async (req, rt) => rt.engine.usage(id(req)));
  rr("delete", "/vsources/:id", async (req, rt, reply) => {
    try { rt.engine.deleteVSource(id(req), user(req), (req.query as any)?.force === "1"); return { ok: true }; }
    catch (e: any) { if (e.inUse) { reply.code(409); return { error: e.message, inUse: e.inUse }; } throw e; }
  });
  rr("put", "/vsources/:id/levels/:level", async (req, rt) => {
    const p = req.params as any; const b = req.body as any;
    return rt.engine.repoint(+p.id, +p.level, b?.target ? parseTarget(b.target) : null, user(req));
  });
  // virtual destinations: levels map to physical destination numbers (0-based)
  rr("post", "/vdests", async (req, rt) => {
    const b = req.body as any; const levels: Record<number, number> = {};
    for (const [l, d] of Object.entries(b.levels ?? {})) levels[+l] = Number(d);
    return rt.engine.createVDest(String(b.name ?? ""), levels, user(req));
  });
  rr("patch", "/vdests/:id", async (req, rt) => { rt.engine.renameVDest(id(req), String((req.body as any).name ?? "")); return { ok: true }; });
  rr("delete", "/vdests/:id", async (req, rt) => { rt.engine.deleteVDest(id(req), user(req)); return { ok: true }; });
  rr("put", "/vdests/:id/levels/:level", async (req, rt) => {
    const p = req.params as any; const d = (req.body as any)?.dest;
    rt.engine.setVDestLevel(+p.id, +p.level, d === null || d === undefined ? null : Number(d), user(req)); return { ok: true };
  });
  // configuration: router size, CSV, bulk
  const kind = (req: any): Kind | "subs" => { const k = (req.params as any).kind; if (k !== "sources" && k !== "dests" && k !== "virtuals" && k !== "subs") throw new Error("kind must be sources|dests|virtuals|subs"); return k; };
  rr("get", "/config/size", async (_req, rt) => ({ ...rt.engine.size, matrix: rt.engine.matrix }));
  rr("put", "/config/size", async (req, rt) => {
    const b = req.body as any; rt.engine.setSize({ sources: +b.sources, dests: +b.dests, matrix: b.matrix === undefined ? undefined : +b.matrix }, user(req));
    if (rt instanceof UltrixRouter) rt.afterResize();
    return { ok: true };
  });
  rr("post", "/resync", async (_req, rt) => { rt.resync().catch(() => {}); return { ok: true }; });
  rr("get", "/config/:kind/csv", async (req, rt, reply) => {
    const k = kind(req);
    reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="surge-${rt.row.id === DEFAULT_ROUTER ? "" : `${rt.row.name.replace(/[^\w-]+/g, "_")}-`}${k}.csv"`);
    return k === "subs" ? subsToCsv(rt.engine) : toCsv(rt.engine, k);
  });
  rr("post", "/config/:kind/import", async (req, rt, reply) => {
    const b = req.body as any, k = kind(req); const r = k === "subs" ? importSubsCsv(rt.engine, String(b?.csv ?? ""), { replace: !!b?.replace, actor: user(req) }) : importCsv(rt.engine, k, String(b?.csv ?? ""), { replace: !!b?.replace, actor: user(req) });
    if (!r.ok) reply.code(400); return r;
  });
  rr("post", "/config/:kind/bulk", async (req, rt, reply) => {
    const b = req.body as any, k = kind(req); const r = k === "subs" ? importSubs(rt.engine, b?.rows ?? [], { actor: user(req) }) : applyRows(rt.engine, k, b?.rows ?? [], { replace: false, actor: user(req) });
    if (!r.ok) reply.code(400); return r;
  });
  /** Ultrix: 1:1 entries ("SRC 001" → source 1 on every level). Videohub / ATEM: names from the device. */
  rr("post", "/config/:kind/generate", async (req, rt, reply) => {
    const k = kind(req), b = (req.body ?? {}) as any; if (k === "virtuals" || k === "subs") throw new Error("generate applies to sources and destinations");
    const r = routers.generate(rt.row.id, k, user(req), { count: b.count, prefix: b.prefix }); if (!r.ok) reply.code(400); return r;
  });
  // a destination level following a source ("follow"); /api/subscriptions/… is the old name, kept for compatibility
  for (const p of ["/follows/:dest/:level", "/subscriptions/:dest/:level"]) rr("delete", p, async (req, rt) => { const p = req.params as any; rt.engine.unsubscribe(+p.dest, +p.level, user(req)); return { ok: true }; });
  rr("post", "/divergence/:dest/:level", async (req, rt) => {
    const p = req.params as any; rt.engine.resolveDivergence(+p.dest, +p.level, (req.body as any)?.action === "release" ? "release" : "reassert", user(req)); return { ok: true };
  });
  rr("put", "/locks/:dest", async (req, rt) => {
    // owner = "<user>" or "<user>@<panel>" (e.g. a Companion deck) so the UI/log shows who holds it; protect lets that same owner keep routing
    const b = req.body as any; const owner = user(req) + (b?.panel ? `@${String(b.panel).slice(0, 40)}` : "");
    rt.engine.setLock(+(req.params as any).dest, b?.mode === "lock" || b?.mode === "protect" ? b.mode : null, owner); return { ok: true };
  });
  rr("put", "/policy", async (req, rt) => { const p = (req.body as any)?.policy; if (!["flag", "follow", "reassert"].includes(p)) throw new Error("bad policy"); rt.engine.setPolicy(p); return { ok: true }; });

  // TSL tally / UMD (the default router)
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
  rr("put", "/tally/override/:id", async (req, rt) => { const s = (req.body as any)?.state; if (!["pgm", "pvw", "both", "off", null].includes(s)) throw new Error("state must be pgm, pvw, both, off or null"); tsl.setOverride(id(req), s, user(req), rt.row.id); return tsl.snapshot(); });
  // system settings
  app.get("/api/settings", async () => routers.settings());
  app.put("/api/settings", async (req) => routers.setSettings((req.body ?? {}) as any, user(req)));
  app.delete("/api/tally/override", async (req) => { tsl.clearOverrides(user(req)); return tsl.snapshot(); });

  // ---------- Videohub / ATEM device actions (router id) ----------
  const vh = (req: any) => { const r = routers.get(num((req.params as any).rid, "router")); if (!(r instanceof VideohubRouter)) throw new Error(`${r.row.name} is not a Videohub`); return r; };
  const at = (req: any) => { const r = routers.get(num((req.params as any).rid, "router")); if (!(r instanceof AtemRouter)) throw new Error(`${r.row.name} is not an ATEM`); if (!r.dev) throw new Error(`${r.row.name} is disabled`); return r; };
  app.post("/api/routers/:rid/videohub/pull-labels", async (req) => { const r = vh(req); const x = r.pullLabels(user(req)); engine.log(user(req), "videohub.labels.pull", { router: r.row.name, ...x }); return x; });
  app.post("/api/routers/:rid/videohub/push-labels", async (req) => { const r = vh(req); const x = await r.pushLabels(); engine.log(user(req), "videohub.labels.push", { router: r.row.name, ...x }); return x; });
  // switcher control stays on the ATEM page; aux and audio routing go through the routing grid
  const atemAct = (path: string, fn: (a: AtemRouter, b: any) => Promise<unknown>) => app.post(`/api/routers/:rid/atem/${path}`, async (req) => {
    const r = at(req); const b = (req.body ?? {}) as any; const out = await fn(r, b);
    engine.log(user(req), `atem.${path}`, { router: r.row.name, ...b }); return out ?? { ok: true };
  });
  atemAct("program", (r, b) => r.dev!.program(num(b.me ?? 0, "me"), num(b.input, "input")));
  atemAct("preview", (r, b) => r.dev!.preview(num(b.me ?? 0, "me"), num(b.input, "input")));
  atemAct("cut", (r, b) => r.dev!.cut(num(b.me ?? 0, "me")));
  atemAct("auto", (r, b) => r.dev!.auto(num(b.me ?? 0, "me")));
  atemAct("multiview", (r, b) => r.dev!.multiview(num(b.mv, "mv"), num(b.window, "window"), num(b.input, "input")));
  atemAct("save-startup", (r) => r.dev!.saveStartup());
  atemAct("macro", (r, b) => r.recordMacro(num(b.index, "index"), String(b.name ?? ""), !!b.overwrite));
  const XML_LIMIT = { bodyLimit: 64 * 1024 * 1024 };
  app.post("/api/routers/:rid/atem/xml-to-router", XML_LIMIT, async (req) => { const r = at(req); const x = r.xmlToRouter(String((req.body as any)?.xml ?? ""), user(req)); engine.log(user(req), "atem.xml.apply", { router: r.row.name, routed: x.routed, skipped: x.skipped.length }); return x; });
  app.post("/api/routers/:rid/atem/xml-from-router", XML_LIMIT, async (req) => at(req).xmlFromRouter(String((req.body as any)?.xml ?? "")));
  // ATEM Software Control XML: stateless helpers — the browser keeps the file
  app.post("/api/bmd/atem-xml/parse", XML_LIMIT, async (req) => { const b = (req.body ?? {}) as any; return summarize(String(b.xml ?? ""), b.path ? String(b.path) : undefined); });
  app.post("/api/bmd/atem-xml/apply", XML_LIMIT, async (req) => { const b = (req.body ?? {}) as any; return applyEdits(String(b.xml ?? ""), Array.isArray(b.edits) ? b.edits : []); });
  app.post("/api/bmd/atem-xml/routes", XML_LIMIT, async (req) => {
    const b = (req.body ?? {}) as any; const xml = String(b.xml ?? ""); const r = routesToEdits(xml, b.routes ?? {});
    return { ...applyEdits(xml, r.edits), unknownOutputs: r.unknownOutputs, unknownSources: r.unknownSources };
  });
  app.post("/api/bmd/atem-xml/extract", XML_LIMIT, async (req) => { const b = (req.body ?? {}) as any; return { xml: extractSections(String(b.xml ?? ""), (b.elements ?? []).map(Number)) }; });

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
  const scheduleSnap = () => {
    if (!snapTimer) snapTimer = setTimeout(() => {
      snapTimer = undefined;
      const s = JSON.stringify({ type: "snapshot", state: fullState() });
      for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s);
    }, 50);
  };
  routers.on("change", (ev) => {
    if (ev?.type !== "device") { const msg = JSON.stringify({ type: "event", event: ev }); for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(msg); }
    scheduleSnap();
  });

  return {
    app, engine, driver, store, auth, get sim() { return ultrix.sim; },
    tsl, routers,
    async start() { tsl.start(); await routers.start(); await app.listen({ port: cfg.httpPort, host: cfg.host ?? "127.0.0.1" }); return (app.server.address() as any).port as number; },
    async stop() { await tsl.stop(); clearInterval(pinger); await routers.stop(); for (const c of wss.clients) c.terminate(); await app.close(); store.flush(); },
  };
}
