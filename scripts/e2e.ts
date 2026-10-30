// End-to-end: REST/WS API -> engine -> SW-P-08 driver -> TCP -> Ultrix simulator, and back.
import WebSocket from "ws";
import { startStack, waitFor } from "./harness.js";

const s = await startStack({ sources: 300, dests: 300 });
let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const assert = (c: any, m: string) => { if (!c) throw new Error("FAILED: " + m); ok(m); };
try {
  const st0 = await fetch(s.base() + "/api/state"); assert(st0.status === 401, "API rejects requests without a token");
  await s.login(); ok("login with single local account");
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp, 4000, "router up");
  await waitFor(async () => (await s.call("GET", "/api/state")).tally[16][299] === 299, 4000, "tally dump");
  ok("driver connected to simulator and loaded tally dump (17 levels × 300 dests)");

  const events: any[] = [];
  const ws = new WebSocket(s.base().replace("http", "ws") + "/ws?token=" + s.token);
  ws.on("message", (m) => events.push(JSON.parse(String(m))));
  await waitFor(() => events.some((e) => e.type === "snapshot"), 2000, "ws snapshot"); ok("WebSocket snapshot received");

  const r1 = await s.call("POST", "/api/take", { dest: 280, source: { t: "p", port: 270 }, levels: [0, 1, 2] });
  await waitFor(() => s.sim.xpt[0][280] === 270 && s.sim.xpt[2][280] === 270, 3000, "take on sim");
  await waitFor(async () => (await s.call("GET", "/api/state")).pending.length === 0, 3000, "confirm");
  assert(r1.routed.length === 3, "physical take routed V+A1+A2 with 16-bit addresses (dest 281 ← src 271), confirmed");

  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: { 0: { t: "p", port: 10 }, 1: { t: "p", port: 11 }, 2: { t: "p", port: 12 } } });
  const show = await s.call("POST", "/api/vsources", { name: "SHOW", levels: { 0: { t: "v", id: cam.id }, 1: { t: "v", id: cam.id } } });
  for (const d of [1, 2, 3]) await s.call("POST", "/api/take", { dest: d, source: { t: "v", id: show.id } });
  await waitFor(() => [1, 2, 3].every((d) => s.sim.xpt[0][d] === 10 && s.sim.xpt[1][d] === 11), 3000, "vs take");
  ok("virtual source (nested SHOW→CAM1) take routes and subscribes 3 destinations");

  await s.call("PUT", "/api/locks/3", { mode: "lock" });
  const rp = await s.call("PUT", `/api/vsources/${cam.id}/levels/0`, { target: { t: "p", port: 20 } });
  await waitFor(() => s.sim.xpt[0][1] === 20 && s.sim.xpt[0][2] === 20, 3000, "repoint");
  assert(rp.rerouted.length === 2 && rp.held.length === 1 && s.sim.xpt[0][3] === 10 && s.sim.xpt[1][1] === 11, "repoint CAM1.V reroutes subscribers (diff only), locked dest reported held");

  let err: any; try { await s.call("PUT", `/api/vsources/${cam.id}/levels/0`, { target: { t: "v", id: show.id } }); } catch (e) { err = e; }
  assert(err && /cycle/.test(err.message), "cycle CAM1→SHOW→CAM1 rejected: " + err?.message);

  await s.call("POST", "/api/take", { dest: 2, source: { t: "p", port: 5 }, levels: [0] });
  let st = await s.call("GET", "/api/state");
  assert(st.subs["2:0"] === undefined && st.subs["2:1"] === show.id, "physical take breaks subscription on taken level only");

  s.sim.externalRoute(0, 1, 99);
  await waitFor(async () => (await s.call("GET", "/api/state")).diverged.includes("1:0"), 3000, "divergence");
  assert(events.some((e) => e.type === "event" && e.event.type === "alert" && /diverged/.test(e.event.message)), "external change flagged as diverged + alert pushed over WS");
  await s.call("POST", "/api/divergence/1/0", { action: "reassert" });
  await waitFor(() => s.sim.xpt[0][1] === 20, 3000, "reassert"); ok("divergence reassert re-routed dest to subscribed source");

  s.sim.kick(); s.sim.xpt[1][3] = 200;
  await waitFor(async () => (await s.call("GET", "/api/state")).diverged.includes("3:1"), 5000, "resync");
  ok("reconnect + tally-dump resync detected change made while disconnected");

  await s.restart(); await s.login();
  st = await s.call("GET", "/api/state");
  assert(st.vsources.length === 2 && st.subs["1:0"] === show.id && st.locks["3"]?.mode === "lock", "state persisted in SQLite across server restart");
  ws.close();
  console.log(`\nE2E PASSED (${pass} checks)`);
} catch (e) { console.error(e); console.log(`\nE2E FAILED after ${pass} checks`); process.exitCode = 1; }
finally { await s.stop(); }
