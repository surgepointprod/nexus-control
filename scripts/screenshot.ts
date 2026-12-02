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
  await waitFor(async () => (await rst(vh)).vdests.length === 40 && (await rst(at)).vsources.length > 0, 6000, "routers");
  let v = await rst(vh);
  const byName = (xs: any[], n: string) => xs.find((x: any) => x.name === n);
  for (const [i, l] of ["CAM 1", "CAM 2", "CAM 3", "CAM 4", "JIB", "STEADI", "GFX 1", "GFX 2", "PLAYBACK", "PGM"].entries()) await s.call("PATCH", `/api/routers/${vh}/vsources/${byName(v.vsources, `Input ${i + 1}`).id}`, { name: l });
  for (const [i, l] of ["PROJ L", "PROJ R", "CONF MON", "REC 1", "REC 2", "STREAM", "LED WALL", "FOH MON"].entries()) await s.call("PATCH", `/api/routers/${vh}/vdests/${byName(v.vdests, `Output ${i + 1}`).id}`, { name: l });
  await s.call("POST", `/api/routers/${vh}/videohub/push-labels`);
  v = await rst(vh);
  for (const [d, src] of [["PROJ L", "PGM"], ["PROJ R", "PGM"], ["CONF MON", "GFX 1"], ["REC 1", "CAM 1"], ["REC 2", "CAM 2"], ["STREAM", "PGM"], ["LED WALL", "GFX 2"]]) await s.call("POST", `/api/routers/${vh}/take`, { vdest: byName(v.vdests, d).id, vsource: byName(v.vsources, src).id });
  await s.call("PUT", `/api/routers/${vh}/locks/${byName(v.vdests, "STREAM").id}`, { mode: "lock" });
  let a = await rst(at);
  const atake = (d: string, src: string, levels?: number[]) => s.call("POST", `/api/routers/${at}/take`, { vdest: byName(a.vdests, d).id, vsource: byName(a.vsources, src).id, levels });
  await atake("AUX5", "BARS");
  await atake("AUX1", "CAM1"); await atake("AUX2", "CAM2"); await atake("AUX3", "CAM3"); await atake("AUX3", "MADI 5", [2]); await atake("AUX3", "Microphone", [3]);
  await atake("AUX4", "M1PG"); await atake("AUX4", "Program", [1]); await atake("AUX7", "CAM6 V"); await atake("AUX7", "Input 6 3/4", [1]);
  await atake("MADI OUT 1", "Input 2 3/4"); await atake("MADI OUT 2", "Program");
  const in5 = a.portmap.video.indexOf("Camera 5");
  await s.call("POST", "/api/ties", { name: "VH 12 to ATEM IN5", fromRouter: vh, fromDest: 11, toRouter: at, toSrc: in5, levels: "V" });
  await s.call("POST", "/api/ties", { name: "VH 13 to ATEM IN6", fromRouter: vh, fromDest: 12, toRouter: at, toSrc: a.portmap.video.indexOf("Camera 6"), levels: "V" });
  await s.call("POST", "/api/ties", { name: "ATEM AUX6 to Ultrix 40", fromRouter: at, fromDest: a.portmap.dests.indexOf("Aux 6"), toRouter: 1, toSrc: 39, levels: "V, A1-A8" });
  await s.call("POST", `/api/routers/${at}/take`, { vdest: byName(a.vdests, "AUX5").id, vsource: byName(v.vsources, "JIB").id, srcRouter: vh });
  await s.call("POST", "/api/take", { vdest: vd("DST 014"), vsource: byName(a.vsources, "CAM4").id, srcRouter: at });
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
  await page.selectOption("[data-testid=router-select]", "1");
  await shot("grid", "grid-system-route", async () => { await page.hover(`.ag-row[row-id="${vd("DST 014")}"] .ag-cell[col-id="0"]`); await page.waitForSelector(".ag-tooltip", { timeout: 4000 }).catch(() => {}); });
  await shot("routers", "routers");
  await shot("ties", "tie-lines");
  await shot("flow", "signal-flow");
  await page.click("[data-testid=tab-grid]");
  await browser.close();
  console.log("saved docs/screenshot-{grid,sources,dests,virtuals,buses,size,connection,atem-grid,atem-sources,atem-virtuals,atem,atem-macro-xml,videohub-grid,videohub-connection,grid-system-route,routers,tie-lines,signal-flow}.png");
} finally { await s.stop(); }
