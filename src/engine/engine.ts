import { AlertGrouper } from "./alerts.js";
import { EventEmitter } from "node:events";
import { Store } from "./store.js";

/** p = a physical Ultrix source number (logical Sources); v = another source by id, optionally taking a different level of it. */
export type Target = { t: "p"; port: number } | { t: "v"; id: number; level?: number };
/** kind "source": a logical source — name + per-level Ultrix source ID. kind "virtual": a combination source whose levels
 *  reference other sources/virtuals by name (e.g. V = CAM1, A1 = MIC3). Both share one id/name space. */
/** kind "bus": a Magnum-style Subscription — a named logical bus with no physical port. Its levels are set by routing a
 *  source into it (each level references another source/virtual/subscription), and destinations can follow it. */
export type SourceKind = "source" | "virtual" | "bus";
export interface VSource { id: number; name: string; kind: SourceKind; levels: Record<number, Target>; description?: string; carries?: number[]; /** logical UMD label (TSL); empty = use the name */ umd?: string }
export interface VDest { id: number; name: string; levels: Record<number, number> }
export interface Lock { mode: "lock" | "protect"; owner: string }
export interface VTakeResult { followed?: { level: number; dest: number }[]; routed: { level: number; dest: number; src: number }[]; held: { level: number; reason: string }[]; skipped: { level: number; reason: string }[] }
export const SCHEMA_VERSION = 6;
export type Policy = "flag" | "follow" | "reassert";
export interface RouterPort { connectXpt(level: number, dest: number, src: number): Promise<void>; interrogate?(level: number, dest: number): Promise<void> }
export interface TakeResult { routed: { level: number; src: number }[]; held: { level: number; reason: string }[]; unresolved: number[] }

export const MAX_DEPTH = 8;
const key = (dest: number, level: number) => `${dest}:${level}`;

/**
 * Routing engine: physical tally mirror, virtuals (per-level mapping, may point at other
 * virtuals), subscriptions (dest+level follows a virtual), locks/protects,
 * pending→confirmed route state and external-change divergence handling.
 */
export class Engine extends EventEmitter {
  levels: string[];
  tally: number[][];
  vsources = new Map<number, VSource>();
  /** "follows": physical dest:level -> id of the source / virtual / subscription it tracks. (Historically called
   *  "subscriptions"; the DB table and the snapshot key keep the name `subs` for compatibility. User-facing
   *  "Subscriptions" are the kind "bus" sources.) */
  subs = new Map<string, number>();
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
  private loadSources() {
    this.vsources.clear();
    for (const r of this.store.all("SELECT id, name, kind, description, carries, umd FROM virtual_source")) {
      const kind: SourceKind = r.kind === "virtual" || r.kind === "bus" ? r.kind : "source";
      const v: VSource = { id: r.id, name: r.name, kind, levels: {} };
      if (kind !== "bus" && r.umd) v.umd = r.umd;
      if (kind === "bus") { v.description = r.description ?? ""; v.carries = r.carries ? JSON.parse(r.carries) : this.levels.map((_, i) => i); }
      this.vsources.set(r.id, v); this.nextVs = Math.max(this.nextVs, r.id + 1);
    }
    for (const r of this.store.all("SELECT * FROM vsource_level")) {
      const v = this.vsources.get(r.vs_id); if (!v) continue;
      v.levels[r.level] = r.kind === "v" ? (r.from_level === null || r.from_level === undefined ? { t: "v", id: r.ref } : { t: "v", id: r.ref, level: r.from_level }) : { t: "p", port: r.ref };
    }
  }
  private load() {
    this.loadSources();
    for (const r of this.store.all("SELECT * FROM subscription")) { this.subs.set(key(r.dest, r.level), r.vs_id); if (r.status === "diverged") this.diverged.add(key(r.dest, r.level)); }
    const setting = (k: string) => this.store.all("SELECT value FROM setting WHERE key=?", [k])[0]?.value as string | undefined;
    const p = setting("policy"); if (p) this.policy = p as Policy;
    const sz = setting("size"); if (sz) { const j = JSON.parse(sz); this.resize(j.sources, j.dests); this.matrix = j.matrix ?? 0; }
    const ver = Number(setting("schema_version") ?? 0);
    if (!ver) this.migrateV1();
    if (ver < 3) this.migrateV3();
    if (ver && ver < 4) { this.store.run("INSERT OR REPLACE INTO setting VALUES ('schema_version', ?)", [String(SCHEMA_VERSION)]); this.log("system", "migrate.v4", { subscriptions: "added (description/carries columns)" }); }
    for (const r of this.store.all("SELECT id, name FROM virtual_dest")) { this.vdests.set(r.id, { id: r.id, name: r.name, levels: {} }); this.nextVd = Math.max(this.nextVd, r.id + 1); }
    for (const r of this.store.all("SELECT * FROM vdest_level")) { const v = this.vdests.get(r.vd_id); if (v) v.levels[r.level] = r.dest; }
    for (const r of this.store.all("SELECT * FROM vlock")) this.locks.set(r.vd_id, { mode: r.mode, owner: r.owner });
    if (ver && ver < 5) this.migrateV5();
    if (ver && ver < 6) { this.store.run("INSERT OR REPLACE INTO setting VALUES ('schema_version', ?)", [String(SCHEMA_VERSION)]); this.log("system", "migrate.v6", { umd: "added UMD name column (empty = source name)" }); }
  }

