import { describe, it, expect, afterEach } from "vitest";
import { UltrixSimulator } from "../src/sim/simulator.js";
import { Swp08Driver } from "../src/swp08/driver.js";

const waitFor = async (fn: () => boolean, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };
let cleanup: (() => any)[] = [];
afterEach(async () => { for (const c of cleanup.reverse()) await c(); cleanup = []; });

async function setup(sources = 300, dests = 300, dumpMode: "ext" | "std" | "none" = "ext") {
  const sim = new UltrixSimulator({ sources, dests, levels: 17, dumpMode }); const port = await sim.listen(0);
  const drv = new Swp08Driver({ host: "127.0.0.1", port, levels: 17, reconnectMinMs: 50, ackTimeoutMs: 200, dumpWaitMs: 150 });
  const tally = new Map<string, number>();
  drv.on("connected", (x) => tally.set(`${x.level}:${x.dest}`, x.src));
  drv.on("dump", (l, f, s: number[]) => s.forEach((v, i) => tally.set(`${l}:${f + i}`, v)));
  let resyncs = 0; drv.on("resynced", () => resyncs++);
  drv.start();
  cleanup.push(() => sim.close(), () => drv.stop());
  await waitFor(() => resyncs > 0);
  return { sim, drv, tally, resyncs: () => resyncs };
}

describe("driver ↔ simulator over TCP", () => {
  // Regression (All-levels take on the real Ultrix): crosspoints for every level must go out back-to-back, not one per ACK round-trip.
  const burst = async (drv: Swp08Driver, tally: Map<string, number>) => {
    const t0 = Date.now();
    const sent = Array.from({ length: 17 }, (_, l) => drv.connectXpt(l, 100, 200 + l));
    await waitFor(() => Array.from({ length: 17 }, (_, l) => tally.get(`${l}:100`) === 200 + l).every(Boolean), 2000);
    const ms = Date.now() - t0; await Promise.all(sent); return ms;
  };
  it("17-level take with 150 ms ACK latency lands on every level in one burst", async () => {
    const { sim, drv, tally } = await setup(); sim.ackDelayMs = 150;
    const ms = await burst(drv, tally);
    expect(ms).toBeLessThan(150 * 3); // stop-and-wait would need 17 × 150 ms
    expect(drv.stats.timeouts).toBe(0);
  });
  it("router that never ACKs: all 17 levels still routed promptly, no duplicate storms", async () => {
    const sim = new UltrixSimulator({ sources: 300, dests: 300, levels: 17 }); sim.noAck = true; const port = await sim.listen(0);
    const drv = new Swp08Driver({ host: "127.0.0.1", port, levels: 17, reconnectMinMs: 50, ackTimeoutMs: 200, dumpWaitMs: 50 });
    const tally = new Map<string, number>(); drv.on("connected", (x) => tally.set(`${x.level}:${x.dest}`, x.src));
    drv.start(); cleanup.push(() => sim.close(), () => drv.stop());
    await waitFor(() => drv.status.acks === false, 8000);
    const ms = await burst(drv, tally);
    expect(ms).toBeLessThan(300);
  });
  it("NAK mid-burst: the NAKed crosspoint is resent and every level still lands", async () => {
    const { sim, drv, tally } = await setup(); sim.nakNext = 1;
    await burst(drv, tally); expect(drv.stats.naks).toBe(1);
  });
  it("falls back to the standard dump (21→23) when the router ignores the extended request", async () => {
    const { tally, drv } = await setup(300, 300, "std");
    await waitFor(() => tally.size === 16 * 300); expect(tally.get("15:299")).toBe(299);
    expect(drv.stats.levelsDumped).toHaveLength(16);
  });
  it("router that ignores dumps can still be read by interrogate", async () => {
    const { tally, drv, sim } = await setup(300, 300, "none");
    expect(tally.size).toBe(0); sim.xpt[16][280] = 7;
    await drv.interrogate(16, 280); await waitFor(() => tally.get("16:280") === 7);
  });
  it("tally dump on connect covers all 17 levels and >255 dests", async () => {
    const { tally } = await setup();
    await waitFor(() => tally.size === 17 * 300); expect(tally.get("16:299")).toBe(299);
  });
  it("connect is ACKed and confirmed by Connected (extended, 16-bit)", async () => {
    const { sim, drv, tally } = await setup();
    await drv.connectXpt(5, 290, 270);
    await waitFor(() => tally.get("5:290") === 270);
    expect(sim.xpt[5][290]).toBe(270);
  });
  it("retries after NAK", async () => {
    const { sim, drv } = await setup();
    sim.nakNext = 2; await drv.connectXpt(0, 1, 2);
    expect(sim.xpt[0][1]).toBe(2); expect(drv.stats.naks).toBe(2);
  });
  it("sees external changes from other panels", async () => {
    const { sim, tally } = await setup();
    sim.externalRoute(3, 10, 42); await waitFor(() => tally.get("3:10") === 42);
  });
  it("reconnects and resyncs with a tally dump", async () => {
    const { sim, drv, tally, resyncs } = await setup();
    sim.kick(); sim.xpt[2][7] = 123; // change while disconnected (no broadcast)
    await waitFor(() => resyncs() >= 2);
    expect(tally.get("2:7")).toBe(123); expect(drv.stats.reconnects).toBeGreaterThan(0);
  });
});

describe("debug frame log", () => {
  it("records hex TX/RX frames when enabled", async () => {
    const sim = new UltrixSimulator({ sources: 8, dests: 8, levels: 2 }); const port = await sim.listen(0);
    const drv = new Swp08Driver({ host: "127.0.0.1", port, levels: 2, debugFrames: true });
    const orig = console.log; console.log = () => {};
    try {
      drv.start(); await waitFor(() => drv.up); await drv.connectXpt(1, 2, 3);
      await waitFor(() => drv.frameLog.some((f) => f.dir === "RX" && f.hex.includes("84 00 01 00 02 00 03")));
      expect(drv.frameLog.find((f) => f.dir === "TX" && f.hex.startsWith("10 02 82 00 01 00 02 00 03 07"))).toBeTruthy();
    } finally { console.log = orig; drv.stop(); await sim.close(); }
  });
});

describe("driver reconfigure", () => {
  it("switches host/port live and records last error / last connect", async () => {
    const a = new UltrixSimulator({ sources: 8, dests: 8, levels: 17 }), b = new UltrixSimulator({ sources: 8, dests: 8, levels: 17 });
    const pa = await a.listen(0), pb = await b.listen(0);
    const d = new Swp08Driver({ host: "127.0.0.1", port: pa, levels: 17, dumpWaitMs: 50, reconnectMinMs: 50 });
    const wait = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); expect(f()).toBe(true); };
    try {
      d.start(); await wait(() => d.up && !!d.status.lastConnectAt);
      d.reconfigure({ host: "127.0.0.1", port: pb, matrixModeSwap: false, debugFrames: false });
      await wait(() => d.up && b.clients.size === 1 && a.clients.size === 0);
      await b.close();
      await wait(() => !d.up && /ECONNREFUSED/.test(d.status.lastError ?? "") && !!d.status.lastDisconnectAt);
    } finally { d.stop(); await a.close(); }
  });
});
