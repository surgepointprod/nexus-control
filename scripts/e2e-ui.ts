// Browser e2e: drives the Magnum-style grid in headless Chromium against server + simulator.
import { chromium, Page } from "playwright";
import { startStack, waitFor } from "./harness.js";

const s = await startStack({ sources: 48, dests: 40 });
let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const browser = await chromium.launch();
const cellSel = (d: number, col: string | number) => `.ag-row[row-id="${d}"] .ag-cell[col-id="${col}"]`;
async function typeInto(page: Page, d: number, col: string | number, text: string, key = "Enter") {
  await page.click(cellSel(d, col));
  await page.keyboard.type(text[0]);
  await page.waitForSelector(".se input");
  await page.keyboard.type(text.slice(1), { delay: 10 });
  await page.waitForTimeout(60);
  await page.keyboard.press(key);
}
try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: { 0: { t: "p", port: 2 }, 1: { t: "p", port: 2 }, 3: { t: "p", port: 3 } } });
  const page = await browser.newPage({ viewport: { width: 2800, height: 1000 } });
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.waitForSelector('.ag-header-cell[col-id="0"]', { state: "attached", timeout: 8000 }).catch(async (e) => { await page.screenshot({ path: "/tmp/dbg.png" }); throw e; });
  const headers = await page.$$eval(".ag-header-cell[col-id]", (h) => h.map((x) => x.getAttribute("col-id")));
  if (!["all", "0", "1", "16"].every((c) => headers.includes(c))) throw new Error("level columns missing: " + headers);
  ok("levels V..A16 are columns; destinations are rows");

  await page.click(cellSel(0, 0)); await page.keyboard.type("s"); await page.waitForSelector(".se input"); await page.keyboard.type("rc 01", { delay: 10 });
  const hi = await page.textContent(".se-list li.hi");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  if (!/SRC 010/.test(hi ?? "")) throw new Error("highlight " + hi);
  await waitFor(() => s.sim.xpt[0][0] === 9 && s.sim.xpt[1][0] !== 9, 3000, "autocomplete pick");
  ok("type-ahead: 'src 01' highlights SRC 010; Enter routed it on V only");

  await typeInto(page, 1, 2, "SRC 007");
  await page.waitForTimeout(100);
  await waitFor(() => s.sim.xpt[2][1] === 6, 3000, "A2 route");
  ok("typing a source in an A2 cell routes just that level");

  await typeInto(page, 2, "all", "cam1");
  await waitFor(() => s.sim.xpt[0][2] === 2 && s.sim.xpt[1][2] === 2 && s.sim.xpt[3][2] === 3, 3000, "all levels vs");
  let st = await s.call("GET", "/api/state");
  if (st.subs["2:0"] !== cam.id || st.subs["2:3"] !== cam.id || st.subs["2:2"] !== undefined) throw new Error("subs wrong");
  await page.waitForSelector(`${cellSel(2, 0)}.sub`);
  ok("typing a VS in the All-levels column routes + subscribes all its mapped levels; cells show subscription");

  const before = s.sim.xpt[0][3];
  await typeInto(page, 3, 0, "NOPE 99");
  await page.waitForSelector(`${cellSel(3, 0)}.err`);
  const m = await page.textContent("[data-testid=msg]");
  if (!/unknown source "NOPE 99"/.test(m ?? "") || s.sim.xpt[0][3] !== before) throw new Error("bad error: " + m);
  ok(`invalid name rejected with clear error: ${m}`);

  // multi-select V..A1 on dests 5..7 then fill down from dest 5
  await typeInto(page, 5, 0, "SRC 020"); await typeInto(page, 5, 1, "SRC 021");
  await waitFor(() => s.sim.xpt[1][5] === 20, 3000, "seed fill");
  await page.click(cellSel(5, 0)); await page.waitForSelector(`${cellSel(5, 0)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.click(cellSel(7, 1), { modifiers: ["Shift"] });
  await page.waitForFunction(() => document.querySelectorAll(".ag-cell.sel").length === 6, null, { timeout: 2000 }).catch(() => {});
  if ((await page.locator(".ag-cell.sel").count()) !== 6) throw new Error("range not selected");
  await page.keyboard.press("Control+d"); await page.waitForTimeout(300);
  await waitFor(() => [6, 7].every((d) => s.sim.xpt[0][d] === 19 && s.sim.xpt[1][d] === 20), 3000, "fill-down");
  ok("shift-select range + Ctrl+D fill-down routed 4 crosspoints");

  // paste a 2x2 block at dest 10, V
  await page.click(cellSel(10, 0));
  await page.waitForSelector(`${cellSel(10, 0)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData("text/plain", "SRC 030\tCAM1\nSRC 031\tSRC 032\n"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt })); });
  await waitFor(() => s.sim.xpt[0][10] === 29 && s.sim.xpt[1][10] === 2 && s.sim.xpt[0][11] === 30 && s.sim.xpt[1][11] === 31, 3000, "paste");
  st = await s.call("GET", "/api/state"); if (st.subs["10:1"] !== cam.id) throw new Error("paste VS sub");
  ok("paste of a 2×2 TSV block routed sources and a VS level");

  // preset mode
  await page.check(".toggle input");
  await typeInto(page, 12, 0, "SRC 040");
  await page.waitForSelector(`${cellSel(12, 0)}.preset`);
  if (s.sim.xpt[0][12] === 39) throw new Error("preset routed early");
  await page.keyboard.press("Control+Enter");
  await waitFor(() => s.sim.xpt[0][12] === 39, 3000, "preset take");
  ok("preset mode: entry shows as preset, routes only on TAKE (Ctrl+Enter)");
  await page.uncheck(".toggle input");

  // locked dest -> held
  await s.call("PUT", "/api/locks/14", { mode: "lock" });
  await page.waitForSelector(`${cellSel(14, 0)}.lock`);
  await typeInto(page, 14, 0, "SRC 005");
  await page.waitForFunction(() => /held/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""));
  ok("lock indicator shown; typing on a locked destination reports held");

  // external change -> diverged indicator
  s.sim.externalRoute(0, 2, 44);
  await page.waitForSelector(`${cellSel(2, 0)}.div`);
  ok("external change shows diverged indicator on the subscribed cell");

  // VS editor: same grid style + repoint by typing
  await page.click("text=Virtual sources");
  await page.waitForSelector("[data-testid=vs-grid] .ag-row");
  await typeInto(page, cam.id, 0, "SRC 033");
  await waitFor(() => s.sim.xpt[0][2] === 32, 3000, "repoint via VS grid");
  await typeInto(page, cam.id, 2, "bogus");
  await page.waitForSelector(`[data-testid=vs-grid] ${cellSel(cam.id, 2)}.err`);
  ok("VS editor uses the same type-ahead grid: repoint rerouted subscribers; invalid name flagged");
  console.log(`\nUI E2E PASSED (${pass} checks)`);
} catch (e) { console.error(e); console.log(`\nUI E2E FAILED after ${pass} checks`); process.exitCode = 1; }
finally { await browser.close(); await s.stop(); }
