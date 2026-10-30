import { EventEmitter } from "node:events";
import { Store } from "./store.js";

export type Target = { t: "p"; port: number } | { t: "v"; id: number };
export interface VSource { id: number; name: string; levels: Record<number, Target> }
export interface VDest { id: number; name: string; levels: Record<number, number> }
export interface Lock { mode: "lock" | "protect"; owner: string }
export interface VTakeResult { routed: { level: number; dest: number; src: number }[]; held: { level: number; reason: string }[]; skipped: { level: number; reason: string }[] }
export const SCHEMA_VERSION = 2;
export type Policy = "flag" | "follow" | "reassert";
export interface RouterPort { connectXpt(level: number, dest: number, src: number): Promise<void>; interrogate?(level: number, dest: number): Promise<void> }
export interface TakeResult { routed: { level: number; src: number }[]; held: { level: number; reason: string }[]; unresolved: number[] }

export const MAX_DEPTH = 8;
const key = (dest: number, level: number) => `${dest}:${level}`;

/**
 * Routing engine: physical tally mirror, virtual sources (per-level mapping, may point at other
 * virtual sources), subscriptions (dest+level follows a virtual source), locks/protects,
 * pending→confirmed route state and external-change divergence handling.
 */
export class Engine extends EventEmitter {
  levels: string[];
  tally: number[][];
  vsources = new Map<number, VSource>();
  subs = new Map<string, number>();      // dest:level -> vsId
  diverged = new Set<string>();          // dest:level flagged
  vdests = new Map<number, VDest>();
  locks = new Map<number, Lock>();       // virtual dest id -> lock
  matrix = 0;
  /** router-reported crosspoints outside the configured size (helps spot a wrong matrix size) */
  outOfRange = { dests: 0, maxDest: -1, maxSrc: -1 };
  pending = new Map<string, { src: number; timer: NodeJS.Timeout }>();
  policy: Policy = "flag";
  routerUp = false;
  confirmTimeoutMs = 2000;
  private nextVs = 1;
  private nextVd = 1;

  constructor(public store: Store, public router: RouterPort, public size: { sources: number; dests: number; levels: number }) {
    super();
    this.levels = ["V", ...Array.from({ length: size.levels - 1 }, (_, i) => `A${i + 1}`)].slice(0, size.levels);
    this.tally = Array.from({ length: size.levels }, () => Array(size.dests).fill(-1));
    this.load();
  }

  // ---------- persistence ----------
  private load() {
    for (const r of this.store.all("SELECT id, name FROM virtual_source")) {
      this.vsources.set(r.id, { id: r.id, name: r.name, levels: {} }); this.nextVs = Math.max(this.nextVs, r.id + 1);
    }
    for (const r of this.store.all("SELECT * FROM vsource_level")) {
      const v = this.vsources.get(r.vs_id); if (v) v.levels[r.level] = r.kind === "v" ? { t: "v", id: r.ref } : { t: "p", port: r.ref };
    }
    for (const r of this.store.all("SELECT * FROM subscription")) { this.subs.set(key(r.dest, r.level), r.vs_id); if (r.status === "diverged") this.diverged.add(key(r.dest, r.level)); }
    const setting = (k: string) => this.store.all("SELECT value FROM setting WHERE key=?", [k])[0]?.value as string | undefined;
    const p = setting("policy"); if (p) this.policy = p as Policy;
    const sz = setting("size"); if (sz) { const j = JSON.parse(sz); this.resize(j.sources, j.dests); this.matrix = j.matrix ?? 0; }
    if (!setting("schema_version")) this.migrateV1();
    for (const r of this.store.all("SELECT id, name FROM virtual_dest")) { this.vdests.set(r.id, { id: r.id, name: r.name, levels: {} }); this.nextVd = Math.max(this.nextVd, r.id + 1); }
    for (const r of this.store.all("SELECT * FROM vdest_level")) { const v = this.vdests.get(r.vd_id); if (v) v.levels[r.level] = r.dest; }
    for (const r of this.store.all("SELECT * FROM vlock")) this.locks.set(r.vd_id, { mode: r.mode, owner: r.owner });
  }

