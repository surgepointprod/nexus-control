// All routers (any mix of Ultrix, Videohub, ATEM), the tie lines between them and system routes across them.
// The default router (id 1, Ultrix) uses the original unprefixed tables, so a v0.11 database is that router unchanged.
// Every other router's routing tables live in the same file, prefixed "r<id>_".
import { EventEmitter } from "node:events";
import { Store, ScopedStore, type Db } from "../engine/store.js";
import type { Engine, VTakeResult } from "../engine/engine.js";
import { importRows } from "../engine/csv.js";
import { UltrixRouter, type UltrixDefaults } from "./ultrix.js";
import { VideohubRouter, AtemRouter, normaliseBmd, type BmdOptions } from "./bmd.js";
import { SignalFlow, type Tie, type PathRouter, type Hop } from "./paths.js";
import { ROUTER_TYPES, type RouterRow, type RouterRt, type RouterType } from "./types.js";

export const DEFAULT_ROUTER = 1;
type GenRow = { name: string; port: number; levels: number[] };
interface Generated { sources?: GenRow[]; dests?: GenRow[]; virtuals?: { name: string; levels: Record<number, string> }[] }
const TABLES = `
CREATE TABLE IF NOT EXISTS router (id INTEGER PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL UNIQUE, config TEXT);
CREATE TABLE IF NOT EXISTS tie_line (id INTEGER PRIMARY KEY, name TEXT NOT NULL, from_router INTEGER NOT NULL, from_dest INTEGER NOT NULL, to_router INTEGER NOT NULL, to_src INTEGER NOT NULL, levels TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sys_route (router INTEGER NOT NULL, dest INTEGER NOT NULL, level INTEGER NOT NULL, src_router INTEGER NOT NULL, vs INTEGER NOT NULL, path TEXT, PRIMARY KEY (router, dest, level));
`;
export interface SysRoute { router: number; dest: number; level: number; srcRouter: number; vs: number; path: number[] }

export class RouterManager extends EventEmitter {
  routers = new Map<number, RouterRt>();
  ties: Tie[] = [];
  sysRoutes = new Map<string, SysRoute>();
  private started = false; private inSys = 0;
  constructor(private store: Store, private o: { ultrix: UltrixDefaults; bmd: BmdOptions; log: (a: string, act: string, d: unknown) => void }) {
    super();
    store.db.run(TABLES);
    if (!store.all("SELECT 1 FROM router WHERE id=?", [DEFAULT_ROUTER]).length) store.run("INSERT INTO router (id, type, name, config) VALUES (?,?,?,?)", [DEFAULT_ROUTER, "ultrix", "Ultrix", "{}"]);
    this.migrateBmd();
    for (const r of store.all("SELECT * FROM router ORDER BY id")) this.build({ id: r.id, type: r.type, name: r.name, config: JSON.parse(r.config || "{}") });
    this.ties = store.all("SELECT * FROM tie_line ORDER BY id").map((r) => ({ id: r.id, name: r.name, fromRouter: r.from_router, fromDest: r.from_dest, toRouter: r.to_router, toSrc: r.to_src, levels: JSON.parse(r.levels) }));
    for (const r of store.all("SELECT * FROM sys_route")) this.sysRoutes.set(`${r.router}:${r.dest}:${r.level}`, { router: r.router, dest: r.dest, level: r.level, srcRouter: r.src_router, vs: r.vs, path: JSON.parse(r.path || "[]") });
  }
  /** v0.11 kept Videohubs / ATEMs in a 'bmd_devices' setting: they become routers (once). */
  private migrateBmd() {
    const raw = this.store.all("SELECT value FROM setting WHERE key='bmd_devices'")[0]?.value as string | undefined; if (!raw) return;
    for (const d of JSON.parse(raw) as any[]) {
      let name = String(d.name); while (this.store.all("SELECT 1 FROM router WHERE lower(name)=lower(?)", [name]).length) name += "'";
      this.store.run("INSERT INTO router (type, name, config) VALUES (?,?,?)", [d.kind, name, JSON.stringify({ host: d.host, port: d.port, enabled: d.enabled, simulator: d.simulator })]);
    }
    this.store.run("DELETE FROM setting WHERE key='bmd_devices'");
    this.o.log("system", "migrate.routers", { from: "bmd_devices" });
  }
  private dbFor(id: number): Db { return id === DEFAULT_ROUTER ? this.store : new ScopedStore(this.store, `r${id}_`); }
  private build(row: RouterRow) {
    const db = this.dbFor(row.id);
    const rt: RouterRt = row.type === "ultrix" ? new UltrixRouter(row, db, row.id === DEFAULT_ROUTER ? this.o.ultrix : { ...this.o.ultrix, ...row.config.size, simPort: 0 })
      : row.type === "videohub" ? new VideohubRouter(row, db, this.o.bmd) : new AtemRouter(row, db, this.o.bmd);
    rt.engine.on("change", (ev: any) => {
      if (ev?.type === "take" && !this.inSys) this.clearSys(row.id, ev);
      this.emit("change", { ...ev, router: row.id, ...(ev?.type === "alert" && row.id !== DEFAULT_ROUTER ? { message: `${row.name}: ${ev.message}` } : {}) });
    });
    rt.on("device", () => this.emit("change", { type: "device", router: row.id }));
    rt.on("autogen", () => { try { this.generate(row.id, "dests", "auto"); this.generate(row.id, "sources", "auto"); } catch (e: any) { this.o.log("system", "router.autogen.failed", { router: row.name, error: e.message }); } });
    this.routers.set(row.id, rt);
    return rt;
  }
  get(id: number | undefined): RouterRt {
    const r = this.routers.get(id ?? DEFAULT_ROUTER); if (!r) throw Object.assign(new Error(`unknown router ${id}`), { statusCode: 404 }); return r;
  }
  get default() { return this.routers.get(DEFAULT_ROUTER) as UltrixRouter; }
  async start() { this.started = true; for (const r of this.routers.values()) await r.start(); }
  async stop() { this.started = false; for (const r of this.routers.values()) await r.stop(); }

