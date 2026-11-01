// Browser e2e for M4: TSL devices page, tally in → grid/tally page, UMD out → display sim, UMD name column, override, alerts.
import { chromium } from "playwright";
import { startStack, waitFor } from "./harness.js";
import { TslDisplaySim, TslSwitcherSim } from "../src/tsl/sim.js";
const carbNames = new TslDisplaySim({ protocol: "3.1", transport: "tcp", port: 0 }); const carbNamePort = await carbNames.listen();

const s = await startStack({ sources: 32, dests: 32 });
let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const browser = await chromium.launch();
const inPort = 20000 + Math.floor(Math.random() * 20000);
const disp = new TslDisplaySim({ protocol: "5.0", transport: "udp", port: 0 }); const dispPort = await disp.listen();
try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  await s.call("POST", "/api/config/sources/generate", { count: 8 });
  await s.call("POST", "/api/config/dests/generate", { count: 8 });
  let st = await s.call("GET", "/api/state");
  const vs = (n: string) => st.vsources.find((v: any) => v.name === n).id, vd = (n: string) => st.vdests.find((v: any) => v.name === n).id;
  await s.call("POST", "/api/take", { vdest: vd("DST 001"), vsource: vs("SRC 001") });
  await s.call("POST", "/api/take", { vdest: vd("DST 002"), vsource: vs("SRC 002") });
  await waitFor(async () => (await s.call("GET", "/api/state")).routes[vd("DST 001")].vs === vs("SRC 001"));

  const page = await browser.newPage({ viewport: { width: 1800, height: 1100 } });
  page.on("dialog", (d) => d.accept());
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.click("[data-testid=tab-tsl]");
  await page.waitForSelector("[data-testid=tsl-page]");
  await page.click("[data-testid=tsl-add]");
  if (await page.inputValue("[data-testid=tsl-listen]") !== "4492" || await page.inputValue("[data-testid=tsl-protocol]") !== "5.0") throw new Error("defaults should be TSL 5.0 on 4492");
  await page.fill("[data-testid=tsl-name]", "Carbonite");
  await page.selectOption("[data-testid=tsl-protocol]", "3.1");
  if (await page.inputValue("[data-testid=tsl-listen]") !== "4490") throw new Error("3.1 UDP default port should be 4490");
  if (await page.inputValue("[data-testid=tsl-pgmbit]") !== "2" || await page.inputValue("[data-testid=tsl-pvwbit]") !== "1") throw new Error("Carbonite 3.1 should default program=tally2 preview=tally1");
  await page.fill("[data-testid=tsl-listen]", String(inPort));
  await page.click("[data-testid=tsl-inmap-add]"); await page.selectOption("[data-testid=tsl-inmap-dest-0]", String(vd("DST 001")));
  await page.click("[data-testid=tsl-inmap-add]"); await page.selectOption("[data-testid=tsl-inmap-dest-1]", String(vd("DST 002")));
  await page.click("[data-testid=tsl-save]");
  await page.waitForSelector("[data-testid=tsl-row-Carbonite]");
  await page.waitForFunction(() => /listening/.test(document.querySelector("[data-testid=tsl-status-Carbonite]")?.textContent ?? ""));
  ok("TSL devices page: add a TSL 3.1 UDP tally-in device with Carbonite tally bits and an address map; status listening");

  const sw = new TslSwitcherSim({ protocol: "3.1", transport: "udp", port: inPort, pgmBit: 2, pvwBit: 1 }); await sw.open();
  await sw.send([{ addr: 1, pgm: true, pvw: false }, { addr: 2, pgm: false, pvw: true }]);
  await page.waitForFunction(() => /receiving/.test(document.querySelector("[data-testid=tsl-status-Carbonite]")?.textContent ?? ""));
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=tsl-seen] tbody tr").length === 2);
  ok("tally from the simulated switcher is received and listed");

  await page.click("[data-testid=tab-grid]");
  const tallyOf = (row: number) => page.getAttribute(`[data-testid=routing-grid] .ag-row[row-id="${row}"] .ag-cell[col-id="all"] [data-testid=tally]`, "data-tally", { timeout: 4000 });
  if (await tallyOf(vd("DST 001")) !== "pgm" || await tallyOf(vd("DST 002")) !== "pvw") throw new Error("grid tally indicators wrong");
  ok("routing grid shows red (program) / green (preview) on the routed sources");
  const api = await s.call("GET", "/api/tally"); if (api.srcTally[vs("SRC 001")] !== "pgm" || api.srcTally[vs("SRC 002")] !== "pvw") throw new Error("API tally wrong");
  ok("API /api/tally and snapshot carry srcTally");

  // UMD out to a simulated Ultrix MV
  await page.click("[data-testid=tab-tsl]"); await page.click("[data-testid=tsl-add]");
  await page.fill("[data-testid=tsl-name]", "Ultrix MV"); await page.selectOption("[data-testid=tsl-direction]", "out");
  if (await page.inputValue("[data-testid=tsl-port]") !== "4492") throw new Error("out default port 4492");
  await page.fill("[data-testid=tsl-host]", "127.0.0.1"); await page.fill("[data-testid=tsl-port]", String(dispPort));
  await page.click("[data-testid=tsl-outmap-add]"); await page.fill("[data-testid=tsl-outmap-addr-0]", "1001"); await page.selectOption("[data-testid=tsl-outmap-dest-0]", String(vd("DST 001")));
  await page.click("[data-testid=tsl-save]");
  await waitFor(() => disp.state.get(1001)?.text === "SRC 001" && disp.state.get(1001)!.pgm, 4000, "MV UMD");
  ok("UMD out: simulated multiviewer gets 'SRC 001' with program tally on index 1001");

  // UMD name column
  await page.click("[data-testid=tab-sources]");
  const umdCell = `[data-testid=cfg-sources] .ag-row[row-id="${vs("SRC 001")}"] .ag-cell[col-id="umd"]`;
  await page.waitForSelector(umdCell);
  if ((await page.textContent(umdCell))?.trim() !== "SRC 001") throw new Error("UMD falls back to the name");
  await page.dblclick(umdCell); await page.keyboard.press("Control+A"); await page.keyboard.type("Wide Shot"); await page.keyboard.press("Enter");
  await waitFor(() => disp.state.get(1001)?.text === "Wide Shot", 4000, "UMD rename to MV");
  await page.waitForFunction((sel) => document.querySelector(sel)?.textContent?.trim() === "Wide Shot", umdCell);
  ok("UMD name column edits live; MV updates");
  const csv = await (await fetch(s.base() + "/api/config/sources/csv", { headers: { authorization: `Bearer ${s.token}` } })).text();
  if (!/umd_name/.test(csv) || !/Wide Shot/.test(csv)) throw new Error("CSV lacks UMD: " + csv.slice(0, 80));
  ok("CSV export has umd_name");

  // tally test page
  await page.click("[data-testid=tab-tally]");
  await page.click("[data-testid='force-pgm-SRC 005']");
  await page.waitForFunction(() => document.querySelector("[data-testid='tally-state-SRC 005']")?.getAttribute("data-tally") === "pgm");
  await page.click("[data-testid='force-off-SRC 001']");
  await waitFor(() => disp.state.get(1001)?.pgm === false, 4000, "override off");
  await page.click("[data-testid=tally-clear]");
  await waitFor(() => disp.state.get(1001)?.pgm === true, 4000, "override cleared");
  ok("tally page forces program / off and clears overrides; MV follows");

  // Carbonite both ways: same device sends tally in and receives names out on TCP
  await page.click("[data-testid=tab-tsl]"); await page.click("[data-testid=tsl-edit-Carbonite]");
  await page.selectOption("[data-testid=tsl-direction]", "both");
  if (await page.isChecked("[data-testid=tsl-sendtally]")) throw new Error("send tally out should default off for both");
  if (await page.inputValue("[data-testid=tsl-outtransport]") !== "tcp" || await page.inputValue("[data-testid=tsl-port]") !== "5727") throw new Error("Carbonite names should default to TCP 5727");
  if (!await page.isChecked("[data-testid=tsl-samemap]")) throw new Error("both should reuse the tally-in map");
  if (await page.$("[data-testid=tsl-outmap-add]")) throw new Error("separate out map hidden when reusing the in map");
  await page.fill("[data-testid=tsl-host]", "127.0.0.1"); await page.fill("[data-testid=tsl-port]", String(carbNamePort));
  await page.click("[data-testid=tsl-save]");
  await waitFor(() => carbNames.state.get(1)?.text === "Wide Shot" && carbNames.state.get(2)?.text === "SRC 002" && carbNames.state.get(1)!.raw === 0, 5000, "Carbonite names");
  await sw.send([{ addr: 1, pgm: true, pvw: false }]);
  await waitFor(async () => (await s.call("GET", "/api/tally")).srcTally[vs("SRC 001")] === "pgm", 4000, "tally still in");
  ok("direction both: Carbonite keeps sending tally and receives UMD names on its own addresses over TCP 5727, no tally echoed");

  // frame IP ≠ names IP: tally from any source still accepted; Received + packet log show the source IP:port
  await sw.send([{ addr: 2, pgm: true, pvw: false }]);
  await page.waitForFunction(() => /127\.0\.0\.1:\d+/.test(document.querySelector("[data-testid=tsl-seen]")?.textContent ?? ""), null, { timeout: 5000 });
  await page.waitForFunction(() => { const t = document.querySelector("[data-testid=tsl-log]")?.textContent ?? ""; return /127\.0\.0\.1:\d+/.test(t) && /Carbonite/.test(t) && /3\.1|5\.0/.test(t); }, null, { timeout: 5000 });
  await page.fill("[data-testid=tsl-mon-port]", "0"); await page.click("[data-testid=tsl-mon-add]"); // invalid → error, no crash
  ok("Received table and packet log show the sender IP:port; tally accepted regardless of names IP");

  // alert for a device that can't connect
  await s.call("POST", "/api/tsl/devices", { name: "Dead MV", protocol: "5.0", transport: "tcp", direction: "out", host: "127.0.0.1", port: 1, outMap: [] });
  await page.waitForFunction(() => [...document.querySelectorAll("[data-testid=alert]")].some((a) => /Dead MV/.test(a.textContent ?? "")), null, { timeout: 5000 });
  ok("offline TSL device raises an alert");
  // flood: many received addresses + log lines must not trap Save off-screen (laptop viewports)
  const flood = () => sw.send(Array.from({ length: 120 }, (_, i) => ({ addr: i + 1, pgm: i % 3 === 0, pvw: i % 3 === 1 })));
  await page.click("[data-testid=tab-tsl]"); await page.click("[data-testid=tsl-edit-Carbonite]");
  for (let i = 0; i < 4; i++) await flood();
  await page.waitForFunction(() => (document.querySelectorAll("[data-testid=tsl-seen] tbody tr").length >= 100), null, { timeout: 5000 });
  for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(vp); await page.waitForTimeout(200);
    const save = page.locator("[data-testid=tsl-save]");
    await page.evaluate(() => document.querySelector("[data-testid=tsl-editor]")!.scrollIntoView({ block: "start" }));
    const inView = async () => { const b = await save.boundingBox(); return !!b && b.y >= 0 && b.y + b.height <= vp.height; };
    if (!await inView()) throw new Error(`Save not visible at ${vp.width}x${vp.height}`);
    const pg = page.locator("[data-testid=tsl-page]");
    const sh = await pg.evaluate((el) => el.scrollHeight - el.clientHeight); if (sh <= 0) throw new Error("TSL page does not scroll");
    for (const id of ["tsl-seen-box", "tsl-log-box"]) { const h = await page.locator(`[data-testid=${id}]`).evaluate((el) => [el.clientHeight, el.scrollHeight]); if (h[0] > 330 || h[1] <= h[0]) throw new Error(`${id} not capped with its own scroll: ${h}`); }
    await pg.evaluate((el) => { el.scrollTop = el.scrollHeight; }); const bottom = await pg.evaluate((el) => el.scrollTop);
    await flood(); await flood(); await page.waitForTimeout(1500); // live re-renders
    const after = await pg.evaluate((el) => el.scrollTop); if (Math.abs(after - bottom) > 40) throw new Error(`scroll jumped ${bottom} → ${after}`);
    await page.evaluate(() => document.querySelector("[data-testid=tsl-editor]")!.scrollIntoView({ block: "center" }));
    if (!await inView()) throw new Error(`Save not visible mid-page at ${vp.width}x${vp.height}`);
    await save.click({ trial: false, timeout: 3000 });
    await page.waitForFunction(() => /saved Carbonite/.test(document.body.textContent ?? ""), null, { timeout: 4000 });
  }
  await page.setViewportSize({ width: 1800, height: 1100 });
  ok("120 received addresses + flooding log: Save stays visible/clickable, page scrolls, tables capped, no scroll jumps (1440x900, 1280x720)");
  sw.close();
  await page.screenshot({ path: "/tmp/tsl-page.png" });
  await page.click("[data-testid=tab-tsl]"); await page.click("[data-testid=tsl-edit-Carbonite]"); await page.waitForTimeout(1200); await page.screenshot({ path: "/tmp/tsl-config.png" });
  await page.click("[data-testid=tab-grid]"); await page.waitForTimeout(300); await page.screenshot({ path: "/tmp/tsl-grid.png" });
  console.log(`\nE2E TSL PASSED (${pass} checks)`);
} catch (e) { console.error("E2E TSL FAILED:", e); process.exitCode = 1; }
finally { await browser.close(); await disp.close(); await carbNames.close(); await s.stop(); }