  /** Human-readable notes from the last schema migration (shown once in the UI and logged). */
  notices: string[] = [];

  /**
   * v4 → v5: Sources and Destinations carry ONE Ultrix ID (used on every level they are mapped on).
   * Equal per-level IDs simply collapse. A Source with differing IDs keeps its V ID (or its first level's) on all its
   * levels, and a new Virtual "<name> MIX" captures the old mixed mapping (other levels point at a Source with that
   * ID, created as "<name> <level>" if none exists); follows and virtual references move to the MIX virtual so routing
   * is unchanged. A Destination with differing IDs keeps its V ID; each differing level becomes its own Destination
   * "<name> <level>" (mapped on that level only, lock copied).
   */
  private migrateV5() {
    const notes: string[] = [];
    const L = (l: number) => this.levels[l];
    const portOf = (t?: Target) => t?.t === "p" ? t.port : undefined;
    const srcNames = () => new Set([...this.vsources.values()].map((x) => x.name.toLowerCase()));
    const uniq = (name: string, taken: Set<string>) => { let n = name; while (taken.has(n.toLowerCase())) n += "'"; return n; };
    this.store.tx(() => {
      const db = this.store.db;
      const setLevel = (vs: number, l: number, t: Target) => { db.run("DELETE FROM vsource_level WHERE vs_id=? AND level=?", [vs, l]); db.run("INSERT INTO vsource_level (vs_id, level, kind, ref, from_level) VALUES (?,?,?,?,?)", [vs, l, t.t, t.t === "p" ? t.port : t.id, t.t === "v" ? t.level ?? null : null]); this.vsources.get(vs)!.levels[l] = t; };
      const newSource = (name: string, kind: SourceKind) => { const v: VSource = { id: this.nextVs++, name, kind, levels: {} }; db.run("INSERT INTO virtual_source (id, name, kind) VALUES (?,?,?)", [v.id, name, kind]); this.vsources.set(v.id, v); return v; };
      for (const v of [...this.vsources.values()]) {
        if (v.kind !== "source") continue;
        const ent = Object.entries(v.levels).map(([l, t]) => [+l, portOf(t)] as [number, number | undefined]).filter(([, p]) => p !== undefined) as [number, number][];
        if (new Set(ent.map(([, p]) => p)).size <= 1) continue;
        const keep = portOf(v.levels[0]) ?? ent[0][1];
        const mix = newSource(uniq(`${v.name} MIX`, srcNames()), "virtual");
        const made: string[] = [];
        for (const [l, p] of ent) {
          if (p === keep) { setLevel(mix.id, l, { t: "v", id: v.id }); continue; }
          let s = [...this.vsources.values()].find((x) => x.kind === "source" && x.id !== v.id && portOf(x.levels[l]) === p && Object.values(x.levels).every((t) => portOf(t) === p));
          if (!s) { s = newSource(uniq(`${v.name} ${L(l)}`, srcNames()), "source"); setLevel(s.id, l, { t: "p", port: p }); made.push(`${s.name} (#${p + 1} on ${L(l)})`); }
          setLevel(mix.id, l, { t: "v", id: s.id });
        }
        for (const [l] of ent) setLevel(v.id, l, { t: "p", port: keep });
        // keep routing identical: whatever followed / referenced the old mixed source now follows the MIX virtual
        let moved = 0;
        for (const [k, id] of this.subs) if (id === v.id) { this.subs.set(k, mix.id); const [d, l] = k.split(":"); db.run("UPDATE subscription SET vs_id=? WHERE dest=? AND level=?", [mix.id, +d, +l]); moved++; }
        for (const x of this.vsources.values()) if (x.id !== mix.id) for (const [l, t] of Object.entries(x.levels)) if (t.t === "v" && t.id === v.id) { setLevel(x.id, +l, { ...t, id: mix.id }); moved++; }
        notes.push(`Source "${v.name}" had mixed Ultrix IDs (${ent.map(([l, p]) => `${L(l)}=#${p + 1}`).join(", ")}): now #${keep + 1} on all its levels; Virtual "${mix.name}" keeps the old mapping${made.length ? `, new source(s) ${made.join(", ")}` : ""}${moved ? `; ${moved} follow(s)/reference(s) moved to "${mix.name}"` : ""}.`);
      }
      const dnames = new Set([...this.vdests.values()].map((x) => x.name.toLowerCase()));
      for (const d of [...this.vdests.values()]) {
        const ent = Object.entries(d.levels).map(([l, p]) => [+l, p] as [number, number]);
        if (new Set(ent.map(([, p]) => p)).size <= 1) continue;
        const keep = d.levels[0] ?? ent[0][1]; const made: string[] = [];
        for (const [l, p] of ent) {
          if (p === keep) continue;
          const nd: VDest = { id: this.nextVd++, name: uniq(`${d.name} ${L(l)}`, dnames), levels: { [l]: p } }; dnames.add(nd.name.toLowerCase());
          db.run("INSERT INTO virtual_dest VALUES (?,?)", [nd.id, nd.name]); db.run("INSERT INTO vdest_level VALUES (?,?,?)", [nd.id, l, p]);
          const lk = this.locks.get(d.id); if (lk) { this.locks.set(nd.id, { ...lk }); db.run("INSERT OR REPLACE INTO vlock VALUES (?,?,?)", [nd.id, lk.mode, lk.owner]); }
          this.vdests.set(nd.id, nd); made.push(`${nd.name} (#${p + 1})`);
          delete d.levels[l]; db.run("DELETE FROM vdest_level WHERE vd_id=? AND level=?", [d.id, l]);
        }
        notes.push(`Destination "${d.name}" had mixed Ultrix IDs (${ent.map(([l, p]) => `${L(l)}=#${p + 1}`).join(", ")}): keeps #${keep + 1}; split out ${made.join(", ")}.`);
      }
      db.run("INSERT OR REPLACE INTO setting VALUES ('schema_version', ?)", [String(SCHEMA_VERSION)]);
    });
    this.notices = notes;
    this.log("system", "migrate.v5", { ultrixId: "single per source/destination", changes: notes });
  }

  /**
   * v1 → v2: destinations (and physical sources) become virtual. Every physical destination that existed in v1 becomes
   * "DST nnn" mapped 1:1 on all levels, every physical source becomes "SRC nnn" (unless a virtual already has that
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
          this.store.db.run("INSERT INTO virtual_source (id, name, kind) VALUES (?,?,?)", [vs, name, "source"]);
          for (let l = 0; l < this.size.levels; l++) this.store.db.run("INSERT INTO vsource_level (vs_id, level, kind, ref) VALUES (?,?,?,?)", [vs, l, "p", s]);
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
    if (had) this.loadSources();
    this.log("system", "migrate.v2", { migrated: had });
  }

  /**
   * v2 → v3: split "virtuals" into logical Sources (every level an Ultrix number) and Virtuals (levels
   * reference other sources). A mixed one becomes a Virtual Source; each of its Ultrix-number levels is re-pointed at the
   * logical source that already has that number on that level, or at a new logical source "<name> <level>".
   */
  private migrateV3() {
    const all = [...this.vsources.values()];
    const kindOf = (v: VSource): SourceKind => v.kind === "bus" ? "bus" : Object.values(v.levels).some((t) => t.t === "v") ? "virtual" : "source";
    this.store.tx(() => {
      for (const v of all) { v.kind = kindOf(v); this.store.db.run("UPDATE virtual_source SET kind=? WHERE id=?", [v.kind, v.id]); }
      for (const v of all) {
        if (v.kind !== "virtual") continue;
        for (const [ls, t] of Object.entries(v.levels)) {
          if (t.t !== "p") continue; const l = +ls;
          let src = all.find((x) => x.kind === "source" && x.levels[l]?.t === "p" && (x.levels[l] as any).port === t.port);
          if (!src) {
            let name = `${v.name} ${this.levels[l]}`; while (all.some((x) => x.name.toLowerCase() === name.toLowerCase())) name += "'";
            src = { id: this.nextVs++, name, kind: "source", levels: { [l]: t } }; all.push(src); this.vsources.set(src.id, src);
            this.store.db.run("INSERT INTO virtual_source (id, name, kind) VALUES (?,?,?)", [src.id, name, "source"]);
            this.store.db.run("INSERT OR REPLACE INTO vsource_level (vs_id, level, kind, ref, from_level) VALUES (?,?,?,?,NULL)", [src.id, l, "p", t.port]);
          }
          v.levels[l] = { t: "v", id: src.id };
          this.store.db.run("INSERT OR REPLACE INTO vsource_level (vs_id, level, kind, ref, from_level) VALUES (?,?,?,?,NULL)", [v.id, l, "v", src.id]);
        }
      }
      this.store.db.run("INSERT OR REPLACE INTO setting VALUES ('schema_version', ?)", [String(SCHEMA_VERSION)]);
    });
    this.log("system", "migrate.v3", { sources: all.filter((v) => v.kind === "source").length, virtual: all.filter((v) => v.kind === "virtual").length });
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
  log(actor: string, action: string, detail: unknown) {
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
    return t.t === "p" ? t.port : this.resolve(t.id, t.level ?? level, depth + 1);
  }
  /** Would mapping vsId.level -> target create a cycle or exceed max depth? */
  checkMapping(vsId: number, level: number, target: Target): string | null {
    const self = this.vsources.get(vsId), kind = self?.kind;
    if (kind === "bus" && !self!.carries!.includes(level)) return `${self!.name} does not carry ${this.levels[level]}`;
    if (target.t === "p") {
      if (kind === "bus") return "route a source into a bus by name, not an Ultrix number";
      if (kind === "virtual") return "a virtual's levels reference a source name, not an Ultrix number";
      return target.port >= 0 && target.port < this.size.sources ? null : "source out of range";
    }
    if (kind === "source") return "a source's levels are Ultrix source numbers (build combinations under Virtuals)";
    if (!this.vsources.has(target.id)) return "unknown source";
    if (target.level !== undefined && (target.level < 0 || target.level >= this.size.levels)) return "bad level";
    let cur: Target | undefined = target, lvl = level, depth = 1;
    const seen = new Set([`${vsId}:${level}`]);
    while (cur && cur.t === "v") {
      lvl = cur.level ?? lvl;
      if (cur.id === vsId || seen.has(`${cur.id}:${lvl}`)) return `cycle: ${this.vsources.get(cur.id)?.name} already in chain`;
      seen.add(`${cur.id}:${lvl}`);
      if (++depth > MAX_DEPTH) return `resolution chain deeper than ${MAX_DEPTH}`;
      cur = this.vsources.get(cur.id)?.levels[lvl];
    }
    return null;
  }
  /** "id:level" of every source level whose resolution passes through vsId's `level` (including itself) */
  private dependents(vsId: number, level: number): Set<string> {
    const out = new Set([`${vsId}:${level}`]); let grew = true;
    while (grew) {
      grew = false;
      for (const v of this.vsources.values()) for (const [ls, t] of Object.entries(v.levels)) {
        const k = `${v.id}:${ls}`;
        if (t.t === "v" && !out.has(k) && out.has(`${t.id}:${t.level ?? +ls}`)) { out.add(k); grew = true; }
      }
    }
    return out;
  }

  // ---------- virtual CRUD ----------
  createVSource(name: string, levels: Record<number, Target> = {}, actor = "system", kind?: SourceKind, bus?: { description?: string; carries?: number[] }): VSource {
    this.checkName(name, "vs"); name = name.trim();
    const k: SourceKind = kind ?? (Object.values(levels).some((t) => t.t === "v") ? "virtual" : "source");
    const v: VSource = { id: this.nextVs++, name, kind: k, levels: {} };
    if (k === "bus") { v.description = bus?.description ?? ""; v.carries = this.checkCarries(bus?.carries); }
    this.vsources.set(v.id, v);
    this.store.run("INSERT INTO virtual_source (id, name, kind, description, carries) VALUES (?,?,?,?,?)", [v.id, name, k, v.description ?? null, v.carries ? JSON.stringify(v.carries) : null]);
    for (const [l, t] of Object.entries(levels)) this.repoint(v.id, +l, t, actor);
    this.log(actor, "vsource.create", { id: v.id, name });
    this.emit("change", { type: "vsource", id: v.id });
    return v;
  }
  private checkCarries(c?: number[]) {
    if (c === undefined) return this.levels.map((_, i) => i);
    const out = [...new Set(c)].sort((a, b) => a - b);
    if (!out.length || out.some((l) => !Number.isInteger(l) || l < 0 || l >= this.size.levels)) throw new Error("a bus must carry at least one valid level");
    return out;
  }
  createSubscription(name: string, o: { description?: string; carries?: number[] } = {}, actor = "system") { return this.createVSource(name, {}, actor, "bus", o); }
  /** Edit a subscription's description / carried levels. Dropping a level clears what was routed into it on that level. */
  updateSubscription(id: number, o: { description?: string; carries?: number[] }, actor = "system") {
    const v = this.vsources.get(id); if (!v || v.kind !== "bus") throw new Error("unknown bus");
    if (o.description !== undefined) v.description = String(o.description);
    if (o.carries !== undefined) { const c = this.checkCarries(o.carries); for (const l of v.carries!) if (!c.includes(l) && v.levels[l]) this.repoint(id, l, null, actor); v.carries = c; }
    this.store.run("UPDATE virtual_source SET description=?, carries=? WHERE id=?", [v.description ?? "", JSON.stringify(v.carries), id]);
    this.log(actor, "subscription.update", { id, ...o }); this.emit("change", { type: "vsource", id });
  }
  /**
   * Route a source (or virtual / another subscription) into a subscription. Every destination following the
   * subscription — directly or through nesting (sub → sub, virtual → sub) — is rerouted per level. Held (locked /
   * protected) destinations are reported in one grouped alert per destination.
   */
  routeToSubscription(busId: number, srcId: number, levels: number[] | undefined, actor: string) {
    const bus = this.vsources.get(busId); if (!bus || bus.kind !== "bus") throw new Error("unknown bus");
    const vs = this.vsources.get(srcId); if (!vs) throw new Error("unknown source");
    const has = (l: number) => vs.levels[l] !== undefined || (vs.kind === "bus" && vs.carries!.includes(l));
    const lv = levels ?? bus.carries!.filter(has);
    const res = { routed: [] as { level: number; dest: number; src: number }[], held: [] as { level: number; reason: string }[], skipped: [] as { level: number; reason: string }[], rerouted: [] as { level: number; dest: number; src: number }[], heldDests: [] as { level: number; dest: number; reason: string }[] };
    // validate the whole take first (cycles) so nothing half-applies
    for (const l of lv) if (bus.carries!.includes(l) && has(l)) { const e = this.checkMapping(busId, l, { t: "v", id: srcId }); if (e) throw new Error(e); }
    for (const l of lv) {
      if (!bus.carries!.includes(l)) { res.skipped.push({ level: l, reason: `${bus.name} does not carry ${this.levels[l]}` }); continue; }
      if (!has(l)) { res.skipped.push({ level: l, reason: `${vs.name} has no ${this.levels[l]} source` }); continue; }
      const r = this.repoint(busId, l, { t: "v", id: srcId }, actor);
      res.routed.push({ level: l, dest: -1, src: this.resolve(srcId, l) ?? -1 });
      for (const x of r.rerouted) res.rerouted.push({ level: l, ...x });
      for (const h of r.held) {
        res.heldDests.push({ level: l, ...h });
        this.alerts.add("subheld", "warn", this.destLabel(h.dest, l), l, `${bus.name}|${h.reason}`, (d, rr) => `${d} held on ${rr} (${h.reason}) — not following ${bus.name} → ${vs.name}`);
      }
    }
    this.log(actor, "subscription.route", { bus: busId, vsource: srcId, routed: res.routed.length, rerouted: res.rerouted.length, held: res.heldDests.length });
    this.emit("change", { type: "take", bus: busId, ...res });
    return res;
  }
  /** Following a level that ends at an empty subscription level: the follow is set up and routes once something is routed in. */
  private endsAtEmptyBus(vsId: number, level: number, depth = 0): boolean {
    const v = this.vsources.get(vsId); if (!v || depth > MAX_DEPTH) return false;
    const t = v.levels[level];
    if (!t) return v.kind === "bus" && v.carries!.includes(level);
    return t.t === "v" && this.endsAtEmptyBus(t.id, t.level ?? level, depth + 1);
  }
  /** Set (or with "" clear) a source / virtual's UMD label. Buses have none: they show what is routed into them. */
  setUmd(id: number, umd: string, actor = "system") {
    const v = this.vsources.get(id); if (!v) throw new Error("unknown vsource");
    if (v.kind === "bus") throw new Error("a bus shows the UMD name of what is routed into it");
    const t = String(umd ?? "").trim().slice(0, 64);
    if ((v.umd ?? "") === t) return;
    if (t) v.umd = t; else delete v.umd;
    this.store.run("UPDATE virtual_source SET umd=? WHERE id=?", [t || null, id]);
    this.log(actor, "vsource.umd", { id, umd: t }); this.emit("change", { type: "vsource", id });
  }
  /** The label a UMD shows for a source: its UMD name, else its name; a bus shows what is routed into it (first carried level). */
  umdName(id: number | null | undefined, depth = 0): string {
    const v = id == null ? undefined : this.vsources.get(id); if (!v || depth > MAX_DEPTH) return "";
    if (v.kind === "bus") { for (const l of v.carries ?? []) { const t = v.levels[l]; if (t?.t === "v") return this.umdName(t.id, depth + 1); } return ""; }
    return v.umd || v.name;
  }
  /** id plus every source / virtual / bus it is built from or carries (what gets tally when it is on air) */
  upstream(id: number, out = new Set<number>(), depth = 0): Set<number> {
    if (out.has(id) || depth > MAX_DEPTH * 4) return out;
    const v = this.vsources.get(id); if (!v) return out;
    out.add(id);
    for (const t of Object.values(v.levels)) if (t.t === "v") this.upstream(t.id, out, depth + 1);
    return out;
  }
  renameVSource(id: number, name: string) {
    const v = this.vsources.get(id); if (!v) throw new Error("unknown vsource");
    this.checkName(name, "vs", id); name = name.trim();
    v.name = name; this.store.run("UPDATE virtual_source SET name=? WHERE id=?", [name, id]);
    this.emit("change", { type: "vsource", id });
  }
  /** What uses a source: other sources' levels that reference it, and destinations that follow it. */
  usage(id: number) {
    const refs = new Set<string>(); for (const v of this.vsources.values()) for (const t of Object.values(v.levels)) if (t.t === "v" && t.id === id) refs.add(v.name);
    const dests = new Set<string>(); for (const [k, vs] of this.subs) if (vs === id) { const [d, l] = k.split(":").map(Number); dests.add(this.destLabel(d, l)); }
    return { refs: [...refs], dests: [...dests] };
  }
  /** force: release followers (their routes stay as they are) and clear levels referencing it, then delete. */
  deleteVSource(id: number, actor = "system", force = false) {
    const u = this.usage(id);
    if (!force) {
      if (u.refs.length) throw Object.assign(new Error(`in use: referenced by ${u.refs.join(", ")}`), { inUse: u });
      if (u.dests.length) throw Object.assign(new Error(`in use: followed by ${u.dests.join(", ")}`), { inUse: u });
    } else {
      for (const v of this.vsources.values()) for (const [l, t] of Object.entries(v.levels)) if (t.t === "v" && t.id === id) this.repoint(v.id, +l, null, actor);
      for (const [k, vs] of [...this.subs]) if (vs === id) { const [d, l] = k.split(":").map(Number); this.subs.delete(k); this.diverged.delete(k); this.saveSub(d, l); }
    }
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

  /** Repoint one level of a virtual; reroutes all subscribed destinations (diff only), skipping held ones. */
  repoint(vsId: number, level: number, target: Target | null, actor = "system") {
    const v = this.vsources.get(vsId); if (!v) throw new Error("unknown vsource");
    if (level < 0 || level >= this.size.levels) throw new Error("bad level");
    if (target) { const err = this.checkMapping(vsId, level, target); if (err) throw new Error(err); }
    if (target) v.levels[level] = target; else delete v.levels[level];
    if (target) this.store.run("INSERT OR REPLACE INTO vsource_level (vs_id, level, kind, ref, from_level) VALUES (?,?,?,?,?)", [vsId, level, target.t, target.t === "p" ? target.port : target.id, target.t === "v" && target.level !== undefined ? target.level : null]);
    else this.store.run("DELETE FROM vsource_level WHERE vs_id=? AND level=?", [vsId, level]);
    const deps = this.dependents(vsId, level);
    const rerouted: { dest: number; src: number }[] = [], held: { dest: number; reason: string }[] = [];
    for (const [k, sub] of this.subs) {
      const [dest, l] = k.split(":").map(Number);
      if (!deps.has(`${sub}:${l}`)) continue; // a level override can make another level depend on this one
      const src = this.resolve(sub, l); if (src === null) continue;
      const h = this.holdReason(dest, actor, l);
      if (h) { held.push({ dest, reason: h }); continue; }
      this.diverged.delete(k); this.saveSub(dest, l);
      if (this.tally[l][dest] !== src) { this.route(l, dest, src); rerouted.push({ dest, src }); }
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
   * Route a virtual to a virtual destination. Each level maps through both sides: dest level → physical dest,
   * source level → (resolved) physical source. Levels missing on either side are skipped and reported. Taken levels subscribe.
   */
  takeV(vdId: number, vsId: number, levels: number[] | undefined, actor: string): VTakeResult {
    const vd = this.vdests.get(vdId); if (!vd) throw new Error("unknown virtual destination");
    const vs = this.vsources.get(vsId); if (!vs) throw new Error("unknown virtual");
    const res: VTakeResult = { routed: [], held: [], skipped: [] };
    const lv = levels ?? this.levels.map((_, i) => i).filter((l) => vd.levels[l] !== undefined || this.resolve(vsId, l) !== null || (vs.kind === "bus" && vs.carries!.includes(l)));
    const h = this.holdReasonV(vdId, actor);
    for (const level of lv) {
      const dest = vd.levels[level], src = this.resolve(vsId, level);
      if (dest === undefined) { res.skipped.push({ level, reason: `${vd.name} has no ${this.levels[level]} destination` }); continue; }
      if (src === null && !this.endsAtEmptyBus(vsId, level)) { res.skipped.push({ level, reason: `${vs.name} has no ${this.levels[level]} source` }); continue; }
      if (h) { res.held.push({ level, reason: h }); continue; }
      if (src === null) { const k = key(dest, level); this.subs.set(k, vsId); this.diverged.delete(k); this.saveSub(dest, level); (res.followed ??= []).push({ level, dest }); continue; }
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
   * Virtual: subscribes the taken levels to it.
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
    const k = key(dest, level); const vs = this.subs.get(k); if (vs === undefined) throw new Error("no bus");
    if (action === "release") return this.unsubscribe(dest, level, actor);
    const src = this.resolve(vs, level); this.diverged.delete(k); this.saveSub(dest, level);
    if (src !== null) this.route(level, dest, src);
    this.emit("change", { type: "sub", dest, level });
  }

  /** name for a physical destination on a level: the Destination that maps it, else "dest N" */
  private destLabel(dest: number, level: number) {
    for (const v of this.vdests.values()) if (v.levels[level] === dest) return v.name;
    return `dest ${dest + 1}`;
  }
  private get alerts() {
    return this._alerts ??= new AlertGrouper((a) => this.emit("change", a), () => this.levels, this.alertWindowMs);
  }
  private _alerts?: AlertGrouper;
  alertWindowMs = 600;

  private route(level: number, dest: number, src: number) {
    const k = key(dest, level);
    const prev = this.pending.get(k); if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.pending.delete(k);
      this.alerts.add("unconfirmed", "error", this.destLabel(dest, level), level, "", (d, r) => `${d}: route not confirmed on ${r} (no reply in ${this.confirmTimeoutMs} ms)`);
    }, this.confirmTimeoutMs);
    timer.unref?.();
    this.pending.set(k, { src, timer });
    this.router.connectXpt(level, dest, src).catch((e) => this.alerts.add("sendfail", "error", this.destLabel(dest, level), level, e.message, (d, r) => `${d}: send failed on ${r} — ${e.message}`));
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
      const name = this.vsources.get(vs)?.name;
      this.alerts.add("diverged", "warn", this.destLabel(dest, level), level, String(name), (d, r, n) => `${d} diverged on ${n === 1 ? r : `${n} levels (${r})`} — changed outside Nexus Control, was following ${name}`);
    }
  }

  setRouterUp(up: boolean) { this.routerUp = up; this.emit("change", { type: "router", up }); }

  snapshot() {
    return {
      size: this.size, levels: this.levels, tally: this.tally, policy: this.policy, routerUp: this.routerUp,
      vsources: [...this.vsources.values()], vdests: [...this.vdests.values()], matrix: this.matrix, outOfRange: this.outOfRange,
      subs: Object.fromEntries(this.subs), diverged: [...this.diverged], notices: this.notices,
      locks: Object.fromEntries(this.locks), pending: [...this.pending.keys()], routes: this.routes(),
    };
  }

  /**
   * What each destination is showing, resolved to names: per virtual destination and level, the physical source port
   * and the source id on it (the followed source/virtual/bus if that level follows one, else the logical Source mapped
   * to that port on that level, else null = unmapped). `vs` is the common source across all mapped levels (null if mixed
   * or unknown) — what a Companion button label shows.
   */
  routes(): Record<number, { vs: number | null; mixed: boolean; levels: Record<number, { port: number; vs: number | null }> }> {
    const byPort = new Map<string, number>();
    for (const v of this.vsources.values()) if (v.kind === "source") for (const [l, t] of Object.entries(v.levels)) if (t.t === "p" && !byPort.has(`${l}:${t.port}`)) byPort.set(`${l}:${t.port}`, v.id);
    const out: Record<number, any> = {};
    for (const d of this.vdests.values()) {
      const levels: Record<number, { port: number; vs: number | null }> = {}; const seen = new Set<number | null>();
      for (const [ls, pd] of Object.entries(d.levels)) {
        const l = +ls, port = this.tally[l]?.[pd] ?? -1;
        const sub = this.subs.get(key(pd, l));
        // a follow only counts while the router really shows it (flag policy can leave a diverged follow behind)
        const vs = sub !== undefined && this.resolve(sub, l) === port ? sub : port >= 0 ? byPort.get(`${l}:${port}`) ?? null : null;
        levels[l] = { port, vs }; seen.add(vs);
      }
      const one = seen.size === 1 ? [...seen][0] : null;
      out[d.id] = { vs: one ?? null, mixed: seen.size > 1, levels };
    }
    return out;
  }
}