  // ---------- router CRUD ----------
  private checkName(name: string, self?: number) {
    const n = String(name ?? "").trim(); if (!n) throw new Error("name required");
    for (const r of this.routers.values()) if (r.row.id !== self && r.row.name.toLowerCase() === n.toLowerCase()) throw new Error(`name "${n}" exists`);
    return n;
  }
  private config(type: RouterType, b: any, cur?: any) {
    if (type === "ultrix") {
      const size = { sources: Number(b.sources ?? cur?.size?.sources ?? 64), dests: Number(b.dests ?? cur?.size?.dests ?? 64), levels: Number(b.levels ?? cur?.size?.levels ?? 17) };
      if (!Number.isInteger(size.levels) || size.levels < 1 || size.levels > 17) throw new Error("levels must be 1–17");
      return { size };
    }
    return normaliseBmd(type, b, cur);
  }
  async create(b: any, actor: string) {
    const type = b?.type as RouterType; if (!ROUTER_TYPES.includes(type)) throw new Error(`type must be ${ROUTER_TYPES.join(", ")}`);
    const name = this.checkName(b.name); const config = this.config(type, b);
    this.store.run("INSERT INTO router (type, name, config) VALUES (?,?,?)", [type, name, JSON.stringify(config)]);
    const id = this.store.all("SELECT max(id) AS id FROM router")[0].id as number;
    const rt = this.build({ id, type, name, config });
    if (type === "ultrix") await (rt as UltrixRouter).configure({ host: b.host ?? "127.0.0.1", port: b.port ?? 8910, useSimulator: !!b.simulator, matrixModeSwap: !!b.matrixModeSwap });
    this.o.log(actor, "router.create", { id, type, name });
    if (this.started) await rt.start();
    this.emit("change", { type: "routers" });
    return this.info(rt);
  }
  async update(id: number, b: any, actor: string) {
    const rt = this.get(id);
    if (b.name !== undefined) { const n = this.checkName(b.name, id); rt.row.name = n; }
    if (rt.row.type === "ultrix") { if (["host", "port", "useSimulator", "matrixModeSwap", "debugFrames"].some((k) => b[k] !== undefined)) await rt.configure(b); }
    else if (["host", "port", "enabled", "simulator"].some((k) => b[k] !== undefined)) { const before = JSON.stringify(rt.row.config); normaliseBmd(rt.row.type as any, b, rt.row.config); if (this.started) await rt.configure(b); else rt.row.config = normaliseBmd(rt.row.type as any, b, rt.row.config); void before; }
    this.store.run("UPDATE router SET name=?, config=? WHERE id=?", [rt.row.name, JSON.stringify(rt.row.config), id]);
    this.o.log(actor, "router.update", { id, ...b }); this.emit("change", { type: "routers" });
    return this.info(rt);
  }
  async remove(id: number, actor: string) {
    if (id === DEFAULT_ROUTER) throw new Error("the default router cannot be removed (rename it or point it at another Ultrix)");
    const rt = this.get(id); await rt.stop(); rt.engine.removeAllListeners();
    this.routers.delete(id); this.store.run("DELETE FROM router WHERE id=?", [id]);
    (this.dbFor(id) as ScopedStore).drop();
    for (const t of this.ties.filter((x) => x.fromRouter === id || x.toRouter === id)) this.deleteTie(t.id, actor);
    for (const [k, s] of [...this.sysRoutes]) if (s.router === id || s.srcRouter === id) this.dropSys(k);
    this.o.log(actor, "router.delete", { id, name: rt.row.name }); this.emit("change", { type: "routers" });
  }
  info(rt: RouterRt) {
    const e = rt.engine; const st = rt.status();
    const { host, port, enabled, simulator } = rt.row.config ?? {};
    return { id: rt.row.id, type: rt.row.type, name: rt.row.name, default: rt.row.id === DEFAULT_ROUTER, status: st, config: rt.row.type === "ultrix" ? { ...(rt as UltrixRouter).conn } : { host, port, enabled, simulator }, size: e.size, levels: e.levels, counts: { sources: [...e.vsources.values()].filter((v) => v.kind === "source").length, dests: e.vdests.size } };
  }

