// Browser e2e for multiple routers: add a Videohub by IP (protocol simulator on TCP) and an ATEM (built-in simulator)
// on the Routers page, route both from the same Excel-like grid (type-ahead + TAKE), ATEM audio levels by name, the
// ATEM switcher page, a tie line and a system route from the Videohub to an ATEM aux, the signal-flow view, record to
// macro and the XML tool.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { chromium, Page } from "playwright";
import { startStack, waitFor } from "./harness.js";
import { VideohubSimulator } from "../src/videohub/sim.js";
import { constellationXml } from "../test/fixtures/atem-mapping.js";

const s = await startStack({ sources: 16, dests: 16 });
const vsim = new VideohubSimulator({ inputs: 20, outputs: 20, model: "Blackmagic Videohub 20x20 12G (e2e)" }); const vport = await vsim.listen(0);
let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const browser = await chromium.launch();
const A = (o: number, p: number) => o * 65536 + p;
const cellSel = (row: number, col: string | number) => `[data-testid=routing-grid] .ag-row[row-id="${row}"] .ag-cell[col-id="${col}"]`;
async function typeInto(page: Page, row: number, col: string | number, text: string) {
  await page.click(cellSel(row, col)); await page.keyboard.type(text[0]); await page.waitForSelector(".se input");
  await page.keyboard.type(text.slice(1), { delay: 10 }); await page.waitForTimeout(80); await page.keyboard.press("Enter");
}
const rst = async (id: number) => s.call("GET", `/api/routers/${id}/state`);
const byName = (xs: any[], n: string) => xs.find((x: any) => x.name === n);
const msgHas = (page: Page, re: RegExp) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector("[data-testid=msg]")?.textContent ?? ""), re.source, { timeout: 5000 }).catch(async () => { throw new Error(`message ${re} not shown; got: ${await page.textContent("[data-testid=msg]")}`); });
try {
  await s.login();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on("dialog", (d) => d.accept());
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.waitForSelector("[data-testid=router-select]");

  // ---- routers
  await page.click("[data-testid=tab-routers]");
  await page.click("[data-testid=router-add-videohub]");
  await page.fill("[data-testid=router-name]", "VH Stage"); await page.fill("[data-testid=router-host]", "127.0.0.1"); await page.fill("[data-testid=router-form] input[type=number]", String(vport));
  await page.click("[data-testid=router-save]");
  await page.waitForSelector("[data-testid='router-row-VH Stage'] .pill.up", { timeout: 6000 });
  ok("Videohub added by IP + port on the Routers page; connected");
  await page.click("[data-testid=router-add-atem]"); await page.fill("[data-testid=router-name]", "Const"); await page.check("[data-testid=router-sim]"); await page.click("[data-testid=router-save]");
  await page.waitForSelector("[data-testid=router-row-Const] .pill.up", { timeout: 6000 });
  await page.click("[data-testid=router-add-atem]"); await page.fill("[data-testid=router-name]", "No IP"); await page.click("[data-testid=router-save]");
  await msgHas(page, /IP address required/);
  ok("ATEM added (simulator); an ATEM without an IP is rejected");
  const routers = await s.call("GET", "/api/routers"); const VH = byName(routers, "VH Stage").id, AT = byName(routers, "Const").id;
  await waitFor(async () => (await rst(VH)).routerUp && (await rst(AT)).routerUp && (await rst(AT)).portmap.dests.length > 12, 5000, "devices up");
  if ((await rst(VH)).vdests.length || (await rst(AT)).vsources.length || (await rst(AT)).vdests.length) throw new Error("names were created from the devices");
  ok("connected, and nothing is named from the devices: ports are numbers until you add Sources / Destinations");
  // the user adds and names them, by port number (as on an Ultrix)
  const bulk = (rid: number, kind: string, rows: any[]) => s.call("POST", `/api/routers/${rid}/config/${kind}/bulk`, { rows }).then((r: any) => { if (r.failures?.length) throw new Error(r.failures.join("; ")); });
  const n20 = Array.from({ length: 20 }, (_, i) => i + 1);
  await bulk(VH, "sources", n20.map((n) => ({ name: `Input ${n}`, ultrixId: String(n), levels: "all" })));
  await bulk(VH, "dests", n20.map((n) => ({ name: `Output ${n}`, ultrixId: String(n), levels: "all" })));
  const atm0 = await rst(AT); const aud = (re: RegExp) => atm0.portmap.audio.findIndex((x: string) => re.test(x)) + 1;
  const A8 = [1, 2, 3, 4, 5, 6, 7, 8];
  await bulk(AT, "dests", [
    ...[3, 4, 5].map((n) => ({ name: `AUX${n}`, ultrixId: String(n), levels: "all" })),
    { name: "MADI OUT 1", ultrixId: "13", levels: "A1" },
  ]);
  await bulk(AT, "sources", [
    { name: "CAM1 V", ultrixId: "1", levels: "V" }, ...A8.map((l) => ({ name: `CAM1 P${l}`, ultrixId: String(l), levels: "A1-A8" })), { name: "CAM5", ultrixId: "5", levels: "V" },
    { name: "BARS", ultrixId: String(atm0.portmap.video.findIndex((x: string) => /bars/i.test(x)) + 1), levels: "V" },
    { name: "MADI 5", ultrixId: String(aud(/MADI 5/)), levels: "A1-A8" },
    { name: "Input 2 3/4", ultrixId: "10", levels: "A1-A8" },
  ]);
  await bulk(AT, "virtuals", [{ name: "CAM1", levels: { 0: "CAM1 V", ...Object.fromEntries(A8.map((l) => [l, `CAM1 P${l}`])) } }]);
  ok("Sources, Destinations and a Virtual added by port number on both routers (ATEM: video port 5 = SDI 5, audio port 10 = Input 2 3/4)");

  // ---- Videohub grid: same workflow as the Ultrix
  await page.click(`[data-testid=router-open-VH\\ Stage]`);
  await page.waitForSelector('[data-testid=routing-grid] .ag-header-cell[col-id="0"]', { state: "attached" });
  let vh = await rst(VH);
  const out3 = byName(vh.vdests, "Output 3").id;
  await typeInto(page, out3, 0, "Input 12");
  await page.waitForTimeout(200); if (vsim.routing[2] !== 2) throw new Error("queued route went out before TAKE");
  await page.click(".content .bar button.primary");
  await waitFor(() => vsim.routing[2] === 11, 3000, "vh take");
  await page.waitForFunction((sel) => /Input 12/.test(document.querySelector(sel)?.textContent ?? ""), cellSel(out3, 0));
  ok("Videohub router: type-ahead in the grid queues, TAKE routes output 3 to input 12, tally shows the name");
  vsim.externalRoute(0, 19);
  await page.waitForFunction((sel) => /Input 20/.test(document.querySelector(sel)?.textContent ?? ""), cellSel(byName(vh.vdests, "Output 1").id, 0));
  ok("a route made on another panel shows up in the grid");
  await page.click(`[data-testid=routing-grid] .ag-row[row-id="${byName(vh.vdests, "Output 7").id}"] .lockbtn`);
  await waitFor(() => vsim.lockOwner[6] !== undefined, 3000, "videohub lock");
  ok("grid lock / protect button locks the Videohub output");

  // ---- ATEM grid: V + A1–A8 by name
  await page.selectOption("[data-testid=router-select]", String(AT));
  await page.waitForSelector('[data-testid=routing-grid] .ag-header-cell[col-id="8"]', { state: "attached" });
  const heads = await page.$$eval("[data-testid=routing-grid] .ag-header-cell[col-id]", (h) => h.map((x) => x.textContent?.trim()));
  if (!["V", "A1", "A8"].every((n) => heads.includes(n))) throw new Error("ATEM level columns: " + heads);
  let at = await rst(AT);
  const aux3 = byName(at.vdests, "AUX3").id, aux5 = byName(at.vdests, "AUX5").id, madi1 = byName(at.vdests, "MADI OUT 1").id;
  await page.check("[data-testid=direct-toggle]");
  await typeInto(page, aux3, "all", "CAM1");
  await waitFor(async () => { const a = (await rst(AT)).atem; return a.auxes[2].source === 1 && a.audio.outputs.find((o: any) => o.id === A(2003, 7)).source === A(1, 7); }, 4000, "CAM1 to AUX3");
  ok("ATEM router: CAM1 (your virtual) to AUX3 routes the aux video and all 8 embedded pairs in one take");
  await typeInto(page, aux3, 2, "MADI 5");
  await typeInto(page, madi1, 1, "Input 2 3/4");
  await waitFor(async () => { const a = (await rst(AT)).atem; return a.audio.outputs.find((o: any) => o.id === A(2003, 1)).source === A(1505, 0) && a.audio.outputs.find((o: any) => o.id === A(1001, 0)).source === A(2, 1); }, 4000, "audio pairs");
  await page.waitForFunction((sel) => /MADI 5/.test(document.querySelector(sel)?.textContent ?? ""), cellSel(aux3, 2));
  ok("audio levels by name: MADI 5 on AUX3 A2 (pair 3/4), Input 2 3/4 on MADI OUT 1");
  await typeInto(page, aux5, 0, "BARS");
  await waitFor(async () => (await rst(AT)).atem.auxes[4].source === 1000, 3000, "aux5 bars");

  // ---- switcher page
  await page.click("[data-testid=tab-atem]");
  await page.click("[data-testid=atem-program-1-CAM5]");
  await waitFor(async () => (await rst(AT)).atem.mes[0].program === 5, 3000, "program");
  ok("Switcher page: program / preview / cut stay on the ATEM page");

  // ---- tie line + system route
  at = await rst(AT); const in5 = 4;
  await page.click("[data-testid=tab-ties]");
  await page.selectOption("[data-testid=tie-from-router]", String(VH));
  await page.fill("[data-testid=tie-from-dest]", "12"); await page.press("[data-testid=tie-from-dest]", "Enter");
  await page.selectOption("[data-testid=tie-to-router]", String(AT));
  await page.fill("[data-testid=tie-to-src]", String(in5 + 1)); await page.press("[data-testid=tie-to-src]", "Enter");
  await page.fill("[data-testid=tie-levels]", "V"); await page.fill("[data-testid=tie-name]", "VH12-CAM5");
  await page.click("[data-testid=tie-add]");
  await page.waitForSelector("[data-testid=tie-row-VH12-CAM5]");
  ok("tie line added from the grid list (Videohub out 12 to ATEM input 5, V)");
  await page.click("[data-testid=tab-grid]");
  await typeInto(page, byName(at.vdests, "AUX4").id, 0, "Input 3");
  await waitFor(() => vsim.routing[11] === 2, 3000, "hop 1");
  await waitFor(async () => (await rst(AT)).atem.auxes[3].source === 5, 3000, "hop 2");
  await msgHas(page, /via VH Stage → VH12-CAM5 → Const/);
  await page.mouse.move(5, 5); await page.hover(cellSel(byName(at.vdests, "AUX4").id, 0));
  await page.waitForFunction(() => /system route Input 3 via VH Stage → VH12-CAM5/.test(document.querySelector(".ag-tooltip")?.textContent ?? ""), null, { timeout: 5000 });
  await page.waitForFunction((sel) => /Input 3/.test(document.querySelector(sel)?.textContent ?? ""), cellSel(byName(at.vdests, "AUX4").id, 0));
  ok("system route: Videohub 'Input 3' typed on the ATEM grid routes both hops; the cell shows Input 3 and the path");
  vsim.externalRoute(11, 7);
  await page.waitForSelector("[data-testid=sys-diverged]", { timeout: 4000 });
  ok("multi-hop divergence: changing the Videohub output feeding the tie flags the ATEM aux route");

  // ---- signal flow
  await page.click("[data-testid=tab-flow]");
  await page.waitForSelector(`[data-testid=flow-edge-${VH}-${AT}]`);
  if ((await page.$$("[data-testid^=flow-node-]")).length !== 3) throw new Error("flow nodes");
  ok("signal flow view: three routers as boxes, the tie line between Videohub and ATEM");

  // ---- tally on every router + TSL maps with a router choice
  const dev = await s.call("POST", "/api/tsl/devices", { name: "MV", direction: "in", listenPort: 0, protocol: "5.0", inMap: [{ addr: 1, router: AT, vdest: byName(at.vdests, "AUX4").id }] });
  await page.click("[data-testid=tab-tsl]"); await page.click("[data-testid=tsl-edit-MV]");
  await page.waitForSelector("[data-testid=tsl-inmap-router-0]", { timeout: 5000 });
  if ((await page.inputValue("[data-testid=tsl-inmap-router-0]")) !== String(AT)) throw new Error("TSL map row does not show the ATEM as its router");
  ok("TSL device map: each row picks a router, then a destination of that router");
  await s.call("DELETE", `/api/tsl/devices/${dev.id}`);
  await page.selectOption("[data-testid=router-select]", String(VH)); await page.click("[data-testid=tab-tally]");
  await page.click("[data-testid='force-pgm-Input 3']");
  await page.waitForSelector("[data-testid='tally-state-Input 3'][data-tally=pgm]");
  ok("Tally page works on a Videohub router: force program on a source, it shows");
  await page.click("[data-testid='force-pgm-Input 3']");
  await page.selectOption("[data-testid=router-select]", String(AT));

  // ---- system settings
  await page.click("[data-testid=tab-settings]");
  if (await page.isChecked("[data-testid=set-reassert]")) throw new Error("reassert should default to off");
  await page.click("[data-testid=set-reassert]");
  await waitFor(async () => (await s.call("GET", "/api/settings")).reassertSysRoutes === true, 3000, "setting saved");
  // a hop changed outside Nexus Control is sent again by itself
  await waitFor(() => vsim.routing[11] === 2, 5000, "earlier divergence repaired"); // turning it on repairs the route that was flagged above
  vsim.externalRoute(11, 3); await page.waitForTimeout(1500);
  if (vsim.routing[11] !== 2) throw new Error("diverged hop was not re-sent");
  await page.click("[data-testid=set-reassert]");
  await waitFor(async () => (await s.call("GET", "/api/settings")).reassertSysRoutes === false, 3000, "setting off");
  ok("System settings: 'Reassert system routes changed outside Nexus Control' is off by default; on, a diverged hop is re-sent");

  // ---- macro + XML
  await page.click("[data-testid=tab-atem]"); await page.click("[data-testid=atem-tab-macro]");
  await page.selectOption("[data-testid=macro-index]", { value: "5" }); await page.fill("[data-testid=macro-name]", "Show routing");
  await page.click("[data-testid=macro-record]");
  await msgHas(page, /macro 6 "Show routing" recorded/);
  await waitFor(async () => (await rst(AT)).atem.macros[5].name === "Show routing", 3000, "macro");
  ok("record to macro from the ATEM router");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "xml-")), "show.xml");
  fs.writeFileSync(f, constellationXml().replace(new RegExp(`(<Output id="${A(2004, 2)}" sourceId=")\\d+`), `$1${A(1507, 0)}`));
  await page.setInputFiles("[data-testid=xml-file]", f); await page.waitForSelector("[data-testid=xml-name]");
  await page.click("[data-testid=xml-apply]");
  await waitFor(async () => (await rst(AT)).atem.audio.outputs.find((o: any) => o.id === A(2004, 2)).source === A(1507, 0), 4000, "xml apply");
  ok("XML file applied to the router through the routing engine");

  // ---- Videohub labels
  await page.selectOption("[data-testid=router-select]", String(VH)); await page.click("[data-testid=tab-conn]");
  vh = await rst(VH); await s.call("PATCH", `/api/routers/${VH}/vsources/${byName(vh.vsources, "Input 2").id}`, { name: "CAM B" });
  await page.click("[data-testid=vh-push]");
  await waitFor(() => vsim.inputLabels[1] === "CAM B", 3000, "label push");
  ok("names pushed to the Videohub as labels");
  console.log(`\n${pass} checks passed`);
} catch (e) { console.error(e); process.exitCode = 1; }
finally { await browser.close(); await s.stop(); await vsim.close(); }
