// Headless screenshots of the running UI (requires `npm run build:web` and `npx playwright install chromium`).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { chromium } from "playwright";
import { constellationXml } from "../test/fixtures/atem-mapping.js";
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
  // Blackmagic Videohub + ATEM (built-in simulators)
  const vhd = await s.call("POST", "/api/bmd/devices", { kind: "videohub", name: "Smart Videohub", simulator: true });
  const atd = await s.call("POST", "/api/bmd/devices", { kind: "atem", name: "Constellation 2ME", simulator: true });
  await waitFor(async () => { const b = (await s.call("GET", "/api/state")).bmd; return b.every((d: any) => d.videohub?.synced || d.atem); });
  for (const [i, l] of ["CAM 1", "CAM 2", "CAM 3", "CAM 4", "JIB", "STEADI", "GFX 1", "GFX 2", "PLAYBACK", "PGM"].entries()) await s.call("PUT", `/api/bmd/videohub/${vhd.id}/label`, { kind: "input", index: i, label: l });
  for (const [i, l] of ["PROJ L", "PROJ R", "CONF MON", "REC 1", "REC 2", "STREAM", "LED WALL", "FOH MON"].entries()) await s.call("PUT", `/api/bmd/videohub/${vhd.id}/label`, { kind: "output", index: i, label: l });
  await s.call("POST", `/api/bmd/videohub/${vhd.id}/route`, { routes: [{ output: 0, input: 9 }, { output: 1, input: 9 }, { output: 2, input: 6 }, { output: 3, input: 0 }, { output: 4, input: 1 }, { output: 5, input: 9 }, { output: 6, input: 7 }] });
  await s.call("PUT", `/api/bmd/videohub/${vhd.id}/lock`, { output: 5, mode: "lock" });
  const A = (o: number, p: number) => o * 65536 + p;
  await s.call("POST", `/api/bmd/atem/${atd.id}/audio-route`, { routes: [{ output: A(2001, 1), source: A(1, 0) }, { output: A(2002, 0), source: A(2, 0) }, { output: A(2002, 1), source: A(2, 1) }, { output: A(2003, 0), source: A(1301, 0) }, { output: A(2004, 0), source: A(2801, 0) }] });
  await s.call("POST", `/api/bmd/atem/${atd.id}/audio-presets`, { name: "Show A" });
  await new Promise((r) => setTimeout(r, 300));
  const shot = async (tab: string, file: string, prep?: () => Promise<void>) => { await page.click(`[data-testid=tab-${tab}]`); if (prep) await prep(); await page.waitForTimeout(400); await page.screenshot({ path: `docs/screenshot-${file}.png` }); };
  await shot("bmd", "bmd-devices", async () => { await page.click("[data-testid=bmd-edit-Constellation\\ 2ME]"); });
  await shot("vh", "videohub", async () => { await page.click("[data-testid=vh-view-list]"); await page.selectOption("[data-testid=vh-src-8]", "4"); });
  await shot("vh", "videohub-matrix", async () => { await page.click("[data-testid=vh-view-matrix]"); });
  await page.click("[data-testid=vh-view-list]");
  await shot("atem", "atem", async () => { await page.click("[data-testid=atem-tab-switcher]"); });
  await shot("atem", "atem-audio", async () => { await page.click("[data-testid=atem-tab-audio]"); await page.selectOption("[data-testid='audio-Aux 5-1/2']", String(A(5, 0))); });
  await shot("atem", "atem-audio-xpt", async () => { await page.click("[data-testid=audio-view-xpt]"); await page.selectOption("[data-testid=audio-xpt-out]", "2003"); });
  await shot("atem", "atem-audio-bulk", async () => { await page.click("[data-testid=audio-view-bulk]"); await page.click("[data-testid=audio-macro-open]"); });
  await page.click("[data-testid=audio-macro-open]"); await page.click("[data-testid=audio-view-grid]");
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shot-")); const f = path.join(dir, "constellation-8k.xml"); fs.writeFileSync(f, constellationXml({ auxes: 24, inputs: 20 }));
    await shot("atem", "atem-xml-mapping", async () => { await page.click("[data-testid=atem-tab-xml]"); await page.setInputFiles("[data-testid=xml-file]", f); await page.waitForSelector("[data-testid=xml-mapping]"); await page.click("[data-testid=xmlmap-view-grid]"); await page.click("[data-testid=xmlmap-kind-Aux]"); await page.selectOption("[data-testid='xmlmap-Aux3-5/6']", String(A(1505, 0))); await page.selectOption("[data-testid='xmlmap-Aux14-1/2']", String(A(4, 2))); });
  }
  await page.click("[data-testid=atem-tab-switcher]");
  await browser.close();
  console.log("saved docs/screenshot-{grid,sources,dests,virtuals,buses,size,connection,bmd-devices,videohub,videohub-matrix,atem,atem-audio,atem-audio-xpt,atem-audio-bulk,atem-xml-mapping}.png");
} finally { await s.stop(); }
