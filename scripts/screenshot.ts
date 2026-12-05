// Headless screenshots of the running UI (requires `npm run build:web` and `npx playwright install chromium`).
import { chromium } from "playwright";
import { startStack, waitFor } from "./harness.js";

const s = await startStack({ sources: 48, dests: 40 });
try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  await s.call("POST", "/api/config/sources/generate", { count: 12 });
  await s.call("POST", "/api/config/dests/generate", { count: 14 });
  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: { 0: { t: "p", port: 20 }, 1: { t: "p", port: 20 }, 2: { t: "p", port: 20 } } });
  const cam2 = await s.call("POST", "/api/vsources", { name: "CAM2", levels: { 0: { t: "p", port: 22 }, 1: { t: "p", port: 22 } } });
  const mic = await s.call("POST", "/api/vsources", { name: "MIC3", levels: { 1: { t: "p", port: 30 }, 2: { t: "p", port: 30 } } });
  const pgm = await s.call("POST", "/api/vsources", { name: "PGM", kind: "virtual", levels: { 0: { t: "v", id: cam.id }, 1: { t: "v", id: mic.id }, 2: { t: "v", id: mic.id, level: 1 } } });
  await s.call("POST", "/api/vsources", { name: "PGM ISO", kind: "virtual", levels: { 0: { t: "v", id: cam2.id }, 1: { t: "v", id: pgm.id } } });
  await s.call("POST", "/api/vdests", { name: "MON LEFT", levels: { 0: 30, 1: 30 } });
  const st = await s.call("GET", "/api/state");
  const vd = (n: string) => st.vdests.find((v: any) => v.name === n).id;
  const vs = (n: string) => st.vsources.find((v: any) => v.name === n).id;
  for (const d of ["DST 001", "DST 002", "DST 003", "DST 006"]) await s.call("POST", "/api/take", { vdest: vd(d), vsource: pgm.id });
  for (const d of ["DST 004", "DST 005"]) await s.call("POST", "/api/take", { vdest: vd(d), vsource: cam2.id });
  await s.call("POST", "/api/take", { vdest: vd("DST 007"), vsource: vs("SRC 010"), levels: [0] });
  await s.call("PUT", `/api/locks/${vd("DST 002")}`, { mode: "lock" }); await s.call("PUT", `/api/locks/${vd("DST 007")}`, { mode: "protect" });
  const bus = await s.call("POST", "/api/vsources", { name: "PGM BUS", kind: "bus", description: "main programme feed" });
  await s.call("POST", "/api/vsources", { name: "ISO BUS", kind: "bus", description: "iso record", carries: [0, 1, 2, 3, 4] });
  for (const d of ["DST 008", "DST 009"]) await s.call("POST", "/api/take", { vdest: vd(d), vsource: bus.id });
  await s.call("POST", "/api/take", { bus: bus.id, vsource: cam.id });
  await new Promise((r) => setTimeout(r, 200));
  s.sim.externalRoute(0, 5, 11);
  s.sim.externalRoute(0, 8, 40); // physical source 41 has no virtual → shows #41 unmapped
  await new Promise((r) => setTimeout(r, 200));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1800, height: 900 } });
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.waitForSelector(".ag-row");
  s.sim.externalRoute(1, 3, 20);
  await page.click(`.ag-row[row-id="${vd("DST 010")}"] .ag-cell[col-id="0"]`); await page.keyboard.type("S"); await page.waitForSelector(".se input");
  await page.keyboard.type("RC 005", { delay: 10 }); await page.keyboard.press("Enter");
  await page.click(`.ag-row[row-id="${vd("DST 012")}"] .ag-cell[col-id="1"]`); await page.keyboard.type("c"); await page.waitForSelector(".se input");
  await page.keyboard.type("am", { delay: 10 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: "docs/screenshot-grid.png" });
  await page.keyboard.press("Escape"); await page.waitForTimeout(100);
  for (const [tab, file] of [["sources", "sources"], ["dests", "dests"], ["virtuals", "virtuals"], ["subs", "buses"], ["size", "size"], ["conn", "connection"]]) {
    await page.click(`[data-testid=tab-${tab}]`); await page.waitForTimeout(500);
    await page.screenshot({ path: `docs/screenshot-${file}.png` });
  }
  // Multiple routers: a Videohub and an ATEM (built-in simulators) next to the Ultrix, tie lines between them
  const vh = (await s.call("POST", "/api/routers", { type: "videohub", name: "Smart Videohub", simulator: true })).id;
  const at = (await s.call("POST", "/api/routers", { type: "atem", name: "Constellation 2ME", simulator: true })).id;
  const rst = (id: number) => s.call("GET", `/api/routers/${id}/state`);
  await waitFor(async () => (await rst(vh)).routerUp && (await rst(at)).routerUp && (await rst(at)).portmap.dests.length > 12, 6000, "routers");
  const byName = (xs: any[], n: string) => xs.find((x: any) => x.name === n);
  const bulk = (rid: number, kind: string, rows: any[]) => s.call("POST", `/api/routers/${rid}/config/${kind}/bulk`, { rows }).then((r: any) => { if (r.failures?.length) throw new Error(r.failures.join("; ")); });
  // like on the Ultrix, ports are numbers: the Sources / Destinations below are added by hand, by port number
  await bulk(vh, "sources", ["CAM 1", "CAM 2", "CAM 3", "CAM 4", "JIB", "STEADI", "GFX 1", "GFX 2", "PLAYBACK", "PGM"].map((name, i) => ({ name, ultrixId: String(i + 1), levels: "V" })));
  await bulk(vh, "dests", ["PROJ L", "PROJ R", "CONF MON", "REC 1", "REC 2", "STREAM", "LED WALL", "FOH MON"].map((name, i) => ({ name, ultrixId: String(i + 1), levels: "V" })));
  await bulk(vh, "dests", [{ name: "OUT 12 → ATEM", ultrixId: "12", levels: "V" }, { name: "OUT 13 → ATEM", ultrixId: "13", levels: "V" }]);
  await s.call("POST", `/api/routers/${vh}/videohub/push-labels`);
  let v = await rst(vh);
  for (const [d, src] of [["PROJ L", "PGM"], ["PROJ R", "PGM"], ["CONF MON", "GFX 1"], ["REC 1", "CAM 1"], ["REC 2", "CAM 2"], ["STREAM", "PGM"], ["LED WALL", "GFX 2"]]) await s.call("POST", `/api/routers/${vh}/take`, { vdest: byName(v.vdests, d).id, vsource: byName(v.vsources, src).id });
  await s.call("PUT", `/api/routers/${vh}/locks/${byName(v.vdests, "STREAM").id}`, { mode: "lock" });
  let a = await rst(at);
  const vid = (re: RegExp) => String(a.portmap.video.findIndex((x: string) => re.test(x)) + 1), aud = (re: RegExp) => String(a.portmap.audio.findIndex((x: string) => re.test(x)) + 1);
  const A8 = [1, 2, 3, 4, 5, 6, 7, 8];
  await bulk(at, "dests", [...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ name: `AUX${n}`, ultrixId: String(n), levels: "all" })), { name: "MADI OUT 1", ultrixId: "13", levels: "A1" }, { name: "MADI OUT 2", ultrixId: "14", levels: "A1" }]);
  await bulk(at, "sources", [
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ name: `CAM${n} V`, ultrixId: String(n), levels: "V" })),
    { name: "BARS", ultrixId: vid(/Color Bars/), levels: "V" }, { name: "M1PG", ultrixId: vid(/ME 1 Program/), levels: "V" },
    ...[1, 2, 3, 6].flatMap((n) => [{ name: `CAM${n} 1/2`, ultrixId: String((n - 1) * 8 + 1), levels: "A1-A8" }, { name: `CAM${n} 3/4`, ultrixId: String((n - 1) * 8 + 2), levels: "A1-A8" }]),
    { name: "MADI 5", ultrixId: aud(/^MADI 5$/), levels: "A1-A8" }, { name: "Microphone", ultrixId: aud(/Microphone/), levels: "A1-A8" },
    { name: "Program", ultrixId: aud(/^Program$/), levels: "A1-A8" }, { name: "Input 2 3/4", ultrixId: "10", levels: "A1-A8" }, { name: "Input 6 3/4", ultrixId: "42", levels: "A1-A8" },
  ]);
  await bulk(at, "virtuals", [1, 2, 3, 6].map((n) => ({ name: `CAM${n}`, levels: { 0: `CAM${n} V`, 1: `CAM${n} 1/2`, 2: `CAM${n} 3/4` } })));
  a = await rst(at);
  const atake = (d: string, src: string, levels?: number[]) => s.call("POST", `/api/routers/${at}/take`, { vdest: byName(a.vdests, d).id, vsource: byName(a.vsources, src).id, levels });
  await atake("AUX5", "BARS");
  await atake("AUX1", "CAM1"); await atake("AUX2", "CAM2"); await atake("AUX3", "CAM3"); await atake("AUX3", "MADI 5", [2]); await atake("AUX3", "Microphone", [3]);
  await atake("AUX4", "M1PG"); await atake("AUX4", "Program", [1]); await atake("AUX7", "CAM6 V"); await atake("AUX7", "Input 6 3/4", [1]);
  await atake("MADI OUT 1", "Input 2 3/4"); await atake("MADI OUT 2", "Program");
  const in5 = 4;
  await s.call("POST", "/api/ties", { name: "VH 12 to ATEM IN5", fromRouter: vh, fromDest: 11, toRouter: at, toSrc: in5, levels: "V" });
  await s.call("POST", "/api/ties", { name: "VH 13 to ATEM IN6", fromRouter: vh, fromDest: 12, toRouter: at, toSrc: 5, levels: "V" });
  await s.call("POST", "/api/ties", { name: "ATEM AUX6 to Ultrix 40", fromRouter: at, fromDest: 5, toRouter: 1, toSrc: 39, levels: "V, A1-A8" });
  await s.call("POST", `/api/routers/${at}/take`, { vdest: byName(a.vdests, "AUX5").id, vsource: byName(v.vsources, "JIB").id, srcRouter: vh });
  await s.call("POST", "/api/take", { vdest: vd("DST 014"), vsource: byName(a.vsources, "CAM4 V").id, srcRouter: at });
  await new Promise((r) => setTimeout(r, 400));
  await page.setViewportSize({ width: 1900, height: 900 });
  const shot = async (tab: string, file: string, prep?: () => Promise<void>) => { await page.click(`[data-testid=tab-${tab}]`); if (prep) await prep(); await page.waitForTimeout(500); await page.screenshot({ path: `docs/screenshot-${file}.png` }); };
  await page.selectOption("[data-testid=router-select]", String(at));
  await shot("grid", "atem-grid", async () => { await page.waitForSelector('[data-testid=routing-grid] .ag-header-cell[col-id="8"]', { state: "attached" }); });
  await shot("sources", "atem-sources");
  await shot("virtuals", "atem-virtuals");
  await shot("atem", "atem", async () => { await page.click("[data-testid=atem-tab-switcher]"); });
  await shot("atem", "atem-macro-xml", async () => { await page.click("[data-testid=atem-tab-macro]"); });
  await page.click("[data-testid=atem-tab-switcher]");
  await page.selectOption("[data-testid=router-select]", String(vh));
  await shot("grid", "videohub-grid");
  await shot("conn", "videohub-connection");
  await s.call("POST", "/api/tsl/devices", { name: "Multiviewer", direction: "in", listenPort: 0, protocol: "5.0", inMap: [{ addr: 1, router: at, vdest: byName(a.vdests, "AUX5").id }, { addr: 2, router: vh, vdest: byName(v.vdests, "PROJ L").id }] });
  for (const n of ["JIB", "PGM"]) await s.call("PUT", `/api/routers/${vh}/tally/override/${byName(v.vsources, n).id}`, { state: n === "JIB" ? "pgm" : "pvw" });
  await shot("tally", "tally-videohub", async () => { await page.waitForTimeout(300); });
  await shot("tsl", "tsl-router-map", async () => { await page.click("[data-testid=tsl-edit-Multiviewer]"); });
  await shot("settings", "settings");
  await s.call("DELETE", "/api/tally/override");
  await s.call("PUT", "/api/settings", { tallySplit: "perMe", tallyMes: [0] });
  await s.call("POST", "/api/tsl/devices", { name: "Decimator", direction: "out", protocol: "3.1", host: "127.0.0.1", port: 4999, outMap: [{ addr: 1, router: at, vdest: byName(a.vdests, "AUX1").id, me: 0 }, { addr: 2, router: at, vdest: byName(a.vdests, "AUX1").id, me: 1 }, { addr: 3, router: at, vdest: byName(a.vdests, "AUX2").id, me: null }] });
  await shot("tsl", "tsl-out-me", async () => { await page.click("[data-testid=tsl-edit-Decimator]"); });
  await shot("tally", "tally-per-me", async () => { await page.selectOption("[data-testid=router-select]", String(at)); await page.waitForTimeout(300); });
  await shot("settings", "settings-tally");
  await page.selectOption("[data-testid=router-select]", String(vh));
  await page.selectOption("[data-testid=router-select]", "1");
  await shot("grid", "grid-system-route", async () => { await page.hover(`.ag-row[row-id="${vd("DST 014")}"] .ag-cell[col-id="0"]`); await page.waitForSelector(".ag-tooltip", { timeout: 4000 }).catch(() => {}); });
  await shot("routers", "routers");
  await shot("routers", "atem-tally-option", async () => { await page.locator("tr", { hasText: "ATEM" }).first().getByText("Edit", { exact: true }).click(); await page.waitForSelector("[data-testid=router-tally]"); });
  await shot("ties", "tie-lines");
  await shot("flow", "signal-flow");
  await page.click("[data-testid=tab-grid]");
  await browser.close();
  console.log("saved docs/screenshot-{grid,sources,dests,virtuals,buses,size,connection,atem-grid,atem-sources,atem-virtuals,atem,atem-macro-xml,videohub-grid,videohub-connection,tally-videohub,tsl-router-map,tsl-out-me,tally-per-me,settings-tally,atem-tally-option,settings,grid-system-route,routers,tie-lines,signal-flow}.png");
} finally { await s.stop(); }