  // ---------- names from the device / 1:1 ----------
  generate(id: number, kind: "sources" | "dests", actor: string, o: { count?: number; prefix?: string } = {}) {
    const rt = this.get(id), e = rt.engine;
    const g = (rt.row.type === "ultrix" ? null : (rt as VideohubRouter | AtemRouter).generate(kind)) as Generated | null;
    if (!g) { // Ultrix: "SRC 001" … 1:1 on every level (v0.8 behaviour)
      const n = Math.min(+(o.count ?? (kind === "dests" ? e.size.dests : e.size.sources)), kind === "dests" ? e.size.dests : e.size.sources);
      const prefix = String(o.prefix ?? (kind === "dests" ? "DST" : "SRC")); const pad = String(n).length < 3 ? 3 : String(n).length;
      const rows = []; const have = new Set([...(kind === "dests" ? e.vdests : e.vsources).values()].map((v) => v.name.toLowerCase()));
      for (let i = 0; i < n; i++) { const name = `${prefix} ${String(i + 1).padStart(pad, "0")}`; if (!have.has(name.toLowerCase())) rows.push({ name, levels: Object.fromEntries(e.levels.map((_, l) => [l, String(i + 1)])) }); }
      return importRows(e, kind, rows, { actor });
    }
    const row = (x: { name: string; port: number; levels: number[] }) => ({ name: x.name, levels: Object.fromEntries(e.levels.map((_, l) => [l, x.levels.includes(l) ? String(x.port + 1) : ""])) });
    const pool = kind === "dests" ? e.vdests : e.vsources; const taken = new Set([...pool.values()].map((v) => v.name.toLowerCase()));
    // existing names are kept (no renames, no remaps): only ports without an entry get one
    const mapped = new Set<string>(); for (const v of pool.values()) for (const [l, t] of Object.entries(v.levels)) mapped.add(`${l}:${typeof t === "number" ? t : (t as any).t === "p" ? (t as any).port : "v"}`);
    const fresh = (xs: { name: string; port: number; levels: number[] }[]) => xs.filter((x) => !taken.has(x.name.toLowerCase()) && x.levels.some((l) => !mapped.has(`${l}:${x.port}`)));
    const list = fresh(kind === "dests" ? g.dests ?? [] : g.sources ?? []);
    const r = importRows(e, kind, list.map(row), { actor });
    if (!r.ok || kind === "dests" || !g.virtuals?.length) return r;
    const names = new Set([...e.vsources.values()].map((v) => v.name.toLowerCase()));
    const vrows = g.virtuals.filter((v) => !names.has(v.name.toLowerCase()) && Object.values(v.levels).every((n) => names.has(n.toLowerCase()))).map((v) => ({ name: v.name, levels: Object.fromEntries(e.levels.map((_, l) => [l, v.levels[l] ?? ""])) }));
    const r2 = vrows.length ? importRows(e, "virtuals", vrows, { actor }) : { ok: true as const, created: 0 };
    return { ...r, created: (r as any).created + ((r2 as any).created ?? 0), virtuals: (r2 as any).created ?? 0 };
  }