  /**
   * v1 → v2: destinations (and physical sources) become virtual. Every physical destination that existed in v1 becomes
   * "DST nnn" mapped 1:1 on all levels, every physical source becomes "SRC nnn" (unless a virtual source already has that
   * name), and destination locks move to the new virtual destination. Subscriptions stay keyed by physical dest:level.
   * Only runs for a v1 database that had data; a fresh database starts empty.
   */
  private migrateV1() {
    const had = ["virtual_source", "subscription", "lock", "route_log"].some((t) => this.store.all(`SELECT 1 FROM ${t} LIMIT 1`).length);
    this.store.tx(() => {
      if (had) {
        const pad = (n: number) => String(n + 1).padStart(3, "0");
        const taken = new Set(this.store.all("SELECT name FROM virtual_source").map((r) => String(r.name).toLowerCase()));
        let vs = Math.max(0, ...this.store.all("SELECT id FROM virtual_source").map((r) => r.id)) + 1;
        for (let s = 0; s < this.size.sources; s++) {
          const name = `SRC ${pad(s)}`; if (taken.has(name.toLowerCase())) continue;
          this.store.db.run("INSERT INTO virtual_source VALUES (?,?)", [vs, name]);
          for (let l = 0; l < this.size.levels; l++) this.store.db.run("INSERT INTO vsource_level VALUES (?,?,?,?)", [vs, l, "p", s]);
          vs++;
        }
        for (let d = 0; d < this.size.dests; d++) {
          this.store.db.run("INSERT INTO virtual_dest VALUES (?,?)", [d + 1, `DST ${pad(d)}`]);
          for (let l = 0; l < this.size.levels; l++) this.store.db.run("INSERT INTO vdest_level VALUES (?,?,?)", [d + 1, l, d]);
        }
        for (const r of this.store.all("SELECT * FROM lock")) this.store.db.run("INSERT OR REPLACE INTO vlock VALUES (?,?,?)", [r.dest + 1, r.mode, r.owner]);
        this.store.db.run("DELETE FROM lock");
      }
      this.store.db.run("INSERT OR REPLACE INTO setting VALUES ('schema_version', ?)", [String(SCHEMA_VERSION)]);
      this.store.db.run("INSERT OR REPLACE INTO setting VALUES ('size', ?)", [JSON.stringify({ sources: this.size.sources, dests: this.size.dests, matrix: this.matrix })]);
    });
    if (had) { this.vsources.clear(); for (const r of this.store.all("SELECT id, name FROM virtual_source")) { this.vsources.set(r.id, { id: r.id, name: r.name, levels: {} }); this.nextVs = Math.max(this.nextVs, r.id + 1); }
      for (const r of this.store.all("SELECT * FROM vsource_level")) { const v = this.vsources.get(r.vs_id); if (v) v.levels[r.level] = r.kind === "v" ? { t: "v", id: r.ref } : { t: "p", port: r.ref }; } }
    this.log("system", "migrate.v2", { migrated: had });
  }

