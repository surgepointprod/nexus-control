// Ross Ultrix over SW-P-08 (TCP), optionally against the built-in simulator. Behaviour is exactly the single-router
// code of v0.11: the default router keeps the unprefixed tables and the 'connection' setting.
import { EventEmitter } from "node:events";
import { Engine } from "../engine/engine.js";
import type { Db } from "../engine/store.js";
import { Swp08Driver } from "../swp08/driver.js";
import { UltrixSimulator } from "../sim/simulator.js";
import type { RouterRow, RouterRt } from "./types.js";

export interface ConnSettings { host: string; port: number; matrixModeSwap: boolean; debugFrames: boolean; useSimulator: boolean }
export interface UltrixDefaults { host: string; port: number; sources: number; dests: number; levels: number; matrixModeSwap?: boolean; debugFrames?: boolean; useSimulator?: boolean; simPort?: number; dumpWaitMs?: number }

export class UltrixRouter extends EventEmitter implements RouterRt {
  readonly engine: Engine; readonly driver: Swp08Driver;
  conn: ConnSettings;
  sim?: UltrixSimulator; simPort?: number;
  constructor(public row: RouterRow, readonly db: Db, private d: UltrixDefaults) {
    super();
    const get = (k: string) => db.all("SELECT value FROM setting WHERE key=?", [k])[0]?.value as string | undefined;
    this.conn = { host: d.host, port: d.port, matrixModeSwap: !!d.matrixModeSwap, debugFrames: !!d.debugFrames, useSimulator: !!d.useSimulator };
    const saved = get("connection");
    if (saved) this.conn = { ...this.conn, ...JSON.parse(saved) }; else db.run("INSERT OR REPLACE INTO setting VALUES ('connection', ?)", [JSON.stringify(this.conn)]);
    this.driver = new Swp08Driver({ host: this.conn.host, port: this.conn.port, levels: d.levels, matrixModeSwap: this.conn.matrixModeSwap, debugFrames: this.conn.debugFrames, dumpWaitMs: d.dumpWaitMs });
    this.engine = new Engine(db, this.driver, { sources: d.sources, dests: d.dests, levels: d.levels });
    for (const n of this.engine.notices) console.warn(`[migrate v5] ${n}`);
    const { driver, engine } = this;
    driver.on("state", (up) => engine.setRouterUp(up));
    driver.on("status", () => engine.emit("change", { type: "connstatus" }));
    driver.on("connected", (x) => engine.onConnected(x.level, x.dest, x.src));
    driver.on("dump", (l, f, s) => engine.onDump(l, f, s));
    driver.setMatrix(engine.matrix);
    driver.on("resynced", () => engine.fillGaps().then((n) => n && engine.emit("change", { type: "resync", interrogated: n })));
  }
  private async ensureSim(on: boolean) {
    if (on && !this.sim) {
      this.sim = new UltrixSimulator({ sources: this.d.sources, dests: this.d.dests, levels: this.d.levels });
      this.simPort = await this.sim.listen(this.d.simPort ?? 8910).catch(() => this.sim!.listen(0));
      console.log(`[sim] built-in Ultrix simulator (${this.row.name}) on 127.0.0.1:${this.simPort}`);
    } else if (!on && this.sim) { await this.sim.close(); this.sim = undefined; this.simPort = undefined; }
  }
  target() { return this.conn.useSimulator ? { ...this.conn, host: "127.0.0.1", port: this.simPort! } : this.conn; }
  async start() { await this.ensureSim(this.conn.useSimulator); this.driver.reconfigure(this.target()); }
  async stop() { this.driver.stop(); await this.ensureSim(false); }
  connStatus() { return { settings: this.conn, connected: this.driver.up, target: { host: this.driver.target.host, port: this.driver.target.port }, simulator: this.sim ? { port: this.simPort } : null, ...this.driver.status }; }
  status() { return { up: this.engine.routerUp, label: this.engine.routerUp ? "connected" : "offline", detail: `${this.conn.useSimulator ? "built-in simulator · " : ""}${this.driver.target.host}:${this.driver.target.port}` }; }
  extra() { return { driver: this.driver.stats, connection: this.connStatus() }; }
  async configure(b: any) {
    const c = this.conn;
    const n: ConnSettings = {
      host: String(b.host ?? c.host).trim(), port: b.port === undefined || b.port === "" ? 8910 : Number(b.port),
      matrixModeSwap: b.matrixModeSwap === undefined ? c.matrixModeSwap : !!b.matrixModeSwap,
      debugFrames: b.debugFrames === undefined ? c.debugFrames : !!b.debugFrames,
      useSimulator: b.useSimulator === undefined ? c.useSimulator : !!b.useSimulator,
    };
    if (!n.useSimulator && !/^[A-Za-z0-9.\-:\[\]]+$/.test(n.host)) throw new Error("host must be an IP address or hostname");
    if (!Number.isInteger(n.port) || n.port < 1 || n.port > 65535) throw new Error("port must be 1–65535");
    this.conn = n; this.db.run("INSERT OR REPLACE INTO setting VALUES ('connection', ?)", [JSON.stringify(n)]);
    await this.ensureSim(n.useSimulator);
    this.driver.reconfigure(this.target());
    this.engine.emit("change", { type: "connection", host: this.driver.target.host, port: this.driver.target.port });
  }
  afterResize() { this.driver.setMatrix(this.engine.matrix); if (this.driver.up) this.driver.resync().catch(() => {}); }
  async resync() { this.driver.resync().catch(() => {}); }
}
