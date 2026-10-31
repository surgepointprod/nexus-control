// Browser e2e: drives the Magnum-style routing grid and the Configuration pages in headless Chromium against server + simulator.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { chromium, Page } from "playwright";
import { startStack, waitFor } from "./harness.js";
import { UltrixSimulator } from "../src/sim/simulator.js";

const s = await startStack({ sources: 48, dests: 40 });
let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const browser = await chromium.launch();
const cellSel = (row: number, col: string | number, grid = "") => `${grid ? `[data-testid=${grid}] ` : ""}.ag-row[row-id="${row}"] .ag-cell[col-id="${col}"]`;
async function typeInto(page: Page, row: number, col: string | number, text: string, key = "Enter", grid = "") {
  await page.click(cellSel(row, col, grid));
  await page.keyboard.type(text[0]);
  await page.waitForSelector(".se input");
  await page.keyboard.type(text.slice(1), { delay: 10 });
  await page.waitForTimeout(60);
  await page.keyboard.press(key);
}
const msg = (page: Page) => page.textContent("[data-testid=msg]");
try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  await s.call("POST", "/api/config/sources/generate", { count: 20 });
  await s.call("POST", "/api/config/dests/generate", { count: 16 });
  const cam = await s.call("POST", "/api/vsources", { name: "CAM1", levels: { 0: { t: "p", port: 2 }, 1: { t: "p", port: 2 }, 3: { t: "p", port: 3 } } });
  let st = await s.call("GET", "/api/state");
  const VD: Record<number, number> = {}; for (const v of st.vdests) VD[+v.name.slice(4) - 1] = v.id; // physical dest → virtual dest id
  await s.call("PUT", `/api/vdests/${VD[4]}/levels/2`, { dest: null }); // DST 005 has no A2

  const page = await browser.newPage({ viewport: { width: 2800, height: 1500 } });
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.waitForSelector('.ag-header-cell[col-id="0"]', { state: "attached", timeout: 8000 }).catch(async (e) => { await page.screenshot({ path: "/tmp/dbg.png" }); throw e; });
  const headers = await page.$$eval(".ag-header-cell[col-id]", (h) => h.map((x) => x.getAttribute("col-id")));
  if (!["all", "0", "1", "16"].every((c) => headers.includes(c))) throw new Error("level columns missing: " + headers);
  await page.waitForFunction(() => new Set([...document.querySelectorAll("[data-testid=routing-grid] .ag-row[row-id]")].map((r) => r.getAttribute("row-id"))).size === 16, null, { timeout: 4000 }).catch(() => {});
  const nrows = await page.evaluate(() => new Set([...document.querySelectorAll("[data-testid=routing-grid] .ag-row[row-id]")].map((r) => r.getAttribute("row-id"))).size);
  if (nrows !== 16) throw new Error("rows != virtual dests: " + nrows);
  ok("levels V..A16 are columns; rows are the 16 virtual destinations");
  if (await page.isChecked("[data-testid=direct-toggle]") || await page.$("[data-testid=direct-badge]")) throw new Error("direct routing should be off by default");
  await page.check("[data-testid=direct-toggle]"); await page.waitForSelector("[data-testid=direct-badge]");
  await page.reload(); await page.waitForSelector("[data-testid=direct-badge]", { timeout: 8000 });
  if ((await page.textContent("[data-testid=direct-badge]"))!.trim() !== "● DIRECT ROUTING ENABLED ●") throw new Error("direct badge text");
  if (!(await page.$(".content .bar [data-testid=direct-badge]")) || await page.$("[data-testid=sidebar] [data-testid=direct-badge]") || await page.$(".content .bar button.primary")) throw new Error("direct badge should replace TAKE in the routing toolbar");
  const cr = await page.$eval("[data-testid=footer-credit] a", (a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")].join("|"));
  if (cr !== "Surge Point Productions|https://www.surgepointproductions.com|_blank|noopener") throw new Error("credit link: " + cr);
  if (!(await page.$("link[rel=icon][href='/favicon.svg']")) || !(await page.$("link[rel=apple-touch-icon]"))) throw new Error("favicon links missing");
  await page.click("[data-testid=nav-toggle]"); if (await page.isVisible("[data-testid=tab-sources]")) throw new Error("sidebar should collapse");
  await page.click("[data-testid=nav-toggle]"); await page.waitForSelector("[data-testid=tab-sources]");
  ok("sidebar collapses and expands; favicon + apple-touch-icon linked");
  ok("footer credit 'Nexus Control by Surge Point Productions' links out in a new tab (rel=noopener)");
  ok("queued mode is the default; Direct routing toggle replaces TAKE with a red badge in the toolbar and is remembered after reload (localStorage)");

  await page.click(cellSel(VD[0], 0)); await page.keyboard.type("s"); await page.waitForSelector(".se input"); await page.keyboard.type("rc 01", { delay: 10 });
  const hi = await page.textContent(".se-list li.hi");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  if (!/SRC 010/.test(hi ?? "")) throw new Error("highlight " + hi);
  await waitFor(() => s.sim.xpt[0][0] === 9 && s.sim.xpt[1][0] !== 9, 3000, "autocomplete pick");
  await page.waitForFunction((sel) => /SRC 010/.test(document.querySelector(sel)?.textContent ?? ""), cellSel(VD[0], 0));
  ok("type-ahead: 'src 01' highlights SRC 010; Enter routed it on V only; tally shows the virtual name");

  await typeInto(page, VD[1], 2, "SRC 007");
  await waitFor(() => s.sim.xpt[2][1] === 6, 3000, "A2 route");
  ok("typing a virtual in an A2 cell routes just that level");

  await typeInto(page, VD[2], "all", "cam1");
  await waitFor(() => s.sim.xpt[0][2] === 2 && s.sim.xpt[1][2] === 2 && s.sim.xpt[3][2] === 3, 3000, "all levels vs");
  st = await s.call("GET", "/api/state");
  if (st.subs["2:0"] !== cam.id || st.subs["2:3"] !== cam.id || st.subs["2:2"] !== undefined) throw new Error("subs wrong");
  await page.waitForSelector(`${cellSel(VD[2], 0)}.sub`);
  ok("All-levels column routes + subscribes every level both sides map; cells show the virtual");

  await typeInto(page, VD[4], "all", "SRC 012");
  await page.waitForFunction(() => /skipped 1: A2 \(DST 005 has no A2 destination\)/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""));
  await page.waitForSelector(`${cellSel(VD[4], 2)}.nolvl`);
  ok(`levels a virtual destination lacks are skipped and reported: ${(await msg(page))?.slice(0, 90)}…`);

  // Regression: All-levels take on a router with real ACK latency must land every level in one burst.
  s.sim.ackDelayMs = 150; const t0 = Date.now();
  await typeInto(page, VD[5], "all", "SRC 015");
  await waitFor(() => s.sim.xpt.every((row) => row[5] === 14), 1200, "all 17 levels in one burst");
  const burstMs = Date.now() - t0; s.sim.ackDelayMs = 0;
  await page.waitForFunction(() => /TAKE: 17 crosspoint\(s\) — routed SRC 015 → DST 006: V, A1(–|, .*)A16/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""), null, { timeout: 3000 });
  ok(`All-levels take with 150 ms ACK latency: all 17 levels routed in ${burstMs} ms; summary names the levels`);

  // Regression: an All-levels take always overwrites breakaways, including when the typed source is the one the All cell shows.
  await typeInto(page, VD[6], "all", "SRC 010");
  await waitFor(() => s.sim.xpt.every((row) => row[6] === 9), 3000, "base all take");
  await typeInto(page, VD[6], 0, "SRC 003"); await typeInto(page, VD[6], 3, "SRC 004");
  await waitFor(() => s.sim.xpt[0][6] === 2 && s.sim.xpt[3][6] === 3, 3000, "breakaways");
  for (const [name, port] of [["SRC 003", 2], ["SRC 010", 9], ["SRC 010", 9]] as const) {
    s.sim.externalRoute(5, 6, 0); // stale/out-of-band level too
    await typeInto(page, VD[6], "all", name);

    await waitFor(() => s.sim.xpt.every((row) => row[6] === port), 3000, `All take ${name} overwrites every breakaway`);
    const st2 = await s.call("GET", "/api/state");
    const vd = st2.vdests.find((v: any) => v.id === VD[6]);
    if (!Object.entries(vd.levels).every(([l, d]) => st2.subs[`${d}:${l}`] === st2.vsources.find((v: any) => v.name === name).id)) throw new Error("subs not reset");
  }
  ok("All-levels take overwrites breakaways (V, A3, out-of-band A5) on every level, even re-typing the shown/same source");

  const before = s.sim.xpt[0][3];
  await typeInto(page, VD[3], 0, "NOPE 99");
  await page.waitForSelector(`${cellSel(VD[3], 0)}.err`);
  let m = await msg(page);
  if (!/unknown source "NOPE 99"/.test(m ?? "") || s.sim.xpt[0][3] !== before) throw new Error("bad error: " + m);
  await typeInto(page, VD[3], 5, "CAM1");
  await page.waitForFunction(() => /CAM1 has no A5 source/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""));
  ok(`invalid name / missing level rejected with clear error: ${m}`);

  // unmapped physical source shows its raw number
  s.sim.externalRoute(0, 8, 33);
  await page.waitForSelector(`${cellSel(VD[8], 0)}.unmapped`);
  if (!/#34/.test((await page.textContent(cellSel(VD[8], 0))) ?? "")) throw new Error("unmapped text");
  ok("physical source with no virtual shows as #34, marked unmapped");

  // multi-select V..A1 on dests 5..7 then fill down from dest 5
  await typeInto(page, VD[5], 0, "SRC 020"); await typeInto(page, VD[5], 1, "SRC 019");
  await waitFor(() => s.sim.xpt[1][5] === 18, 3000, "seed fill");
  await page.click(cellSel(VD[5], 0)); await page.waitForSelector(`${cellSel(VD[5], 0)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.click(cellSel(VD[7], 1), { modifiers: ["Shift"] });
  await page.waitForFunction(() => document.querySelectorAll(".ag-cell.sel").length === 6, null, { timeout: 2000 }).catch(() => {});
  if ((await page.locator(".ag-cell.sel").count()) !== 6) throw new Error("range not selected");
  await page.keyboard.press("Control+d"); await page.waitForTimeout(300);
  await waitFor(() => [6, 7].every((d) => s.sim.xpt[0][d] === 19 && s.sim.xpt[1][d] === 18), 3000, "fill-down");
  ok("shift-select range + Ctrl+D fill-down routed 4 crosspoints");

  await page.click(cellSel(VD[10], 0));
  await page.waitForSelector(`${cellSel(VD[10], 0)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData("text/plain", "SRC 015\tCAM1\nSRC 016\tSRC 017\n"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt })); });
  await waitFor(() => s.sim.xpt[0][10] === 14 && s.sim.xpt[1][10] === 2 && s.sim.xpt[0][11] === 15 && s.sim.xpt[1][11] === 16, 3000, "paste");
  st = await s.call("GET", "/api/state"); if (st.subs["10:1"] !== cam.id) throw new Error("paste VS sub");
  ok("paste of a 2×2 TSV block routed virtuals level by level");

  await page.uncheck("[data-testid=direct-toggle]");
  await typeInto(page, VD[12], 0, "SRC 004");
  await page.waitForSelector(`${cellSel(VD[12], 0)}.preset`);
  if (s.sim.xpt[0][12] === 3) throw new Error("queued routed early");
  await page.keyboard.press("Control+Enter");
  await waitFor(() => s.sim.xpt[0][12] === 3, 3000, "queued take");
  ok("queued mode: entry shows as queued (yellow), routes only on TAKE (Ctrl+Enter)");
  await page.check("[data-testid=direct-toggle]");

  await s.call("PUT", `/api/locks/${VD[14]}`, { mode: "lock" });
  await page.waitForSelector(`${cellSel(VD[14], 0)}.lock`);
  await typeInto(page, VD[14], 0, "SRC 005");
  await page.waitForFunction(() => /held/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""));
  ok("lock indicator shown; typing on a locked virtual destination reports held");

  s.sim.externalRoute(0, 2, 44);
  await page.waitForSelector(`${cellSel(VD[2], 0)}.div`);
  ok("external change shows diverged indicator on the subscribed cell");

  // ---- Configuration: Sources (logical name → Ultrix source number per level)
  await page.click("[data-testid=tab-sources]");
  const G = "cfg-sources";
  await page.waitForSelector(`[data-testid=${G}] .ag-row[row-id="-1"]`);
  if (await page.$(`[data-testid=${G}] .ag-header-cell[col-id="0"]`)) throw new Error("per-level columns still on Sources");
  await typeInto(page, cam.id, 2001, "34", "Enter", G);
  await waitFor(async () => { const l = (await s.call("GET", "/api/state")).vsources.find((v: any) => v.id === cam.id).levels; return l[0].port === 33 && l[3].port === 33; }, 3000, "repoint");
  ok("Sources grid: one Ultrix ID column — typing 34 sets CAM1 on all its levels");
  await typeInto(page, cam.id, 2002, "V, A1", "Enter", G);
  await waitFor(async () => Object.keys((await s.call("GET", "/api/state")).vsources.find((v: any) => v.id === cam.id).levels).join() === "0,1", 3000, "levels");
  await typeInto(page, cam.id, 2002, "V A1 A3", "Enter", G);
  await waitFor(async () => Object.keys((await s.call("GET", "/api/state")).vsources.find((v: any) => v.id === cam.id).levels).join() === "0,1,3", 3000, "levels 2");
  ok("Sources grid: Levels column limits CAM1 to V, A1 (then V, A1, A3)");
  await typeInto(page, cam.id, 2001, "bogus", "Enter", G);
  await page.waitForSelector(`${cellSel(cam.id, 2001, G)}.err`);
  await typeInto(page, cam.id, 2002, "Z9", "Enter", G);
  await page.waitForSelector(`${cellSel(cam.id, 2002, G)}.err`);
  ok("Sources grid: a name instead of a number, or a bad level list, is flagged, nothing changed");
  await typeInto(page, -1, "name", "NEW CAM", "Enter", G);
  await waitFor(async () => (await s.call("GET", "/api/state")).vsources.some((v: any) => v.name === "NEW CAM"), 3000, "create");
  ok("typing a name in a blank row creates a source");
  await page.click(cellSel(-1, "name", G)); await page.waitForSelector(`${cellSel(-1, "name", G)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData("text/plain", "GFX 1\t40\tall\n"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt })); });
  await waitFor(async () => (await s.call("GET", "/api/state")).vsources.some((v: any) => v.name === "GFX 1"), 3000, "paste create");
  ok("pasting an Excel block (name + numbers) creates GFX 1");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "csv-")), "sources.csv");
  fs.writeFileSync(f, "name,ultrix_id,levels\nMIC 9,9,all\nSRC 001,2,\n");
  await page.setInputFiles("[data-testid=cfg-import]", f);
  await page.waitForFunction(() => /1 created, 1 updated/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""));
  ok("CSV import (merge) from the toolbar: 1 created, 1 updated");

  // ---- Configuration: Virtuals (combinations of sources by name)
  await page.click("[data-testid=tab-virtuals]");
  const VG = "cfg-virtuals";
  await page.waitForSelector(`[data-testid=${VG}] .ag-row[row-id="-1"]`);
  await page.click(cellSel(-1, "name", VG)); await page.waitForSelector(`${cellSel(-1, "name", VG)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData("text/plain", "PGM\tCAM1\tCAM1\tGFX 1.A1\n"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt })); });
  await waitFor(async () => (await s.call("GET", "/api/state")).vsources.some((v: any) => v.name === "PGM"), 3000, "paste virtual");
  st = await s.call("GET", "/api/state");
  const pgm = st.vsources.find((v: any) => v.name === "PGM"), gfx = st.vsources.find((v: any) => v.name === "GFX 1");
  if (pgm.kind !== "virtual" || pgm.levels[0].id !== cam.id || pgm.levels[2].id !== gfx.id || pgm.levels[2].level !== 1) throw new Error("paste content " + JSON.stringify(pgm));
  ok("Virtuals grid: PGM built from source names (V/A1 = CAM1, A2 = GFX 1.A1 level override)");
  await typeInto(page, pgm.id, 3, "40", "Enter", VG);
  await page.waitForSelector(`${cellSel(pgm.id, 3, VG)}.err`);
  ok("Virtuals grid: Ultrix numbers rejected (type a source name)");
  await page.click(cellSel(pgm.id, 4, VG)); await page.keyboard.type("gfx");
  await page.waitForSelector(".se-list li .k.src", { timeout: 3000 }); await page.keyboard.press("Escape");
  ok("type-ahead lists logical sources with a SRC badge");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-testid=cfg-export]")]);
  const exported = fs.readFileSync(await dl.path(), "utf8");
  if (!/^name,V,A1/.test(exported) || !/PGM,CAM1,CAM1,GFX 1\.A1/.test(exported)) throw new Error("export " + exported.slice(0, 200));
  ok("Virtuals CSV export uses source names (NAME.LEVEL for overrides)");

  // ---- Configuration: Buses (logical buses)
  if (!/^Virtuals \(\d+\)$/.test((await page.textContent("[data-testid=tab-virtuals]"))!.trim())) throw new Error("Virtuals tab label");
  await page.click("[data-testid=tab-subs]");
  const SG = "cfg-subs";
  await page.waitForSelector(`[data-testid=${SG}] .ag-row[row-id="-1"]`);
  await page.click(cellSel(-1, "name", SG)); await page.waitForSelector(`${cellSel(-1, "name", SG)}.ag-cell-focus`); await page.waitForTimeout(150);
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData("text/plain", "PGM BUS\tmain programme\tall\n"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt })); });
  await waitFor(async () => (await s.call("GET", "/api/state")).vsources.some((v: any) => v.name === "PGM BUS"), 3000, "paste sub");
  st = await s.call("GET", "/api/state");
  const pbus = st.vsources.find((v: any) => v.name === "PGM BUS");
  if (pbus.kind !== "bus" || pbus.description !== "main programme" || pbus.carries.length !== 17) throw new Error("sub " + JSON.stringify(pbus));
  if (!/^Buses \(\d+\)$/.test((await page.textContent("[data-testid=tab-subs]"))!.trim())) throw new Error("Buses tab label");
  ok("Buses page: pasted row creates PGM BUS (description, carries all 17 levels); tab shows the count");
  await page.click("[data-testid=tab-grid]");
  await page.waitForSelector(`[data-testid=routing-grid] .ag-row[row-id="${-pbus.id}"] .subtag`);
  if ((await page.textContent(`[data-testid=routing-grid] .ag-row[row-id="${-pbus.id}"]`))!.indexOf("BUS PGM BUS") < 0) throw new Error("BUS row label");
  await page.click(cellSel(VD[9], "all")); await page.keyboard.type("p"); await page.waitForSelector(".se input"); await page.keyboard.type("gm bu", { delay: 10 }); await page.waitForTimeout(80);
  await page.waitForSelector(".se-list li .k.sub", { timeout: 3000 });
  if ((await page.textContent(".se-list li .k.sub"))!.trim() !== "BUS") throw new Error("BUS badge");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await s.call("GET", "/api/state")).subs[`9:0`] === pbus.id, 3000, "follow sub").catch(async (e) => { console.log("MSG", await msg(page), await page.isChecked("[data-testid=direct-toggle]"), JSON.stringify((await s.call("GET", "/api/state")).subs)); throw e; });
  ok("bus offered in type-ahead with a purple BUS badge; DST 010 now follows it");
  await typeInto(page, -pbus.id, "all", "CAM1");
  const camNow = (await s.call("GET", "/api/state")).vsources.find((v: any) => v.name === "CAM1");
  await waitFor(() => [0, 1, 3].every((l) => s.sim.xpt[l][9] === camNow.levels[l].port), 3000, "route into sub").catch(async (e) => { console.log("MSG", await msg(page)); throw e; });
  await page.waitForFunction(([sel]) => { const c = document.querySelector(sel); return !!c && /PGM BUS/.test(c.textContent ?? "") && /CAM1/.test(c.querySelector(".under")?.textContent ?? ""); }, [cellSel(VD[9], 0)], { timeout: 3000 });
  await page.waitForSelector(`${cellSel(-pbus.id, 0)} b.src`);
  ok("routing CAM1 into the BUS row reroutes the follower; tally shows PGM BUS with CAM1 in grey; BUS row shows what is routed in");
  await page.click(cellSel(VD[10], "all")); await page.keyboard.type("p"); await page.waitForSelector(".se input"); await page.keyboard.type("gm", { delay: 10 });
  await page.waitForSelector(".se-list li .k.vs", { timeout: 3000 });
  if ((await page.textContent(".se-list li .k.vs"))!.trim() !== "VIRT") throw new Error("VIRT badge");
  await page.keyboard.press("Escape");
  ok("virtuals carry a VIRT badge in type-ahead");
  await page.click("[data-testid=tab-subs]");
  let warned = "";
  const onDlg = (d: any) => { if (/in use/.test(d.message())) warned = d.message(); d.accept(); };
  page.on("dialog", onDlg);
  await page.click(`[data-testid=${SG}] .ag-row[row-id="${pbus.id}"] [data-testid=sub-del]`);
  await waitFor(async () => !(await s.call("GET", "/api/state")).vsources.some((v: any) => v.id === pbus.id), 3000, "sub deleted");
  page.off("dialog", onDlg);
  if (!/in use: followed by .*DST 010/.test(warned)) throw new Error("no in-use warning: " + warned);
  ok("deleting a bus in use warns (followed by DST 010) before forcing");

  // ---- Configuration: destinations
  await page.click("[data-testid=tab-dests]");
  const D = "cfg-dests";
  await page.waitForSelector(`[data-testid=${D}] .ag-row[row-id="${VD[4]}"]`);
  await typeInto(page, VD[4], 2001, "30", "Enter", D);
  await waitFor(async () => { const l = (await s.call("GET", "/api/state")).vdests.find((v: any) => v.id === VD[4]).levels; return l[16] === 29 && l[0] === 29; }, 3000, "vd level").catch(async (e) => { console.log("MSG", await msg(page), JSON.stringify((await s.call("GET", "/api/state")).vdests.find((v: any) => v.id === VD[4]))); throw e; });
  await typeInto(page, VD[4], "name", "MON LEFT", "Enter", D);
  await waitFor(async () => (await s.call("GET", "/api/state")).vdests.some((v: any) => v.name === "MON LEFT"), 3000, "rename");
  await typeInto(page, VD[3], 2001, "CAM1", "Enter", D);
  await page.waitForSelector(`${cellSel(VD[3], 2001, D)}.err`);
  ok("Destinations grid: Ultrix ID 30 on all levels, rename to MON LEFT; non-numbers rejected");

  // ---- Router size
  await page.click("[data-testid=tab-size]");
  await page.fill("[data-testid=size-dests]", "64"); await page.click("[data-testid=size-save]");
  await waitFor(async () => (await s.call("GET", "/api/state")).size.dests === 64, 3000, "size");
  ok("Router size page sets the matrix size");

  // ---- API tokens
  await page.click("[data-testid=tab-tokens]");
  await page.fill("[data-testid=token-name]", "Companion PCR1"); await page.click("[data-testid=token-create]");
  const secret = await page.textContent("[data-testid=token-secret]");
  if (!secret?.startsWith("nxc_")) throw new Error("no secret shown");
  await page.waitForSelector("[data-testid=token-list] >> text=Companion PCR1");
  const okTok = await fetch(s.base() + "/api/state", { headers: { authorization: `Bearer ${secret}` } });
  ok("API tokens: create shows the secret once and lists it; the token authenticates");
  page.once("dialog", (d) => d.accept()); await page.click("[data-testid='token-revoke-Companion PCR1']");
  await page.waitForSelector("text=No API tokens yet.");
  const gone = await fetch(s.base() + "/api/state", { headers: { authorization: `Bearer ${secret}` } });
  if (okTok.status !== 200 || gone.status !== 401) throw new Error(`token auth ${okTok.status}/${gone.status}`);
  ok("API tokens: Revoke removes it and the token stops working");

  // ---- Router connection
  const other = new UltrixSimulator({ sources: 48, dests: 40, levels: 17 }); const otherPort = await other.listen(0);
  try {
    await page.click("[data-testid=tab-conn]");
    await page.waitForSelector("[data-testid=conn-state]:has-text('connected')");
    await page.fill("[data-testid=conn-port]", "99999"); await page.click("[data-testid=conn-save]");
    await page.waitForSelector("[data-testid=msg]:has-text('Not saved')");
    ok("Router connection: invalid port rejected");
    await page.fill("[data-testid=conn-host]", "127.0.0.1"); await page.fill("[data-testid=conn-port]", String(otherPort));
    await page.check("[data-testid=conn-debug]"); await page.click("[data-testid=conn-save]");
    await page.waitForSelector(`[data-testid=conn-status]:has-text("connected to 127.0.0.1:${otherPort}")`);
    await waitFor(() => other.clients.size === 1 && s.sim.clients.size === 0, 3000, "switch");
    const c = await s.call("GET", "/api/config/connection");
    if (!c.settings.debugFrames || c.settings.port !== otherPort) throw new Error("conn not saved");
    ok("Router connection: Save & reconnect moves the driver to the new host/port live; status shows connected");
    await other.close();
    await page.waitForSelector("[data-testid=conn-state]:has-text('disconnected')");
    await page.waitForSelector("[data-testid=conn-error]:has-text('ECONNREFUSED')", { timeout: 6000 });
    ok("Router connection: dropped router shows disconnected + last error");
  } finally { await other.close().catch(() => {}); }

  // ---- Regression: page must never hang on "Connecting…"
  const port = new URL(s.base()).port;
  const p6 = await browser.newPage();
  await p6.goto(`http://[::1]:${port}/`); await p6.waitForSelector('input[type="password"]', { timeout: 5000 });
  ok("IPv6 loopback (macOS 'localhost' → ::1) reaches the server");
  await p6.evaluate(() => localStorage.setItem("surge.token", "stale-token-from-another-database")); await p6.reload();
  await p6.waitForSelector('input[type="password"]', { timeout: 5000 });
  ok("stale saved token → sign-in page instead of endless 'Connecting…'");
  await p6.fill('input[type="password"]', "surge"); await p6.click("button.primary");
  await p6.waitForSelector("[data-testid=tab-grid]", { timeout: 5000 });
  await s.call("PUT", "/api/config/connection", { host: "127.0.0.1", port: 1, useSimulator: false });
  await p6.reload(); await p6.waitForSelector("text=Ultrix offline", { timeout: 5000 });
  ok("router offline: UI still loads the grid and shows 'Ultrix offline'");
  await s.app.stop();
  await p6.waitForSelector("[data-testid=server-unreachable]", { timeout: 6000 });
  ok("server stopped: visible 'can't reach the Nexus Control server' banner");
  await p6.close();
  console.log(`\nUI E2E PASSED (${pass} checks)`);
} catch (e) { console.error(e); console.log(`\nUI E2E FAILED after ${pass} checks`); process.exitCode = 1; }
finally { await browser.close(); await s.stop().catch(() => {}); }