  // ---------- router size (configured, not discovered) ----------
  private resize(sources: number, dests: number) {
    this.size = { ...this.size, sources, dests };
    this.tally = this.tally.map((row) => Array.from({ length: dests }, (_, d) => row[d] ?? -1));
  }
  setSize(o: { sources: number; dests: number; matrix?: number }, actor = "system") {
    for (const k of ["sources", "dests"] as const) if (!Number.isInteger(o[k]) || o[k] < 1 || o[k] > 65535) throw new Error(`${k} must be 1–65535`);
    for (const v of this.vsources.values()) for (const [l, t] of Object.entries(v.levels)) if (t.t === "p" && t.port >= o.sources) throw new Error(`${v.name} ${this.levels[+l]} uses source ${t.port + 1}, beyond ${o.sources}`);
    for (const v of this.vdests.values()) for (const [l, d] of Object.entries(v.levels)) if (d >= o.dests) throw new Error(`${v.name} ${this.levels[+l]} uses destination ${d + 1}, beyond ${o.dests}`);
    this.resize(o.sources, o.dests); if (o.matrix !== undefined) this.matrix = o.matrix;
    this.store.run("INSERT OR REPLACE INTO setting VALUES ('size', ?)", [JSON.stringify({ sources: o.sources, dests: o.dests, matrix: this.matrix })]);
    this.log(actor, "config.size", o); this.emit("change", { type: "size" });
  }
  private saveSub(dest: number, level: number) {
    const k = key(dest, level), vs = this.subs.get(k);
    if (vs === undefined) this.store.run("DELETE FROM subscription WHERE dest=? AND level=?", [dest, level]);
    else this.store.run("INSERT OR REPLACE INTO subscription VALUES (?,?,?,?)", [dest, level, vs, this.diverged.has(k) ? "diverged" : "ok"]);
  }
  private log(actor: string, action: string, detail: unknown) {
    this.store.run("INSERT INTO route_log (ts, actor, action, detail) VALUES (?,?,?,?)", [Date.now(), actor, action, JSON.stringify(detail)]);
  }
  recentLog(n = 50) { return this.store.all("SELECT * FROM route_log ORDER BY id DESC LIMIT ?", [n]); }

  setPolicy(p: Policy) { this.policy = p; this.store.run("INSERT OR REPLACE INTO setting VALUES ('policy', ?)", [p]); this.emit("change", { type: "policy", policy: p }); }

  /** After a tally dump: interrogate every mapped physical dest/level the dump did not fill (router ignored or truncated the dump). */
  async fillGaps(): Promise<number> {
    if (!this.router.interrogate) return 0;
    const want = new Set<string>();
    for (const v of this.vdests.values()) for (const [l, d] of Object.entries(v.levels)) if (this.tally[+l]?.[d] === -1) want.add(`${l}:${d}`);
    for (const k of want) { const [l, d] = k.split(":").map(Number); await this.router.interrogate(l, d).catch(() => {}); }
    return want.size;
  }

  // ---------- resolution / cycles ----------
  resolve(vsId: number, level: number, depth = 0): number | null {
    if (depth > MAX_DEPTH) return null;
    const t = this.vsources.get(vsId)?.levels[level];
    if (!t) return null;
    return t.t === "p" ? t.port : this.resolve(t.id, level, depth + 1);
  }
  /** Would mapping vsId.level -> target create a cycle or exceed max depth? */
  checkMapping(vsId: number, level: number, target: Target): string | null {
    if (target.t === "p") return target.port >= 0 && target.port < this.size.sources ? null : "source out of range";
    if (!this.vsources.has(target.id)) return "unknown virtual source";
    let cur: Target | undefined = target, depth = 1;
    const seen = new Set([vsId]);
    while (cur && cur.t === "v") {
      if (seen.has(cur.id)) return `cycle: ${this.vsources.get(cur.id)?.name} already in chain`;
      seen.add(cur.id);
      if (++depth > MAX_DEPTH) return `resolution chain deeper than ${MAX_DEPTH}`;
      cur = this.vsources.get(cur.id)?.levels[level];
    }
    return null;
  }
  /** all virtual sources whose resolution on `level` passes through vsId (including itself) */
  private dependents(vsId: number, level: number): Set<number> {
    const out = new Set([vsId]); let grew = true;
    while (grew) {
      grew = false;
      for (const v of this.vsources.values()) {
        const t = v.levels[level];
        if (t?.t === "v" && out.has(t.id) && !out.has(v.id)) { out.add(v.id); grew = true; }
      }
    }
    return out;
  }

