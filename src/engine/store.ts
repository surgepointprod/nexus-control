import fs from "node:fs";
import path from "node:path";
import initSqlJs, { Database } from "sql.js";

const SCHEMA = `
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

/** SQLite persistence via sql.js (WASM; no native build needed). Writes the DB file debounced. */
export class Store {
  private timer?: NodeJS.Timeout;
  private constructor(public db: Database, private file?: string) {
    db.run(SCHEMA);
    // v3 columns: logical source vs virtual (combination) source; optional level override on a reference ("MIC3.A1")
    for (const sql of ["ALTER TABLE virtual_source ADD COLUMN kind TEXT", "ALTER TABLE vsource_level ADD COLUMN from_level INTEGER",
      // v4: subscriptions (kind "bus") — description and the levels they carry (JSON array)
      "ALTER TABLE virtual_source ADD COLUMN description TEXT", "ALTER TABLE virtual_source ADD COLUMN carries TEXT",
      // v0.9: named, revocable API tokens (Companion etc.) alongside login sessions
      "ALTER TABLE token ADD COLUMN name TEXT", "ALTER TABLE token ADD COLUMN kind TEXT", "ALTER TABLE token ADD COLUMN last_used INTEGER",
      // v0.10 (schema 6): logical UMD label per source / virtual (TSL)
      "ALTER TABLE virtual_source ADD COLUMN umd TEXT"]) { try { db.run(sql); } catch { /* already there */ } }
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
