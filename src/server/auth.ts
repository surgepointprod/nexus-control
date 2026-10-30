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
    this.store.run("INSERT INTO token VALUES (?,?,?)", [token, username, Date.now()]);
    return token;
  }
  check(token?: string | null): string | null {
    if (!token) return null;
    return this.store.all("SELECT username FROM token WHERE token=?", [token])[0]?.username ?? null;
  }
  logout(token: string) { this.store.run("DELETE FROM token WHERE token=?", [token]); }
}
