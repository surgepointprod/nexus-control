// End-to-end: REST/WS API -> engine -> SW-P-08 driver -> TCP -> Ultrix simulator, and back.
// Everything routed is virtual: virtuals × virtual destinations, each level mapped to a physical Ultrix port.
import WebSocket from "ws";
import net from "node:net";
import { startStack, waitFor } from "./harness.js";
import { UltrixSimulator } from "../src/sim/simulator.js";

let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const assert = (c: any, m: string) => { if (!c) throw new Error("FAILED: " + m); ok(m); };
const L = (o: Record<number, number>) => Object.fromEntries(Object.entries(o).map(([l, p]) => [l, { t: "p", port: p }]));

const s = await startStack({ sources: 300, dests: 300 });
try {
  const st0 = await fetch(s.base() + "/api/state"); assert(st0.status === 401, "API rejects requests without a token");
  await s.login(); ok("login with single local account");
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp, 4000, "router up");
  await waitFor(async () => (await s.call("GET", "/api/state")).tally[16][299] === 299, 4000, "tally dump");
  ok("driver connected to simulator and loaded tally dump (17 levels × 300 dests)");
  let st = await s.call("GET", "/api/state");
  assert(st.vsources.length === 0 && st.vdests.length === 0, "fresh database starts with no virtuals/destinations");

  const events: any[] = [];
  const ws = new WebSocket(s.base().replace("http", "ws") + "/ws?token=" + s.token);
  ws.on("message", (m) => events.push(JSON.parse(String(m))));
  await waitFor(() => events.some((e) => e.type === "snapshot"), 2000, "ws snapshot"); ok("WebSocket snapshot received");

  // physical: CAM1 = sources 271 (V) / 272 (A1) / 273 (A2); MON A = dest 281 on V, A1, A16 (no A2)
  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: L({ 0: 270, 1: 271, 2: 272 }) });
  const mon = await s.call("POST", "/api/vdests", { name: "MON A", levels: { 0: 280, 1: 280, 16: 280 } });
  const r1 = await s.call("POST", "/api/take", { vdest: mon.id, vsource: cam.id });
  await waitFor(() => s.sim.xpt[0][280] === 270 && s.sim.xpt[1][280] === 271, 3000, "take on sim");
  await waitFor(async () => (await s.call("GET", "/api/state")).pending.length === 0, 3000, "confirm");
  assert(r1.routed.length === 2 && s.sim.xpt[2][280] === 280 && s.sim.xpt[16][280] === 280, "VS→VD take maps each level through both mappings (dest 281 ← 271/272, 16-bit), confirmed");
  assert(r1.skipped.map((x: any) => x.reason).join("|") === "MON A has no A2 destination|CAM1 has no A16 source", "levels missing on either side skipped and reported: " + r1.skipped.map((x: any) => x.reason).join(", "));

  const show = await s.call("POST", "/api/vsources", { name: "SHOW", levels: { 0: { t: "v", id: cam.id }, 1: { t: "v", id: cam.id } } });
  const vds = [];
  for (const d of [1, 2, 3]) vds.push(await s.call("POST", "/api/vdests", { name: `DST ${d + 1}`, levels: { 0: d, 1: d } }));
  for (const vd of vds) await s.call("POST", "/api/take", { vdest: vd.id, vsource: show.id });
  await waitFor(() => [1, 2, 3].every((d) => s.sim.xpt[0][d] === 270 && s.sim.xpt[1][d] === 271), 3000, "vs take");
  ok("virtual following another (SHOW→CAM1) routes and subscribes 3 virtual destinations");

  await s.call("PUT", `/api/locks/${vds[2].id}`, { mode: "lock" });
  const rp = await s.call("PUT", `/api/vsources/${cam.id}/levels/0`, { target: { t: "p", port: 20 } });
  await waitFor(() => s.sim.xpt[0][1] === 20 && s.sim.xpt[0][2] === 20, 3000, "repoint");
  assert(rp.held.length === 1 && s.sim.xpt[0][3] === 270 && s.sim.xpt[1][1] === 271 && s.sim.xpt[0][280] === 20, "repoint CAM1.V reroutes subscribers (diff only), locked virtual dest reported held");

  const show2 = await s.call("POST", "/api/vsources", { name: "SHOW2", kind: "virtual", levels: { 0: { t: "v", id: show.id } } });
  let err: any; try { await s.call("PUT", `/api/vsources/${show.id}/levels/0`, { target: { t: "v", id: show2.id } }); } catch (e) { err = e; }
  assert(err && /cycle/.test(err.message), "cycle SHOW→SHOW2→SHOW rejected: " + err?.message);
  let err2: any; try { await s.call("POST", "/api/vsources", { name: "show2", levels: {} }); } catch (e) { err2 = e; }
  assert(!!err2, "names are unique across sources and virtuals");

  const vt = await s.call("POST", "/api/vsources", { name: "VT", levels: L({ 0: 5 }) });
  await s.call("POST", "/api/take", { vdest: vds[1].id, vsource: vt.id, levels: [0] });
  st = await s.call("GET", "/api/state");
  assert(st.subs["2:0"] === vt.id && st.subs["2:1"] === show.id, "single-level take re-subscribes that level only");

  s.sim.externalRoute(0, 1, 99);
  await waitFor(async () => (await s.call("GET", "/api/state")).diverged.includes("1:0"), 3000, "divergence");
  await waitFor(() => events.some((e) => e.type === "event" && e.event.type === "alert" && /diverged/.test(e.event.message)), 3000, "diverged alert").catch(() => {});
  assert(events.some((e) => e.type === "event" && e.event.type === "alert" && /diverged/.test(e.event.message)), "external change flagged as diverged + alert pushed over WS");
  await s.call("POST", "/api/divergence/1/0", { action: "reassert" });
  await waitFor(() => s.sim.xpt[0][1] === 20, 3000, "reassert"); ok("divergence reassert re-routed dest to subscribed source");

  s.sim.kick(); s.sim.xpt[1][3] = 200;
  await waitFor(async () => (await s.call("GET", "/api/state")).diverged.includes("3:1"), 5000, "resync");
  ok("reconnect + tally-dump resync detected change made while disconnected");

  // Subscriptions (logical buses): destinations that take a subscription follow whatever is routed into it
  const bus = await s.call("POST", "/api/vsources", { name: "PGM BUS", kind: "bus", description: "programme" });
  const s1 = await s.call("POST", "/api/vsources", { name: "S1", levels: L({ 0: 60, 1: 61 }) });
  const s2 = await s.call("POST", "/api/vsources", { name: "S2", levels: L({ 0: 70, 1: 71 }) });
  const fd = [];
  for (const d of [50, 51]) fd.push(await s.call("POST", "/api/vdests", { name: `FOL ${d}`, levels: { 0: d, 1: d } }));
  for (const vd of fd) await s.call("POST", "/api/take", { vdest: vd.id, vsource: bus.id });
  st = await s.call("GET", "/api/state");
  assert(st.vsources.find((v: any) => v.id === bus.id).carries.length === 17 && st.subs["50:0"] === bus.id && st.subs["51:1"] === bus.id, "bus created (carries all 17 levels); destinations follow it while still empty");
  await s.call("POST", "/api/take", { bus: bus.id, vsource: s1.id });
  await waitFor(() => [50, 51].every((d) => s.sim.xpt[0][d] === 60 && s.sim.xpt[1][d] === 61), 3000, "bus route");
  ok("routing S1 into PGM BUS reroutes every following destination per level");
  await s.call("PUT", `/api/locks/${fd[1].id}`, { mode: "lock" });
  const rb = await s.call("POST", "/api/take", { bus: bus.id, vsource: s2.id });
  await waitFor(() => s.sim.xpt[0][50] === 70 && s.sim.xpt[1][50] === 71, 3000, "bus route 2");
  await waitFor(() => events.some((e) => e.type === "event" && /not following PGM BUS/.test(e.event.message ?? "")), 2000, "held alert").catch(() => {});
  assert(rb.heldDests.length === 2 && s.sim.xpt[0][51] === 60 && events.some((e) => e.type === "event" && /held on .* not following PGM BUS → S2/.test(e.event.message ?? "")), "locked follower held (one grouped alert), others rerouted");
  let inUse: any; try { await s.call("DELETE", `/api/vsources/${bus.id}`); } catch (e) { inUse = e; }
  assert(inUse?.status === 409 && /in use/.test(inUse.message), "deleting a bus in use is refused with a warning (409)");
  await s.call("DELETE", `/api/vsources/${bus.id}?force=1`);
  st = await s.call("GET", "/api/state");
  assert(!st.vsources.some((v: any) => v.id === bus.id) && st.subs["50:0"] === undefined && s.sim.xpt[0][50] === 70, "force delete releases followers and keeps their routes");
  await s.call("PUT", `/api/locks/${fd[1].id}`, { mode: null });

  // CSV round trip
  const csv: string = await s.call("GET", "/api/config/sources/csv");
  const vcsv: string = await s.call("GET", "/api/config/virtuals/csv");
  assert(csv.split("\n")[0] === "name,ultrix_id,levels,umd_name" && !/SHOW/.test(csv) && /SHOW,CAM1,CAM1/.test(vcsv) && /\nCAM1,21,/.test(csv), "CSV export: Sources as one 1-based Ultrix ID + levels, Virtuals as source names");
  let bad: any; try { await s.call("POST", "/api/config/dests/import", { csv: "name,ultrix_id\nX,9999\n" }); } catch (e) { bad = e; }
  assert(bad?.status === 400 && /out of range/.test(bad.message), "CSV import validates before changing anything");
  const imp = await s.call("POST", "/api/config/dests/import", { csv: "name\tultrix_id\tlevels\nMON A\t282\tV, A1\nNEW 1\t10\tV\n" });
  st = await s.call("GET", "/api/state");
  assert(imp.created === 1 && imp.updated === 1 && st.vdests.find((v: any) => v.name === "MON A").levels[0] === 281, "tab-separated (Excel) import upserts by name");

  await s.restart(); await s.login();
  st = await s.call("GET", "/api/state");
  assert(st.vsources.length === 6 && st.vsources.find((v: any) => v.name === "SHOW").kind === "virtual" && st.vdests.length === 7 && st.subs["1:0"] === show.id && st.locks[String(vds[2].id)]?.mode === "lock", "virtual config, follows and locks persisted across server restart");
  ws.close();
} catch (e) { console.error(e); console.log(`\nE2E FAILED after ${pass} checks`); process.exitCode = 1; }
finally { await s.stop(); }

