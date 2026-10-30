// Headless screenshot of the running UI (requires `npm run build:web` and `npx playwright install chromium`).
import { chromium } from "playwright";
import { startStack, waitFor } from "./harness.js";

const s = await startStack({ sources: 48, dests: 40 });
try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: { 0: { t: "p", port: 2 }, 1: { t: "p", port: 2 }, 2: { t: "p", port: 3 } } });
  const cam2 = await s.call("POST", "/api/vsources", { name: "CAM2", levels: { 0: { t: "p", port: 4 }, 1: { t: "p", port: 5 } } });
  const pgm = await s.call("POST", "/api/vsources", { name: "PGM", levels: { 0: { t: "v", id: cam.id }, 1: { t: "v", id: cam.id }, 2: { t: "v", id: cam.id } } });
  for (const d of [0, 1, 2, 5]) await s.call("POST", "/api/take", { dest: d, source: { t: "v", id: pgm.id } });
  for (const d of [3, 4]) await s.call("POST", "/api/take", { dest: d, source: { t: "v", id: cam2.id } });
  await s.call("POST", "/api/take", { dest: 6, source: { t: "p", port: 9 } });
  await s.call("PUT", "/api/locks/1", { mode: "lock" }); await s.call("PUT", "/api/locks/6", { mode: "protect" });
  await new Promise((r) => setTimeout(r, 200));
  s.sim.externalRoute(0, 5, 11);
  await new Promise((r) => setTimeout(r, 200));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.waitForSelector(".ag-row");
  s.sim.externalRoute(1, 3, 20); // alert lands while UI is open
  await page.check(".toggle input"); // preset mode: DST 008 V <- SRC 005 shown as pending preset
  await page.click('.ag-row[row-id="7"] .ag-cell[col-id="0"]'); await page.keyboard.type("S"); await page.waitForSelector(".se input");
  await page.keyboard.type("RC 005", { delay: 10 }); await page.keyboard.press("Enter");
  await page.click('.ag-row[row-id="9"] .ag-cell[col-id="1"]'); await page.keyboard.type("c"); await page.waitForSelector(".se input");
  await page.keyboard.type("am", { delay: 10 }); // leave the type-ahead popup open
  await page.waitForTimeout(500);
  await page.screenshot({ path: "docs/screenshot-grid.png" });
  await page.keyboard.press("Escape"); await page.waitForTimeout(100);
  await page.click("text=Virtual sources");
  await page.waitForTimeout(400);
  await page.screenshot({ path: "docs/screenshot-vsources.png" });
  await browser.close();
  console.log("saved docs/screenshot-grid.png, docs/screenshot-vsources.png");
} finally { await s.stop(); }
