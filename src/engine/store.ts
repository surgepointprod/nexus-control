import fs from "node:fs";
import path from "node:path";
import initSqlJs, { Database } from "sql.js";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS virtual_source (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS vsource_level (vs_id INTEGER NOT NULL, level INTEGER NOT NULL, kind TEXT NOT NULL, ref INTEGER NOT NULL, PRIMARY KEY (vs_id, level));
CREATE TABLE IF NOT EXISTS subscription (dest INTEGER NOT NULL, level INTEGER NOT NULL, vs_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'ok', PRIMARY KEY (dest, level));
CREATE TABLE IF NOT EXISTS lock (dest INTEGER PRIMARY KEY, mode TEXT NOT NULL, owner TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS app_user (username TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS token (token TEXT PRIMARY KEY, username TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS route_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, detail TEXT);
CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS virtual_dest (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS vdest_level (vd_id INTEGER NOT NULL, level INTEGER NOT NULL, dest INTEGER NOT NULL, PRIMARY KEY (vd_id, level));
CREATE TABLE IF NOT EXISTS vlock (vd_id INTEGER PRIMARY KEY, mode TEXT NOT NULL, owner TEXT NOT NULL);
`;

// added columns, applied to every (also router-scoped) copy of the tables
export const COLUMNS = [
  // v3 columns: logical source vs virtual (combination) source; optional level override on a reference ("MIC3.A1")
  "ALTER TABLE virtual_source ADD COLUMN kind TEXT", "ALTER TABLE vsource_level ADD COLUMN from_level INTEGER",
  // v4: subscriptions (kind "bus") — description and the levels they carry (JSON array)
  "ALTER TABLE virtual_source ADD COLUMN description TEXT", "ALTER TABLE virtual_source ADD COLUMN carries TEXT",
  // v0.9: named, revocable API tokens (Companion etc.) alongside login sessions
  "ALTER TABLE token ADD COLUMN name TEXT", "ALTER TABLE token ADD COLUMN kind TEXT", "ALTER TABLE token ADD COLUMN last_used INTEGER",
  // v0.10 (schema 6): logical UMD label per source / virtual (TSL)
  "ALTER TABLE virtual_source ADD COLUMN umd TEXT",
];

/** What the routing engine needs from persistence (a Store, or a router-scoped view of one). */
export interface Db {
  all<T = any>(sql: string, params?: any[]): T[];
  run(sql: string, params?: any[]): void;
  tx(fn: () => void): void;
  db: { run(sql: string, params?: any[]): unknown };
}

/** Tables that belong to one router (everything the Engine reads / writes). Users, tokens etc. stay shared. */
export const ROUTER_TABLES = ["virtual_source", "vsource_level", "subscription", "lock", "setting", "virtual_dest", "vdest_level", "vlock", "route_log"];
const TABLE_RE = new RegExp(`\\b(${ROUTER_TABLES.join("|")})\\b`, "g");

/**
 * A second (third …) router's tables inside the same database file, prefixed "r<id>_". The default router keeps the
 * original, unprefixed tables, so an existing database is the default router unchanged (no data migration).
 */
export class ScopedStore implements Db {
  readonly db: { run(sql: string, params?: any[]): unknown };
  constructor(private base: Store, readonly prefix: string) {
    const rw = (sql: string) => this.rw(sql);
    this.db = { run: (sql: string, params?: any[]) => base.db.run(rw(sql), params) };
    for (const stmt of SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) {
      const m = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(stmt); if (!m || !ROUTER_TABLES.includes(m[1])) continue;
      base.db.run(this.rw(stmt));
    }
    for (const sql of COLUMNS) { const t = /ALTER TABLE (\w+)/.exec(sql)![1]; if (!ROUTER_TABLES.includes(t)) continue; try { base.db.run(this.rw(sql)); } catch { /* already there */ } }
  }
  rw(sql: string) { return sql.replace(TABLE_RE, `${this.prefix}$1`); }
  all<T = any>(sql: string, params: any[] = []): T[] { return this.base.all<T>(this.rw(sql), params); }
  run(sql: string, params: any[] = []) { this.base.run(this.rw(sql), params); }
  tx(fn: () => void) { this.base.tx(fn); }
  /** remove this router's tables (router deleted) */
  drop() { for (const t of ROUTER_TABLES) this.base.run(`DROP TABLE IF EXISTS ${this.prefix}${t}`); }
}

/** SQLite persistence via sql.js (WASM; no native build needed). Writes the DB file debounced. */
export class Store {
  private timer?: NodeJS.Timeout;
  private constructor(public db: Database, private file?: string) {
    db.run(SCHEMA);
    for (const sql of COLUMNS) { try { db.run(sql); } catch { /* already there */ } }
  }
  static async open(file?: string): Promise<Store> {
    const SQL = await initSqlJs();
    const db = file && fs.existsSync(file) ? new SQL.Database(fs.readFileSync(file)) : new SQL.Database();
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
    return new Store(db, file);
  }

  all<T = any>(sql: string, params: any[] = []): T[] {
    const st = this.db.prepare(sql); st.bind(params);
    const rows: T[] = []; while (st.step()) rows.push(st.getAsObject() as T);
    st.free(); return rows;
  }
  run(sql: string, params: any[] = []) { this.db.run(sql, params); this.dirty(); }
  tx(fn: () => void) { this.db.run("BEGIN"); try { fn(); this.db.run("COMMIT"); } catch (e) { this.db.run("ROLLBACK"); throw e; } this.dirty(); }

  private dirty() {
    if (!this.file) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 200);
  }
  flush() {
    if (!this.file) return;
    clearTimeout(this.timer);
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, Buffer.from(this.db.export()));
    fs.renameSync(tmp, this.file);
  }
}