// Discovery robustness: router bigger than the configured size, and a router that only speaks the standard dump.
if (!process.exitCode) {
  const t = await startStack({ sources: 300, dests: 300, appSize: { sources: 64, dests: 64 }, dumpMode: "std" });
  try {
    await t.login();
    await waitFor(async () => (await t.call("GET", "/api/state")).driver.levelsDumped.length === 16, 5000, "std dump");
    let st = await t.call("GET", "/api/state");
    assert(st.size.dests === 64 && st.outOfRange.maxDest === 299 && st.driver.levelsDumped.length === 16, "std-only router: 21→23 fallback dump read, crosspoints beyond configured size counted (max dest 300)");
    await t.call("PUT", "/api/config/size", { sources: 300, dests: 300 });
    await waitFor(async () => (await t.call("GET", "/api/state")).tally[15][299] === 299, 5000, "resized tally");
    ok("raising Router size re-reads the tally: all 300 destinations present");
    t.sim.xpt[16][250] = 42;
    await t.call("POST", "/api/vdests", { name: "A16 ONLY", levels: { 16: 250 } });
    await waitFor(async () => (await t.call("GET", "/api/state")).tally[16][250] === 42, 3000, "interrogate");
    ok("level the dump did not cover (A16) filled by interrogating the mapped destination");
    const g = await t.call("POST", "/api/config/sources/generate", {});
    st = await t.call("GET", "/api/state");
    assert(g.created === 300 && st.vsources[299].name === "SRC 300" && st.vsources[0].levels[16].port === 0, "Generate 1:1 creates SRC 001…SRC 300 on all levels");
  } catch (e) { console.error(e); console.log(`\nE2E FAILED after ${pass} checks`); process.exitCode = 1; }
  finally { await t.stop(); }
}
if (!process.exitCode) {
  // ---- Router connection settings: stored in DB, applied live, DB wins over env on restart
  const t = await startStack({ sources: 16, dests: 16 });
  const other = new UltrixSimulator({ sources: 16, dests: 16, levels: 17 }); const otherPort = await other.listen(0);
  try {
    await t.login();
    await waitFor(async () => (await t.call("GET", "/api/config/connection")).connected, 4000, "up");
    let c = await t.call("GET", "/api/config/connection");
    assert(c.settings.host === "127.0.0.1" && c.settings.useSimulator === false && c.lastConnectAt, "connection settings seeded from config on first start; status shows connected + last connect time");
    let bad = await t.call("PUT", "/api/config/connection", { host: "10.0.0.1", port: 70000 }).catch((e: any) => e);
    assert(bad.status === 400 && /port/.test(bad.body.error), "invalid port rejected");
    other.xpt[0][3] = 9;
    c = await t.call("PUT", "/api/config/connection", { host: "127.0.0.1", port: otherPort, matrixModeSwap: false, debugFrames: true });
    await waitFor(async () => (await t.call("GET", "/api/state")).tally[0][3] === 9, 4000, "switch");
    c = await t.call("GET", "/api/config/connection");
    assert(c.connected && c.target.port === otherPort && other.clients.size === 1 && t.sim.clients.size === 0, "saving reconnects the driver live to the new router and re-reads its tally");
    assert((await t.call("GET", "/api/debug/frames")).frames.length > 0, "debug frame logging toggled on live");
    const dead = await new Promise<number>((r) => { const srv = net.createServer(); srv.listen(0, () => { const p = (srv.address() as any).port; srv.close(() => r(p)); }); });
    await t.call("PUT", "/api/config/connection", { host: "127.0.0.1", port: dead, debugFrames: false });
    await waitFor(async () => { const x = await t.call("GET", "/api/config/connection"); return !x.connected && /ECONNREFUSED/.test(x.lastError ?? ""); }, 4000, "error");
    ok("unreachable router: shows disconnected with last error (ECONNREFUSED)");
    await t.call("PUT", "/api/config/connection", { host: "127.0.0.1", port: otherPort });
    await t.restart(); await t.login();
    await waitFor(async () => (await t.call("GET", "/api/config/connection")).connected, 4000, "up2");
    c = await t.call("GET", "/api/config/connection");
    assert(c.target.port === otherPort, "after restart the saved DB setting wins over the env/config default");
    c = await t.call("PUT", "/api/config/connection", { useSimulator: true });
    await waitFor(async () => (await t.call("GET", "/api/config/connection")).connected, 4000, "sim");
    c = await t.call("GET", "/api/config/connection");
    assert(c.simulator && c.target.host === "127.0.0.1" && c.target.port === c.simulator.port, "'Use built-in simulator' starts an in-process simulator and connects to it");
  } catch (e) { console.error(e); console.log(`\nE2E FAILED after ${pass} checks`); process.exitCode = 1; }
  finally { await t.stop(); await other.close(); }
}
// ---- C0: API tokens, version, resolved routes, panel locks, WS keep-alive (for the Companion module)
if (!process.exitCode) {
  const t = await startStack({ sources: 16, dests: 16 });
  try {
    const v = await fetch(t.base() + "/api/version").then((r) => r.json());
    assert(v.name === "Nexus Control" && v.api === 1 && v.features.includes("apiTokens"), "GET /api/version works without auth");
    await t.login(); const web = t.token;
    await t.call("POST", "/api/config/sources/generate", { count: 4 }); await t.call("POST", "/api/config/dests/generate", { count: 4 });
    const tok = await t.call("POST", "/api/tokens", { name: "Companion PCR1" });
    assert(/^nxc_/.test(tok.token) && (await t.call("POST", "/api/tokens", { name: "companion pcr1" }).catch((e: any) => e)).status === 400, "named API token created (secret once); duplicate names rejected");
    const list = await t.call("GET", "/api/tokens");
    assert(list.length === 1 && list[0].name === "Companion PCR1" && !JSON.stringify(list).includes(tok.token) && list[0].lastUsed === null, "token list shows name/prefix only, never the secret");
    const asTok = (m: string, p: string, b?: unknown) => fetch(t.base() + p, { method: m, headers: { authorization: `Bearer ${tok.token}`, ...(b ? { "content-type": "application/json" } : {}) }, body: b ? JSON.stringify(b) : undefined });
    let st = await (await asTok("GET", "/api/state")).json();
    const src = st.vsources.find((x: any) => x.name === "SRC 003"), dst = st.vdests.find((x: any) => x.name === "DST 002");
    const r = await (await asTok("POST", "/api/take", { vdest: dst.id, vsource: src.id, panel: "PCR1" })).json();
    assert(r.routed.length === 17, "API token can route (take with panel)");
    await waitFor(async () => (await t.call("GET", "/api/state")).routes[dst.id].vs === src.id, 3000, "routes");
    st = await t.call("GET", "/api/state");
    assert(st.routes[dst.id].levels[0].port === 2 && !st.routes[dst.id].mixed, "snapshot.routes resolves DST 002 → SRC 003 on every level");
    t.sim.externalRoute(1, 1, 3);
    await waitFor(async () => (await t.call("GET", "/api/state")).routes[dst.id].mixed, 3000, "mixed");
    st = await t.call("GET", "/api/state");
    assert(st.routes[dst.id].vs === null && st.routes[dst.id].levels[1].vs === st.vsources.find((x: any) => x.name === "SRC 004").id, "routes flags a mixed destination and resolves each level");
    await asTok("PUT", `/api/locks/${dst.id}`, { mode: "protect", panel: "PCR1" });
    st = await t.call("GET", "/api/state");
    assert(st.locks[dst.id].owner === "admin:Companion PCR1@PCR1", "lock owner records token name and panel");
    const held = await (await asTok("POST", "/api/take", { vdest: dst.id, vsource: src.id, panel: "PCR2" })).json();
    const mine = await (await asTok("POST", "/api/take", { vdest: dst.id, vsource: src.id, panel: "PCR1" })).json();
    assert(held.held.length > 0 && mine.held.length === 0, "protect: other panels are held, the owning panel can still route");
    assert((await t.call("GET", "/api/tokens"))[0].lastUsed > 0, "token last-used time recorded");
    const ws = new WebSocket(t.base().replace("http", "ws") + "/ws?token=" + tok.token); const msgs: any[] = []; let closed = 0;
    ws.on("message", (m) => msgs.push(JSON.parse(String(m)))); ws.on("close", (c) => { closed = c; });
    await waitFor(() => msgs.some((m) => m.type === "snapshot"), 2000, "tok ws");
    ws.send(JSON.stringify({ type: "ping" })); await waitFor(() => msgs.some((m) => m.type === "pong"), 2000, "pong");
    ok("WebSocket with API token: snapshot, and {type:'ping'} → {type:'pong'}");
    await t.call("DELETE", `/api/tokens/${tok.id}`);
    await waitFor(() => closed === 4001, 2000, "revoke close");
    assert((await asTok("GET", "/api/state")).status === 401 && (await t.call("GET", "/api/state")).size, "revoking disconnects its WebSocket (4001) and rejects it; the web session is unaffected");
    void web;
  } catch (e) { console.error(e); console.log(`\nE2E FAILED after ${pass} checks`); process.exitCode = 1; }
  finally { await t.stop(); }
}
if (!process.exitCode) console.log(`\nE2E PASSED (${pass} checks)`);