  // ---------- tie lines ----------
  private tieCheck(b: any, self?: number): Tie {
    const fr = this.get(Number(b.fromRouter)), tr = this.get(Number(b.toRouter));
    if (fr === tr) throw new Error("a tie line connects two different routers");
    const fromDest = Number(b.fromDest), toSrc = Number(b.toSrc);
    if (!Number.isInteger(fromDest) || fromDest < 0 || fromDest >= fr.engine.size.dests) throw new Error(`${fr.row.name} destination ${fromDest + 1} out of range (1–${fr.engine.size.dests})`);
    if (!Number.isInteger(toSrc) || toSrc < 0 || toSrc >= tr.engine.size.sources) throw new Error(`${tr.row.name} source ${toSrc + 1} out of range (1–${tr.engine.size.sources})`);
    const both = fr.engine.levels.filter((l) => tr.engine.levels.includes(l));
    const levels: string[] = b.levels === undefined || b.levels === "" || b.levels === "all" ? both : parseLevelNames(b.levels, both);
    if (!levels.length) throw new Error(`no common levels (${fr.row.name}: ${fr.engine.levels.join(" ")}; ${tr.row.name}: ${tr.engine.levels.join(" ")})`);
    for (const t of this.ties) {
      if (t.id === self) continue;
      if (t.fromRouter === fr.row.id && t.fromDest === fromDest && t.levels.some((l) => levels.includes(l))) throw new Error(`${fr.row.name} destination ${fromDest + 1} already feeds tie ${t.name}`);
      if (t.toRouter === tr.row.id && t.toSrc === toSrc && t.levels.some((l) => levels.includes(l))) throw new Error(`${tr.row.name} source ${toSrc + 1} is already fed by tie ${t.name}`);
    }
    const name = String(b.name ?? "").trim() || `${fr.row.name} ${fromDest + 1} → ${tr.row.name} ${toSrc + 1}`;
    return { id: self ?? 0, name, fromRouter: fr.row.id, fromDest, toRouter: tr.row.id, toSrc, levels };
  }
  createTie(b: any, actor: string) {
    const t = this.tieCheck(b);
    this.store.run("INSERT INTO tie_line (name, from_router, from_dest, to_router, to_src, levels) VALUES (?,?,?,?,?,?)", [t.name, t.fromRouter, t.fromDest, t.toRouter, t.toSrc, JSON.stringify(t.levels)]);
    t.id = this.store.all("SELECT max(id) AS id FROM tie_line")[0].id; this.ties.push(t);
    this.o.log(actor, "tie.create", t); this.emit("change", { type: "ties" }); return t;
  }
  updateTie(id: number, b: any, actor: string) {
    const cur = this.ties.find((x) => x.id === id); if (!cur) throw new Error("unknown tie line");
    const t = this.tieCheck({ ...cur, ...b }, id);
    Object.assign(cur, t); this.store.run("UPDATE tie_line SET name=?, from_router=?, from_dest=?, to_router=?, to_src=?, levels=? WHERE id=?", [t.name, t.fromRouter, t.fromDest, t.toRouter, t.toSrc, JSON.stringify(t.levels), id]);
    this.o.log(actor, "tie.update", t); this.emit("change", { type: "ties" }); return cur;
  }
  deleteTie(id: number, actor: string) {
    if (!this.ties.some((x) => x.id === id)) throw new Error("unknown tie line");
    this.ties = this.ties.filter((x) => x.id !== id); this.store.run("DELETE FROM tie_line WHERE id=?", [id]);
    this.o.log(actor, "tie.delete", { id }); this.emit("change", { type: "ties" });
  }

