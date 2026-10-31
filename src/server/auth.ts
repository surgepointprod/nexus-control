import crypto from "node:crypto";
import { Store } from "../engine/store.js";

/** Single local account (design answer 6). Password scrypt-hashed in SQLite; bearer tokens persisted. */
export class Auth {
  constructor(private store: Store) {}
  ensureUser(username: string, password: string) {
    if (this.store.all("SELECT 1 FROM app_user").length) return;
    const salt = crypto.randomBytes(16).toString("hex");
    this.store.run("INSERT INTO app_user VALUES (?,?,?)", [username, salt, crypto.scryptSync(password, salt, 32).toString("hex")]);
  }
  login(username: string, password: string): string | null {
    const u = this.store.all("SELECT * FROM app_user WHERE username=?", [username])[0];
    if (!u) return null;
    const h = crypto.scryptSync(password, u.salt, 32);
    if (!crypto.timingSafeEqual(h, Buffer.from(u.hash, "hex"))) return null;
    const token = crypto.randomBytes(24).toString("base64url");
    this.store.run("INSERT INTO token (token, username, created) VALUES (?,?,?)", [token, username, Date.now()]);
    return token;
  }
  check(token?: string | null): string | null {
    if (!token) return null;
    const r = this.store.all("SELECT rowid AS id, username, kind, last_used FROM token WHERE token=?", [token])[0];
    if (!r) return null;
    if (r.kind === "api") {
      // record use (at most once a minute to avoid DB churn); API tokens act as "<name>" for logs, locks and takes
      if (!r.last_used || Date.now() - r.last_used > 60_000) this.store.run("UPDATE token SET last_used=? WHERE rowid=?", [Date.now(), r.id]);
    }
    return r.username;
  }
  /** Named, revocable API token (e.g. one per Companion install). The secret is only returned here, once. */
  createApiToken(name: string, username: string) {
    const n = name.trim(); if (!n) throw new Error("token name required");
    if (n.length > 60) throw new Error("token name too long");
    if (this.store.all("SELECT 1 FROM token WHERE kind='api' AND lower(name)=lower(?)", [n]).length) throw new Error(`a token named "${n}" already exists`);
    const token = "nxc_" + crypto.randomBytes(24).toString("base64url");
    this.store.run("INSERT INTO token (token, username, created, name, kind) VALUES (?,?,?,?,'api')", [token, `${username}:${n}`, Date.now(), n]);
    const id = this.store.all("SELECT rowid AS id FROM token WHERE token=?", [token])[0].id;
    return { id, name: n, token };
  }
  listApiTokens() {
    return this.store.all("SELECT rowid AS id, name, created, last_used, substr(token,1,8) AS prefix FROM token WHERE kind='api' ORDER BY created")
      .map((r: any) => ({ id: r.id, name: r.name, created: r.created, lastUsed: r.last_used ?? null, prefix: r.prefix }));
  }
  revokeApiToken(id: number) {
    if (!this.store.all("SELECT 1 FROM token WHERE kind='api' AND rowid=?", [id]).length) throw new Error("no such token");
    this.store.run("DELETE FROM token WHERE kind='api' AND rowid=?", [id]);
  }
  logout(token: string) { this.store.run("DELETE FROM token WHERE token=?", [token]); }
}
