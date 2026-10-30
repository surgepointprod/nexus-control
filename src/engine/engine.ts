import { EventEmitter } from "node:events";
import { Store } from "./store.js";

export type Target = { t: "p"; port: number } | { t: "v"; id: number };
export interface VSource { id: number; name: string; levels: Record<number, Target> }
export interface Lock { mode: "lock" | "protect"; owner: string }
export type Policy = "flag" | "follow" | "reassert";
export interface RouterPort { connectXpt(level: number, dest: number, src: number): Promise<void> }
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
  locks = new Map<number, Lock>();
  pending = new Map<string, { src: number; timer: NodeJS.Timeout }>();
  policy: Policy = "flag";
  routerUp = false;
  confirmTimeoutMs = 2000;
  private nextVs = 1;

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
    for (const r of this.store.all("SELECT * FROM lock")) this.locks.set(r.dest, { mode: r.mode, owner: r.owner });
    const p = this.store.all("SELECT value FROM setting WHERE key='policy'")[0];
    if (p) this.policy = p.value;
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
      const h = this.holdReason(dest, actor);
      if (h) { held.push({ dest, reason: h }); continue; }
      this.diverged.delete(k); this.saveSub(dest, level);
      if (this.tally[level][dest] !== src) { this.route(level, dest, src); rerouted.push({ dest, src }); }
    }
    this.log(actor, "vsource.repoint", { vsId, level, target, rerouted: rerouted.length, held });
    this.emit("change", { type: "repoint", vsId, level, rerouted, held });
    return { rerouted, held };
  }

  // ---------- locks ----------
  holdReason(dest: number, actor: string): string | null {
    const l = this.locks.get(dest); if (!l) return null;
    if (l.mode === "lock") return `locked by ${l.owner}`;
    if (l.owner !== actor) return `protected by ${l.owner}`;
    return null;
  }
  setLock(dest: number, mode: Lock["mode"] | null, owner: string) {
    const cur = this.locks.get(dest);
    if (cur && cur.owner !== owner && mode !== null) throw new Error(`already ${cur.mode}ed by ${cur.owner}`);
    if (mode) { this.locks.set(dest, { mode, owner }); this.store.run("INSERT OR REPLACE INTO lock VALUES (?,?,?)", [dest, mode, owner]); }
    else { this.locks.delete(dest); this.store.run("DELETE FROM lock WHERE dest=?", [dest]); }
    this.log(owner, mode ? `dest.${mode}` : "dest.unlock", { dest });
    this.emit("change", { type: "lock", dest });
  }

  // ---------- take ----------
  /**
   * Take a source to a destination on the given levels (default: all levels the source defines).
   * Physical source: breaks any subscription on the taken levels (design answer 5).
   * Virtual source: subscribes the taken levels to it.
   */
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
    if (!this.tally[level] || dest >= this.size.dests) return;
    const k = key(dest, level);
    this.tally[level][dest] = src;
    const p = this.pending.get(k);
    if (p && p.src === src) { clearTimeout(p.timer); this.pending.delete(k); this.emit("change", { type: "tally", level, dest, src, confirmed: true }); return; }
    this.checkDivergence(dest, level, src, "external");
    this.emit("change", { type: "tally", level, dest, src, confirmed: false });
  }

  onDump(level: number, firstDest: number, srcs: number[]) {
    srcs.forEach((s, i) => { const d = firstDest + i; if (d < this.size.dests && this.tally[level]) { this.tally[level][d] = s; this.checkDivergence(d, level, s, "resync"); } });
    this.emit("change", { type: "dump", level });
  }

  private checkDivergence(dest: number, level: number, src: number, why: string) {
    const k = key(dest, level); const vs = this.subs.get(k);
    if (vs === undefined || this.pending.has(k)) return;
    const want = this.resolve(vs, level);
    if (want === null || want === src) { if (this.diverged.delete(k)) this.saveSub(dest, level); return; }
    if (this.policy === "follow") { this.subs.delete(k); this.diverged.delete(k); this.saveSub(dest, level); this.log("router", "external.follow", { dest, level, src }); return; }
    if (this.policy === "reassert" && !this.locks.has(dest)) { this.route(level, dest, want); this.log("router", "external.reassert", { dest, level, src, want }); return; }
    if (!this.diverged.has(k)) {
      this.diverged.add(k); this.saveSub(dest, level);
      this.log("router", "external.diverged", { dest, level, src, want, why });
      this.emit("change", { type: "alert", severity: "warn", message: `${this.levels[level]} dest ${dest + 1}: external change to src ${src + 1}, subscription to ${this.vsources.get(vs)?.name} diverged` });
    }
  }

  setRouterUp(up: boolean) { this.routerUp = up; this.emit("change", { type: "router", up }); }

  snapshot() {
    return {
      size: this.size, levels: this.levels, tally: this.tally, policy: this.policy, routerUp: this.routerUp,
      vsources: [...this.vsources.values()],
      subs: Object.fromEntries(this.subs), diverged: [...this.diverged],
      locks: Object.fromEntries(this.locks), pending: [...this.pending.keys()],
    };
  }
}
