// Browser e2e for Blackmagic devices: add a Videohub by IP (a protocol simulator on TCP) and an ATEM (built-in
// simulator) from Configuration, route from the list / matrix with TAKE, edit labels and locks, switch the ATEM, route
// Fairlight audio, store/recall a preset, and edit an ATEM XML file (synthetic test file, made-up element names).
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { chromium, Page } from "playwright";
import { startStack, waitFor } from "./harness.js";
import { VideohubSimulator } from "../src/videohub/sim.js";
import { constellationXml } from "../test/fixtures/atem-mapping.js";

const s = await startStack({ sources: 16, dests: 16 });
const vsim = new VideohubSimulator({ inputs: 20, outputs: 20, model: "Blackmagic Videohub 20x20 12G (e2e)" }); const vport = await vsim.listen(0);
let pass = 0; const ok = (m: string) => { pass++; console.log("  ✔", m); };
const browser = await chromium.launch();
const msg = (page: Page) => page.textContent("[data-testid=msg]");
const A = (o: number, p: number) => o * 65536 + p;
const bmd = async (name: string) => (await s.call("GET", "/api/state")).bmd.find((d: any) => d.name === name);
try {
  await s.login();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("dialog", (dd) => dd.accept());
  await page.goto(s.base());
  await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
  await page.waitForSelector("[data-testid=tab-bmd]");

  // ---- configuration
  await page.click("[data-testid=tab-bmd]");
  await page.click("[data-testid=bmd-add-videohub]");
  await page.fill("[data-testid=bmd-name]", "VH Stage"); await page.fill("[data-testid=bmd-host]", "127.0.0.1"); await page.fill("[data-testid=bmd-port]", String(vport));
  await page.click("[data-testid=bmd-save]");
  await page.waitForSelector("[data-testid='bmd-status-VH Stage'].up", { timeout: 5000 });
  if (!(await page.textContent("[data-testid='bmd-row-VH Stage']"))!.includes("20×20")) throw new Error("model / size missing");
  ok("Videohub added by IP + port; status connected, model and 20×20 size shown");
  await page.click("[data-testid=bmd-add-atem]");
  await page.fill("[data-testid=bmd-name]", "Const"); await page.check("[data-testid=bmd-sim]");
  await page.click("[data-testid=bmd-save]");
  await page.waitForSelector("[data-testid=bmd-status-Const].up", { timeout: 5000 });
  ok("ATEM added (built-in simulator), status connected");
  await page.click("[data-testid=bmd-add-atem]"); await page.fill("[data-testid=bmd-name]", "No IP"); await page.click("[data-testid=bmd-save]");
  await page.waitForFunction(() => /IP address required/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""));
  ok("ATEM without an IP is rejected with a clear message");

  // ---- Videohub routing: queued (default) → TAKE
  await page.click("[data-testid=tab-vh]");
  await page.click("[data-testid=vh-view-list]");
  await page.selectOption("[data-testid=vh-src-3]", "11"); await page.selectOption("[data-testid=vh-src-4]", "12");
  if (vsim.routing[2] !== 2) throw new Error("queued route went out before TAKE");
  await page.click("[data-testid=vh-take]");
  await waitFor(() => vsim.routing[2] === 11 && vsim.routing[3] === 12, 3000, "vh take");
  await page.waitForFunction(() => (document.querySelector("[data-testid=vh-src-3]") as HTMLSelectElement).value === "11");
  ok("Videohub: two routes queued, nothing sent until TAKE, then both land on the Videohub (one block)");
  vsim.externalRoute(0, 19);
  await page.waitForFunction(() => (document.querySelector("[data-testid=vh-src-1]") as HTMLSelectElement).value === "19");
  ok("route made on another panel shows up live");
  await page.click("[data-testid=vh-view-matrix]");
  await page.click("[data-testid=xy-6-9]"); await page.click("[data-testid=vh-take]");
  await waitFor(() => vsim.routing[5] === 8, 3000, "matrix take");
  ok("matrix view: click crosspoint + TAKE routes");
  await page.click("[data-testid=vh-view-list]");
  await page.click("[data-testid=vh-lock-7]");
  await waitFor(async () => (await bmd("VH Stage")).videohub.locks[6] === "O", 3000, "lock");
  await page.waitForSelector("[data-testid=vh-lock-7].lk-O");
  ok("lock output 7 (O = owned by Nexus Control)");
  await page.click("[data-testid=vh-view-labels]");
  await page.fill("[data-testid=vh-label-output-1]", "LED WALL");
  await page.keyboard.press("Enter");
  await waitFor(() => vsim.outputLabels[0] === "LED WALL", 3000, "label").catch(async (e) => { console.log("rx:", JSON.stringify(vsim.received.slice(-4)), "msg:", await msg(page), "value:", await page.inputValue("[data-testid=vh-label-output-1]")); await page.screenshot({ path: "/tmp/dbg-label.png" }); throw e; });
  ok("output label edited from the Labels view");

  // ---- ATEM
  await page.click("[data-testid=tab-atem]");
  await page.click("[data-testid=atem-tab-switcher]");
  await page.click("[data-testid=atem-preview-1-CAM5]"); await page.click("[data-testid=atem-cut-1]");
  await page.waitForSelector("[data-testid=atem-program-1-CAM5].on");
  ok("ATEM: preview CAM5, CUT → CAM5 on program");
  await page.click("[data-testid=atem-tab-aux]");
  await page.selectOption("[data-testid=atem-aux-4]", "6");
  await waitFor(async () => (await bmd("Const")).atem.auxes[3].source === 6, 3000, "aux");
  ok("aux 4 ← Camera 6");
  await page.click("[data-testid=atem-tab-audio]");
  await page.selectOption("[data-testid='audio-Aux 3-3/4']", String(A(7, 1)));
  await page.click("[data-testid=audio-take]");
  await waitFor(async () => (await bmd("Const")).atem.audio.outputs.find((o: any) => o.id === A(2003, 1)).source === A(7, 1), 3000, "audio");
  ok("audio routing: Aux 3 ch 3/4 ← Input 7 3/4 after TAKE");
  await page.fill("[data-testid=audio-preset-name]", "Show"); await page.click("[data-testid=audio-preset-save]");
  await page.waitForSelector("[data-testid=audio-preset-recall-Show]");
  await page.selectOption("[data-testid='audio-Aux 3-3/4']", String(A(0, 0))); await page.click("[data-testid=audio-take]");
  await waitFor(async () => (await bmd("Const")).atem.audio.outputs.find((o: any) => o.id === A(2003, 1)).source === 0, 3000, "audio clear");
  await page.click("[data-testid=audio-preset-recall-Show]");
  await waitFor(async () => (await bmd("Const")).atem.audio.outputs.find((o: any) => o.id === A(2003, 1)).source === A(7, 1), 3000, "recall");
  await page.waitForFunction(() => /Show: 1 route changed/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""), null, { timeout: 3000 });
  ok("audio preset stored and recalled (only the changed route is sent)");

  const src = async (o: number) => (await bmd("Const")).atem.audio.outputs.find((x: any) => x.id === o).source;
  // crosspoint: Aux 5, click MADI 3 on ch 5/6, then TAKE
  await page.click("[data-testid=audio-view-xpt]");
  await page.selectOption("[data-testid=audio-xpt-out]", "2005");
  await page.click("[data-testid='audio-xp-Aux 5-5/6-MADI 3']");
  await page.click("[data-testid=audio-view-diff]");
  const diff = (await page.textContent("[data-testid=audio-diff]"))!;
  if (!/Aux 5.*5\/6.*No Audio.*MADI 3/.test(diff)) throw new Error("diff view: " + diff);
  await page.click("[data-testid=audio-take]");
  await waitFor(async () => (await src(A(2005, 2))) === A(1503, 0), 3000, "xpt");
  ok("crosspoint view: MADI 3 → Aux 5 ch 5/6, shown in Changes before TAKE");
  // bulk: embed Input 9 pairs 1:1 into Aux 9; then MADI 7 on ch 7/8 of every output
  await page.click("[data-testid=audio-view-bulk]");
  await page.selectOption("[data-testid=audio-bulk-dev]", "9"); await page.selectOption("[data-testid=audio-bulk-to]", "2009");
  await page.click("[data-testid=audio-bulk-embed]");
  await page.selectOption("[data-testid=audio-bulk-src]", String(A(1507, 0))); await page.click("[data-testid=audio-bulk-scope-pair]");
  await page.locator("[data-testid=audio-bulk] .bulk-card").first().locator("select").nth(2).selectOption("3");
  await page.click("[data-testid=audio-bulk-apply]");
  await page.click("[data-testid=audio-take]");
  await waitFor(async () => (await src(A(2009, 0))) === A(9, 0) && (await src(A(2009, 5))) === A(9, 5) && (await src(A(2001, 3))) === A(1507, 0) && (await src(A(2012, 3))) === A(1507, 0), 3000, "bulk");
  if ((await src(A(2009, 3))) !== A(1507, 0)) throw new Error("later bulk should win on Aux 9 ch 7/8");
  ok("bulk view: Input 9 embedded 1:1 into Aux 9, MADI 7 onto ch 7/8 of every aux");
  // record to macro
  await page.click("[data-testid=audio-view-grid]");
  await page.click("[data-testid=audio-macro-open]");
  await page.selectOption("[data-testid=audio-macro-slot]", "5"); await page.fill("[data-testid=audio-macro-name]", "Show audio");
  await page.click("[data-testid=audio-macro-record]");
  await page.waitForFunction(() => /macro 6 "Show audio" recorded with 128 routing commands/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""), null, { timeout: 3000 });
  await waitFor(async () => (await bmd("Const")).atem.macros[5].name === "Show audio", 3000, "macro");
  ok("record to macro: all 128 channel pairs recorded into macro 6 on the switcher");

  // ---- XML editor (synthetic file)
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Profile product="E2E Switcher">\n  <Settings a="1"/>\n  <AudioStuff>\n    <SomethingRouting>\n      <Out id="${A(2001, 0)}" source="${A(2301, 0)}"/>\n      <Out id="${A(2001, 1)}" source="0"/>\n    </SomethingRouting>\n  </AudioStuff>\n</Profile>\n`;
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "xml-")), "show.xml"); fs.writeFileSync(f, xml);
  await page.click("[data-testid=atem-tab-xml]");
  await page.setInputFiles("[data-testid=xml-file]", f);
  await page.waitForSelector("[data-testid=xml-grid]");
  if (!(await page.textContent("[data-testid=xml-grid]"))!.includes("Aux 1 ch 1/2")) throw new Error("live name lookup missing");
  ok("XML: routing section detected; ids resolved to live ATEM names");
  const rows = (await s.call("POST", "/api/bmd/atem-xml/parse", { xml })).sections[0].rows;
  await page.fill(`[data-testid=xml-${rows[1].el}-source]`, String(A(5, 0)));
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-testid=xml-download]")]);
  const out = fs.readFileSync((await dl.path())!, "utf8");
  if (out !== xml.replace(`<Out id="${A(2001, 1)}" source="0"/>`, `<Out id="${A(2001, 1)}" source="${A(5, 0)}"/>`)) throw new Error("edited XML differs in more than the edited value");
  if (dl.suggestedFilename() !== "show-edited.xml") throw new Error("file name " + dl.suggestedFilename());
  ok("XML: edit one value, download → identical file except that value");
  const [dl2] = await Promise.all([page.waitForEvent("download"), page.click("[data-testid=xml-extract]")]);
  const small = fs.readFileSync((await dl2.path())!, "utf8");
  if (small.includes("Settings") || !small.includes("SomethingRouting") || !small.includes(`source="${A(5, 0)}"`)) throw new Error("section-only XML wrong:\n" + small);
  ok("XML: section-only download keeps the root + routing section (with the edit) and nothing else");

  // ---- XML audio mapping (synthetic Constellation-shaped file, 24 aux: the simulator has 12, so 13–24 are XML only)
  const cx = constellationXml({ auxes: 24 });
  const f2 = path.join(path.dirname(f), "c8k.xml"); fs.writeFileSync(f2, cx);
  await page.setInputFiles("[data-testid=xml-file]", f2);
  await page.waitForSelector("[data-testid=xml-mapping]");
  const guide = (await page.textContent("[data-testid=xml-guide]"))!;
  if (!/224 output channel pairs/.test(guide) || !/96 pairs are XML only/.test(guide)) throw new Error("guide: " + guide);
  if (await page.locator("[data-testid=xmlmap-grid] td.xml-only").count() !== 96) throw new Error("xml-only cells");
  ok("XML mapping: 224 output pairs; Aux 13–24 flagged XML only against the connected simulator");
  await page.click("[data-testid=xmlmap-view-grid]");
  await page.selectOption("[data-testid='xmlmap-Aux3-5/6']", String(A(1505, 0)));
  await page.selectOption("[data-testid='xmlmap-Aux20-1/2']", String(A(4, 2)));
  await page.click("[data-testid=xmlmap-view-bulk]");
  await page.selectOption("[data-testid=xmlmap-bulk-dev]", "2"); await page.selectOption("[data-testid=xmlmap-bulk-to]", "2007"); await page.click("[data-testid=xmlmap-bulk-embed]");
  await page.click("[data-testid=xmlmap-view-diff]");
  const d2 = (await page.textContent("[data-testid=xmlmap-diff]"))!;
  if (!d2.includes("MADI 5") || !d2.includes("Input 4 5/6") || (await page.locator("[data-testid=xmlmap-diff] tbody tr").count()) !== 10) throw new Error("xml diff: " + d2);
  ok("XML mapping: grid + bulk edits listed in Changes (10 pairs)");
  const [dl3] = await Promise.all([page.waitForEvent("download"), page.click("[data-testid=xml-download]")]);
  const out3 = fs.readFileSync((await dl3.path())!, "utf8");
  if (!out3.includes(`<Output id="${A(2003, 2)}" sourceId="${A(1505, 0)}" name="Aux3 5/6"/>`) || !out3.includes(`<Output id="${A(2020, 0)}" sourceId="${A(4, 2)}" name="Aux20 1/2"/>`) || !out3.includes(`<Output id="${A(2007, 7)}" sourceId="${A(2, 7)}"`)) throw new Error("mapping download");
  if (out3.replace(/sourceId="\d+"/g, "") !== cx.replace(/sourceId="\d+"/g, "")) throw new Error("mapping download changed more than sourceId values");
  ok("XML mapping: downloaded file has the 10 new sourceIds and is otherwise identical");
  await page.click("[data-testid=xml-send-live]");
  await waitFor(async () => (await src(A(2003, 2))) === A(1505, 0) && (await src(A(2007, 7))) === A(2, 7), 3000, "send live");
  await page.waitForFunction(() => /XML-only skipped/.test(document.querySelector("[data-testid=msg]")?.textContent ?? ""), null, { timeout: 3000 });
  ok("XML mapping: Send to switcher routes the live-capable pairs and skips the XML-only ones");
  await page.click("[data-testid=xml-revert]");
  await page.click("[data-testid=xml-from-live]");
  await page.click("[data-testid=xmlmap-view-diff]");
  if ((await page.locator("[data-testid=xmlmap-diff] tbody tr").count()) === 0) throw new Error("copy live routing in");
  ok("XML mapping: Copy live routing in queues the switcher's current routing into the file");

  // ---- disable
  await page.click("[data-testid=tab-bmd]"); await page.click("[data-testid='bmd-edit-VH Stage']"); await page.uncheck("[data-testid=bmd-enabled]"); await page.click("[data-testid=bmd-save]");
  await page.waitForSelector("[data-testid='bmd-status-VH Stage'].down");
  await waitFor(() => vsim.clientCount === 0, 3000, "disconnect");
  ok("disabling the Videohub closes its connection");
  await page.screenshot({ path: "/tmp/e2e-bmd.png" });
  console.log(`\nBMD E2E PASSED (${pass} checks)`);
} catch (e) { console.error(e); console.log(`\nBMD E2E FAILED after ${pass} checks`); process.exitCode = 1; }
finally { await browser.close(); await vsim.close(); await s.stop().catch(() => {}); }