  // ---------- virtual source CRUD ----------
  createVSource(name: string, levels: Record<number, Target> = {}, actor = "system"): VSource {
    if ([...this.vsources.values()].some((v) => v.name === name)) throw new Error("name exists");
    const v: VSource = { id: this.nextVs++, name, levels: {} };
    this.vsources.set(v.id, v);
    this.store.run("INSERT INTO virtual_source VALUES (?,?)", [v.id, name]);
    for (const [l, t] of Object.entries(levels)) this.repoint(v.id, +l, t, actor);
    this.log(actor, "vsource.create", { id: v.id, name });
    this.emit("change", { type: "vsource", id: v.id });
    return v;
  }
  renameVSource(id: number, name: string) {
    const v = this.vsources.get(id); if (!v) throw new Error("unknown vsource");
    v.name = name; this.store.run("UPDATE virtual_source SET name=? WHERE id=?", [name, id]);
    this.emit("change", { type: "vsource", id });
  }
  deleteVSource(id: number, actor = "system") {
    for (const v of this.vsources.values()) for (const t of Object.values(v.levels)) if (t.t === "v" && t.id === id) throw new Error(`referenced by ${v.name}`);
    for (const [k, vs] of this.subs) if (vs === id) throw new Error(`has subscribers (${k})`);
    this.vsources.delete(id);
    this.store.tx(() => { this.store.db.run("DELETE FROM vsource_level WHERE vs_id=?", [id]); this.store.db.run("DELETE FROM virtual_source WHERE id=?", [id]); });
    this.log(actor, "vsource.delete", { id });
    this.emit("change", { type: "vsource", id });
  }

  // ---------- virtual destination CRUD ----------
  private checkName(name: string, kind: "vs" | "vd", self?: number) {
    if (!name.trim()) throw new Error("name required");
    const pool = kind === "vs" ? this.vsources : this.vdests;
    for (const v of pool.values()) if (v.id !== self && v.name.toLowerCase() === name.trim().toLowerCase()) throw new Error(`name "${name}" exists`);
  }
  createVDest(name: string, levels: Record<number, number> = {}, actor = "system"): VDest {
    this.checkName(name, "vd");
    const v: VDest = { id: this.nextVd++, name: name.trim(), levels: {} };
    this.vdests.set(v.id, v); this.store.run("INSERT INTO virtual_dest VALUES (?,?)", [v.id, v.name]);
    for (const [l, d] of Object.entries(levels)) this.setVDestLevel(v.id, +l, d, actor);
    this.log(actor, "vdest.create", { id: v.id, name }); this.emit("change", { type: "vdest", id: v.id });
    return v;
  }
  renameVDest(id: number, name: string) {
    const v = this.vdests.get(id); if (!v) throw new Error("unknown vdest"); this.checkName(name, "vd", id);
    v.name = name.trim(); this.store.run("UPDATE virtual_dest SET name=? WHERE id=?", [v.name, id]); this.emit("change", { type: "vdest", id });
  }
  deleteVDest(id: number, actor = "system") {
    if (!this.vdests.delete(id)) throw new Error("unknown vdest");
    this.locks.delete(id);
    this.store.tx(() => { for (const t of ["vdest_level", "vlock"]) this.store.db.run(`DELETE FROM ${t} WHERE vd_id=?`, [id]); this.store.db.run("DELETE FROM virtual_dest WHERE id=?", [id]); });
    this.log(actor, "vdest.delete", { id }); this.emit("change", { type: "vdest", id });
  }
  /** Map (or with null, unmap) one level of a virtual destination to a physical router destination. */
  setVDestLevel(id: number, level: number, dest: number | null, actor = "system") {
    const v = this.vdests.get(id); if (!v) throw new Error("unknown vdest");
    if (level < 0 || level >= this.size.levels) throw new Error("bad level");
    if (dest !== null && (!Number.isInteger(dest) || dest < 0 || dest >= this.size.dests)) throw new Error(`destination ${dest + 1} out of range (1–${this.size.dests})`);
    if (dest === null) { delete v.levels[level]; this.store.run("DELETE FROM vdest_level WHERE vd_id=? AND level=?", [id, level]); }
    else { v.levels[level] = dest; this.store.run("INSERT OR REPLACE INTO vdest_level VALUES (?,?,?)", [id, level, dest]); }
    this.log(actor, "vdest.map", { id, level, dest }); this.emit("change", { type: "vdest", id });
    if (dest !== null && this.tally[level]?.[dest] === -1) this.router.interrogate?.(level, dest).catch(() => {});
  }