  // ---------- signal flow ----------
  flow(actor = "system") {
    const m = new Map<number, PathRouter>();
    for (const r of this.routers.values()) {
      const e = r.engine;
      const mapped = new Set<string>(); for (const v of e.vdests.values()) for (const [l, d] of Object.entries(v.levels)) mapped.add(`${l}:${d}`);
      m.set(r.row.id, { id: r.row.id, name: r.row.name, levels: e.levels, dests: e.size.dests, tally: (l, d) => { const k = `${d}:${l}`; const p = e.pending.get(k); return p ? p.src : e.tally[l]?.[d] ?? -1; }, held: (d, l) => e.holdReason(d, actor, l), mapped: (l, d) => mapped.has(`${l}:${d}`) });
    }
    return new SignalFlow(m, this.ties);
  }
  /** name of what is on a physical source port: the Source mapped to it on that level, else "<router> #n" */
  portName(router: number, level: number, port: number) {
    const rt = this.routers.get(router); if (!rt || port < 0) return "—";
    const v = [...rt.engine.vsources.values()].sort((a, b) => a.id - b.id).find((x) => x.kind === "source" && (x.levels[level] as any)?.t === "p" && (x.levels[level] as any).port === port);
    return v ? v.name : `${rt.row.name} #${port + 1}`;
  }
  /**
   * Route a source of one router to a destination of another (or the same) router: per level, find a path through tie
   * lines and route every hop. Validated per level before anything is sent; held / pathless levels are reported.
   */
  systemTake(b: { router: number; vdest: number; srcRouter: number; vsource: number; levels?: number[] }, actor: string) {
    const D = this.get(b.router), S = this.get(b.srcRouter);
    const vd = D.engine.vdests.get(b.vdest); if (!vd) throw new Error("unknown destination");
    const vs = S.engine.vsources.get(b.vsource); if (!vs) throw new Error("unknown source");
    const flow = this.flow(actor);
    const res: VTakeResult & { paths: { level: number; path: string }[] } = { routed: [], held: [], skipped: [], paths: [] };
    const lv = b.levels ?? D.engine.levels.map((_, i) => i).filter((l) => vd.levels[l] !== undefined && S.engine.levels.includes(D.engine.levels[l]) && S.engine.resolve(vs.id, S.engine.levels.indexOf(D.engine.levels[l])) !== null);
    const plans: { level: number; hops: Hop[] }[] = [];
    for (const l of lv) {
      const name = D.engine.levels[l], dest = vd.levels[l];
      if (dest === undefined) { res.skipped.push({ level: l, reason: `${vd.name} has no ${name} destination` }); continue; }
      const sl = S.engine.levels.indexOf(name), port = sl < 0 ? null : S.engine.resolve(vs.id, sl);
      if (port === null) { res.skipped.push({ level: l, reason: `${vs.name} has no ${name} source` }); continue; }
      const h = D.engine.holdReason(dest, actor, l); if (h) { res.held.push({ level: l, reason: h }); continue; }
      try { plans.push({ level: l, hops: flow.findPath({ srcRouter: S.row.id, srcPort: port, name, dstRouter: D.row.id, dstDest: dest }) }); }
      catch (e: any) { res.skipped.push({ level: l, reason: e.message }); }
    }
    this.inSys++;
    try {
      for (const p of plans) {
        for (const hop of p.hops) if (!hop.reuse) this.get(hop.router).engine.take(hop.dest, { t: "p", port: hop.src }, [hop.level], actor);
        const last = p.hops[p.hops.length - 1];
        res.routed.push({ level: p.level, dest: last.dest, src: last.src });
        res.paths.push({ level: p.level, path: this.pathText(p.hops) });
        const k = `${D.row.id}:${last.dest}:${p.level}`;
        const s: SysRoute = { router: D.row.id, dest: last.dest, level: p.level, srcRouter: S.row.id, vs: vs.id, path: p.hops.filter((x) => x.tie).map((x) => x.tie!) };
        this.sysRoutes.set(k, s); this.store.run("INSERT OR REPLACE INTO sys_route VALUES (?,?,?,?,?,?)", [s.router, s.dest, s.level, s.srcRouter, s.vs, JSON.stringify(s.path)]);
      }
    } finally { this.inSys--; }
    this.o.log(actor, "system.take", { router: D.row.name, vdest: vd.name, source: `${S.row.name}/${vs.name}`, paths: res.paths, held: res.held, skipped: res.skipped });
    this.emit("change", { type: "take", router: D.row.id, vdest: vd.id, ...res });
    return res;
  }
  pathText(hops: Hop[]) {
    return hops.map((h) => `${this.routers.get(h.router)?.row.name}${h.tie ? ` → ${this.ties.find((t) => t.id === h.tie)?.name}` : ""}`).join(" → ");
  }
  private clearSys(router: number, ev: any) {
    const hit: { dest: number; level: number }[] = ev.vdest !== undefined ? (ev.routed ?? []) : ev.dest !== undefined ? (ev.routed ?? []).map((x: any) => ({ dest: ev.dest, level: x.level })) : [];
    for (const h of hit) { const k = `${router}:${h.dest}:${h.level}`; if (this.sysRoutes.has(k)) this.dropSys(k); }
  }
  private dropSys(k: string) { const s = this.sysRoutes.get(k); if (!s) return; this.sysRoutes.delete(k); this.store.run("DELETE FROM sys_route WHERE router=? AND dest=? AND level=?", [s.router, s.dest, s.level]); }

