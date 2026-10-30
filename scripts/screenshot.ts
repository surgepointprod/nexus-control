// Headless screenshots of the running UI (requires `npm run build:web` and `npx playwright install chromium`).
import { chromium } from "playwright";
import { startStack, waitFor } from "./harness.js";

const s = await startStack({ sources: 48, dests: 40 });
try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  await s.call("POST", "/api/config/sources/generate", { count: 12 });
  await s.call("POST", "/api/config/dests/generate", { count: 14 });
  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: { 0: { t: "p", port: 20 }, 1: { t: "p", port: 20 }, 2: { t: "p", port: 21 } } });
  const cam2 = await s.call("POST", "/api/vsources", { name: "CAM2", levels: { 0: { t: "p", port: 22 }, 1: { t: "p", port: 23 } } });
  const mic = await s.call("POST", "/api/vsources", { name: "MIC3", levels: { 1: { t: "p", port: 30 }, 2: { t: "p", port: 31 } } });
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
  for (const [tab, file] of [["sources", "sources"], ["dests", "dests"], ["virtuals", "virtuals"], ["subs", "subscriptions"], ["size", "size"], ["conn", "connection"]]) {
    await page.click(`[data-testid=tab-${tab}]`); await page.waitForTimeout(500);
    await page.screenshot({ path: `docs/screenshot-${file}.png` });
  }
  await browser.close();
  console.log("saved docs/screenshot-{grid,sources,dests,virtuals,subscriptions,size,connection}.png");
} finally { await s.stop(); }