  /** Repoint one level of a virtual source; reroutes all subscribed destinations (diff only), skipping held ones. */
  repoint(vsId: number, level: number, target: Target | null, actor = "system") {
    const v = this.vsources.get(vsId); if (!v) throw new Error("unknown vsource");
    if (level < 0 || level >= this.size.levels) throw new Error("bad level");
    if (target) { const err = this.checkMapping(vsId, level, target); if (err) throw new Error(err); }
    if (target) v.levels[level] = target; else delete v.levels[level];
    if (target) this.store.run("INSERT OR REPLACE INTO vsource_level VALUES (?,?,?,?)", [vsId, level, target.t, target.t === "p" ? target.port : target.id]);
    else this.store.run("DELETE FROM vsource_level WHERE vs_id=? AND level=?", [vsId, level]);
    const deps = this.dependents(vsId, level);
    const rerouted: { dest: number; src: number }[] = [], held: { dest: number; reason: string }[] = [];
    for (const [k, sub] of this.subs) {
      const [dest, l] = k.split(":").map(Number);
      if (l !== level || !deps.has(sub)) continue;
      const src = this.resolve(sub, level); if (src === null) continue;
      const h = this.holdReason(dest, actor, level);
      if (h) { held.push({ dest, reason: h }); continue; }
      this.diverged.delete(k); this.saveSub(dest, level);
      if (this.tally[level][dest] !== src) { this.route(level, dest, src); rerouted.push({ dest, src }); }
    }
    this.log(actor, "vsource.repoint", { vsId, level, target, rerouted: rerouted.length, held });
    this.emit("change", { type: "repoint", vsId, level, rerouted, held });
    return { rerouted, held };
  }

  // ---------- locks ----------
  /** Hold reason for a physical dest/level: locked/protected if any virtual destination using it is. */
  holdReason(dest: number, actor: string, level?: number): string | null {
    for (const v of this.vdests.values()) {
      if (!this.locks.has(v.id)) continue;
      if (Object.entries(v.levels).some(([l, d]) => d === dest && (level === undefined || +l === level))) { const h = this.holdReasonV(v.id, actor); if (h) return h; }
    }
    return null;
  }
  holdReasonV(vd: number, actor: string): string | null {
    const l = this.locks.get(vd); if (!l) return null;
    if (l.mode === "lock") return `locked by ${l.owner}`;
    if (l.owner !== actor) return `protected by ${l.owner}`;
    return null;
  }
  setLock(dest: number, mode: Lock["mode"] | null, owner: string) {
    if (!this.vdests.has(dest)) throw new Error("unknown virtual destination");
    const cur = this.locks.get(dest);
    if (cur && cur.owner !== owner && mode !== null) throw new Error(`already ${cur.mode}ed by ${cur.owner}`);
    if (mode) { this.locks.set(dest, { mode, owner }); this.store.run("INSERT OR REPLACE INTO vlock VALUES (?,?,?)", [dest, mode, owner]); }
    else { this.locks.delete(dest); this.store.run("DELETE FROM vlock WHERE vd_id=?", [dest]); }
    this.log(owner, mode ? `dest.${mode}` : "dest.unlock", { dest });
    this.emit("change", { type: "lock", dest });
  }