  /**
   * Per router: what arrives on each tie-line source port (followed upstream to where it enters the system), and the
   * system routes ending on this router with their path and whether the signal still matches (multi-hop divergence).
   */
  flowState(router: number) {
    const rt = this.get(router), e = rt.engine, flow = this.flow();
    const tieIn: Record<string, { name: string; path: string; tie: string }> = {};
    for (const t of this.ties) if (t.toRouter === router) for (const n of t.levels) {
      const l = e.levels.indexOf(n); if (l < 0) continue;
      const o = flow.origin(router, n, t.toSrc);
      const ol = this.routers.get(o.router)?.engine.levels.indexOf(n) ?? -1;
      tieIn[`${l}:${t.toSrc}`] = { name: o.port < 0 ? "—" : this.portName(o.router, ol, o.port), tie: t.name, path: [this.routers.get(o.router)?.row.name, ...o.ties.map((id) => this.ties.find((x) => x.id === id)?.name)].join(" → ") };
    }
    const sys: Record<string, { name: string; path: string; diverged: boolean }> = {};
    for (const s of this.sysRoutes.values()) {
      if (s.router !== router) continue;
      const S = this.routers.get(s.srcRouter); if (!S) continue;
      const n = e.levels[s.level], sl = S.engine.levels.indexOf(n); const want = sl < 0 ? null : S.engine.resolve(s.vs, sl);
      const got = flow.origin(router, n, e.tally[s.level]?.[s.dest] ?? -1);
      const pending = [...this.routers.values()].some((r) => r.engine.pending.size > 0);
      sys[`${s.dest}:${s.level}`] = { name: S.engine.vsources.get(s.vs)?.name ?? "?", path: [S.row.name, ...s.path.map((id) => this.ties.find((x) => x.id === id)?.name ?? "?")].join(" → "), diverged: !pending && (got.router !== s.srcRouter || got.port !== want) };
    }
    return { tieIn, sysRoutes: sys };
  }
  /** every router's sources, for type-ahead and system takes from another router's grid */
  systemSources() {
    const out: { router: number; routerName: string; id: number; name: string; kind: string; levels: string[] }[] = [];
    for (const r of this.routers.values()) for (const v of r.engine.vsources.values()) if (v.kind !== "bus") out.push({ router: r.row.id, routerName: r.row.name, id: v.id, name: v.name, kind: v.kind, levels: r.engine.levels.filter((_, l) => r.engine.resolve(v.id, l) !== null) });
    return out;
  }
  snapshotOf(rt: RouterRt) { return { routerId: rt.row.id, routerType: rt.row.type, routerName: rt.row.name, ...rt.engine.snapshot(), ...rt.extra(), ...this.flowState(rt.row.id) }; }
  snapshot() {
    return {
      routers: [...this.routers.values()].map((r) => this.info(r)),
      routerStates: Object.fromEntries([...this.routers.values()].map((r) => [r.row.id, this.snapshotOf(r)])),
      ties: this.ties, systemSources: this.systemSources(),
    };
  }
}

/** "V, A1-A8" / "V A1–A8" / ["V","A1"] → level names (from the allowed list) */
export function parseLevelNames(x: any, allowed: string[]): string[] {
  if (Array.isArray(x)) { for (const n of x) if (!allowed.includes(n)) throw new Error(`level ${n} is not on both routers`); return x; }
  const out: string[] = [];
  for (const part of String(x).split(/[,\s]+/).filter(Boolean)) {
    const m = /^([A-Za-z]+)(\d*)\s*[-–]\s*([A-Za-z]*)(\d+)$/.exec(part);
    if (m) { for (let i = +m[2]; i <= +m[4]; i++) { const n = `${m[1]}${i}`; if (!allowed.includes(n)) throw new Error(`level ${n} is not on both routers`); out.push(n); } continue; }
    const n = allowed.find((a) => a.toLowerCase() === part.toLowerCase()); if (!n) throw new Error(`level ${part} is not on both routers`); out.push(n);
  }
  return [...new Set(out)];
}
export type { Engine };