  // ---------- take ----------
  /**
   * Route a virtual source to a virtual destination. Each level maps through both sides: dest level → physical dest,
   * source level → (resolved) physical source. Levels missing on either side are skipped and reported. Taken levels subscribe.
   */
  takeV(vdId: number, vsId: number, levels: number[] | undefined, actor: string): VTakeResult {
    const vd = this.vdests.get(vdId); if (!vd) throw new Error("unknown virtual destination");
    const vs = this.vsources.get(vsId); if (!vs) throw new Error("unknown virtual source");
    const res: VTakeResult = { routed: [], held: [], skipped: [] };
    const lv = levels ?? this.levels.map((_, i) => i).filter((l) => vd.levels[l] !== undefined || this.resolve(vsId, l) !== null);
    const h = this.holdReasonV(vdId, actor);
    for (const level of lv) {
      const dest = vd.levels[level], src = this.resolve(vsId, level);
      if (dest === undefined) { res.skipped.push({ level, reason: `${vd.name} has no ${this.levels[level]} destination` }); continue; }
      if (src === null) { res.skipped.push({ level, reason: `${vs.name} has no ${this.levels[level]} source` }); continue; }
      if (h) { res.held.push({ level, reason: h }); continue; }
      const k = key(dest, level);
      this.subs.set(k, vsId); this.diverged.delete(k); this.saveSub(dest, level);
      this.route(level, dest, src);
      res.routed.push({ level, dest, src });
    }
    this.log(actor, "take", { vdest: vdId, vsource: vsId, ...res });
    this.emit("change", { type: "take", vdest: vdId, ...res });
    return res;
  }

  /**
   * Take a source to a destination on the given levels (default: all levels the source defines).
   * Physical source: breaks any subscription on the taken levels (design answer 5).
   * Virtual source: subscribes the taken levels to it.
   */
  /** Physical-level take (used internally and by tests); the API routes virtual → virtual via takeV. */
  take(dest: number, source: Target, levels: number[] | undefined, actor: string): TakeResult {
    if (dest < 0 || dest >= this.size.dests) throw new Error("dest out of range");
    if (source.t === "p" && (source.port < 0 || source.port >= this.size.sources)) throw new Error("source out of range");
    if (source.t === "v" && !this.vsources.has(source.id)) throw new Error("unknown vsource");
    const lv = levels ?? (source.t === "p" ? this.levels.map((_, i) => i) : Object.keys(this.vsources.get(source.id)!.levels).map(Number));
    const res: TakeResult = { routed: [], held: [], unresolved: [] };
    const h = this.holdReason(dest, actor);
    for (const level of lv) {
      if (h) { res.held.push({ level, reason: h }); continue; }
      const src = source.t === "p" ? source.port : this.resolve(source.id, level);
      if (src === null) { res.unresolved.push(level); continue; }
      const k = key(dest, level);
      if (source.t === "p") this.subs.delete(k); else this.subs.set(k, source.id);
      this.diverged.delete(k); this.saveSub(dest, level);
      this.route(level, dest, src);
      res.routed.push({ level, src });
    }
    this.log(actor, "take", { dest, source, ...res });
    this.emit("change", { type: "take", dest, ...res });
    return res;
  }

  unsubscribe(dest: number, level: number, actor: string) {
    const k = key(dest, level); this.subs.delete(k); this.diverged.delete(k); this.saveSub(dest, level);
    this.log(actor, "unsubscribe", { dest, level }); this.emit("change", { type: "sub", dest, level });
  }
  /** Acknowledge a divergence: 'reassert' reroutes to the subscribed source; 'release' drops the subscription. */
  resolveDivergence(dest: number, level: number, action: "reassert" | "release", actor: string) {
    const k = key(dest, level); const vs = this.subs.get(k); if (vs === undefined) throw new Error("no subscription");
    if (action === "release") return this.unsubscribe(dest, level, actor);
    const src = this.resolve(vs, level); this.diverged.delete(k); this.saveSub(dest, level);
    if (src !== null) this.route(level, dest, src);
    this.emit("change", { type: "sub", dest, level });
  }

  private route(level: number, dest: number, src: number) {
    const k = key(dest, level);
    const prev = this.pending.get(k); if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.pending.delete(k);
      this.emit("change", { type: "alert", severity: "error", message: `Route ${this.levels[level]} dest ${dest + 1} ← src ${src + 1} not confirmed in ${this.confirmTimeoutMs} ms` });
    }, this.confirmTimeoutMs);
    timer.unref?.();
    this.pending.set(k, { src, timer });
    this.router.connectXpt(level, dest, src).catch((e) => this.emit("change", { type: "alert", severity: "error", message: `send failed: ${e.message}` }));
  }

  // ---------- router feedback ----------
  onConnected(level: number, dest: number, src: number) {
    if (!this.tally[level]) return;
    if (dest >= this.size.dests || src >= this.size.sources) this.noteOutOfRange(dest, src);
    if (dest >= this.size.dests) return;
    const k = key(dest, level);
    this.tally[level][dest] = src;
    const p = this.pending.get(k);
    if (p && p.src === src) { clearTimeout(p.timer); this.pending.delete(k); this.emit("change", { type: "tally", level, dest, src, confirmed: true }); return; }
    this.checkDivergence(dest, level, src, "external");
    this.emit("change", { type: "tally", level, dest, src, confirmed: false });
  }

  onDump(level: number, firstDest: number, srcs: number[]) {
    srcs.forEach((s, i) => { const d = firstDest + i; if (d >= this.size.dests || s >= this.size.sources) this.noteOutOfRange(d, s); if (d < this.size.dests && this.tally[level]) { this.tally[level][d] = s; this.checkDivergence(d, level, s, "resync"); } });
    this.emit("change", { type: "dump", level });
  }

  private noteOutOfRange(dest: number, src: number) {
    const o = this.outOfRange, first = o.dests === 0;
    o.dests++; o.maxDest = Math.max(o.maxDest, dest); o.maxSrc = Math.max(o.maxSrc, src);
    if (first) this.emit("change", { type: "alert", severity: "warn", message: `Router reported dest ${dest + 1} / src ${src + 1}, beyond the configured ${this.size.dests}×${this.size.sources} matrix — check Configuration → Router size` });
  }

  private checkDivergence(dest: number, level: number, src: number, why: string) {
    const k = key(dest, level); const vs = this.subs.get(k);
    if (vs === undefined || this.pending.has(k)) return;
    const want = this.resolve(vs, level);
    if (want === null || want === src) { if (this.diverged.delete(k)) this.saveSub(dest, level); return; }
    if (this.policy === "follow") { this.subs.delete(k); this.diverged.delete(k); this.saveSub(dest, level); this.log("router", "external.follow", { dest, level, src }); return; }
    if (this.policy === "reassert" && !this.holdReason(dest, "router", level)) { this.route(level, dest, want); this.log("router", "external.reassert", { dest, level, src, want }); return; }
    if (!this.diverged.has(k)) {
      this.diverged.add(k); this.saveSub(dest, level);
      this.log("router", "external.diverged", { dest, level, src, want, why });
      this.emit("change", { type: "alert", severity: "warn", message: `${this.levels[level]} dest ${dest + 1}: external change to src ${src + 1}, subscription to ${this.vsources.get(vs)?.name} diverged`, dest, level });
    }
  }

  setRouterUp(up: boolean) { this.routerUp = up; this.emit("change", { type: "router", up }); }

  snapshot() {
    return {
      size: this.size, levels: this.levels, tally: this.tally, policy: this.policy, routerUp: this.routerUp,
      vsources: [...this.vsources.values()], vdests: [...this.vdests.values()], matrix: this.matrix, outOfRange: this.outOfRange,
      subs: Object.fromEntries(this.subs), diverged: [...this.diverged],
      locks: Object.fromEntries(this.locks), pending: [...this.pending.keys()],
    };
  }
}
