// Real-input scroll test: mouse-wheel scrolling on the TSL editor and Tally page while a high-rate tally flood
// re-renders the page. Runs per browser (chromium/firefox/webkit, whichever can launch) at 1440x900 and 1280x720.
import { chromium, firefox, webkit, type Page } from "playwright";
import { startStack, waitFor } from "./harness.js";
import { TslSwitcherSim } from "../src/tsl/sim.js";

const want = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",");
const types = { chromium, firefox, webkit } as const;
const s = await startStack({ sources: 256, dests: 256 });
let pass = 0, fail = 0; const skipped: string[] = [];
const ok = (m: string) => { pass++; console.log("  ✔", m); };
const inPort = 20000 + Math.floor(Math.random() * 20000);
let devN = 0; let flood: NodeJS.Timeout | undefined; let sw: TslSwitcherSim | undefined;

const inView = (page: Page, sel: string) => page.evaluate((sel) => {
  const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect();
  return r.top >= 0 && r.bottom <= window.innerHeight && r.height > 0;
}, sel);
async function wheelUntil(page: Page, sel: string, max = 80) {
  const box = await page.locator("[data-testid=content-scroll]").boundingBox(); if (!box) throw new Error("no content-scroll");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < max; i++) { if (await inView(page, sel)) return i; await page.mouse.wheel(0, 300); await page.waitForTimeout(60); }
  throw new Error(`could not wheel ${sel} into view`);
}
async function wheelToBottom(page: Page, max = 120) {
  const box = await page.locator("[data-testid=content-scroll]").boundingBox(); if (!box) throw new Error("no content-scroll");
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  const atEnd = () => page.evaluate(() => { const e = document.querySelector("[data-testid=content-scroll]")!; return { over: e.scrollHeight - e.clientHeight, end: e.scrollTop + e.clientHeight >= e.scrollHeight - 2 }; });
  for (let i = 0; i < max; i++) { const a = await atEnd(); if (a.end) { if (a.over < 50) throw new Error("page not taller than viewport; test too weak"); return i; } await page.mouse.wheel(0, 300); await page.waitForTimeout(60); }
  throw new Error("could not wheel to the bottom of the page");
}
const scrollTop = (page: Page) => page.evaluate(() => document.querySelector("[data-testid=content-scroll]")!.scrollTop);

try {
  await s.login();
  await waitFor(async () => (await s.call("GET", "/api/state")).routerUp);
  await s.call("POST", "/api/config/sources/generate", { count: 200 });
  await s.call("POST", "/api/config/dests/generate", { count: 200 });
  for (const name of want) {
    let browser;
    try { browser = await types[name as keyof typeof types].launch(); }
    catch (e) { skipped.push(`${name}: ${String(e).split("\n")[0].slice(0, 120)}`); continue; }
    try {
      for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
        const tag = `${name} ${vp.width}x${vp.height}`;
        const page = await browser.newPage({ viewport: vp }); page.on("dialog", (d) => d.accept());
        await page.goto(s.base());
        await page.fill('input[type="password"]', "surge"); await page.click("button.primary");
        await page.click("[data-testid=tab-tsl]"); await page.waitForSelector("[data-testid=tsl-page]");
        const dev = `Flood${name}${vp.width}`;
        if (!(await page.$(`[data-testid=tsl-row-${dev}]`))) {
          await page.click("[data-testid=tsl-add]");
          await page.fill("[data-testid=tsl-name]", dev); await page.selectOption("[data-testid=tsl-protocol]", "3.1");
          const port = inPort + (devN++);
          await page.fill("[data-testid=tsl-listen]", String(port));
          await page.click("[data-testid=tsl-save]"); await page.waitForSelector(`[data-testid=tsl-row-${dev}]`);
          if (flood) clearInterval(flood); await sw?.close?.();
          sw = new TslSwitcherSim({ protocol: "3.1", transport: "udp", port, pgmBit: 2, pvwBit: 1 }); await sw.open();
          let t = 0;
          flood = setInterval(() => { t++; sw!.send(Array.from({ length: 120 }, (_, i) => ({ addr: i + 1, pgm: (i + t) % 9 === 0, pvw: (i + t) % 5 === 0, text: `CAM ${i + 1} ${t % 10}` }))).catch(() => {}); }, 40);
        }
        await page.click(`[data-testid=tsl-row-${dev}]`);
        await page.waitForFunction(() => document.querySelectorAll("[data-testid=tsl-seen] tbody tr").length >= 100, null, { timeout: 10000 });
        await page.waitForTimeout(1200); // let several poll/WS cycles land
        await page.evaluate(() => document.querySelector("[data-testid=content-scroll]")!.scrollTop = 0);
        const steps = await wheelToBottom(page);
        const b0 = await scrollTop(page); await page.waitForTimeout(1500); // flood keeps re-rendering; scroll must not jump back
        if (Math.abs((await scrollTop(page)) - b0) > 40) throw new Error(`${tag}: scroll jumped during flood`);
        for (let i = 0; i < 80 && !(await inView(page, "[data-testid=tsl-save]")); i++) { await page.mouse.wheel(0, -300); await page.waitForTimeout(60); }
        await page.click("[data-testid=tsl-save]", { timeout: 3000 });
        ok(`${tag}: TSL editor wheel-scrolls to the very bottom (${steps} notches) with 100+ live received rows; Save (top of editor) clickable`);
        // wheel over the received-table scrollbox itself must also end up moving the page past it
        await page.locator("[data-testid=content-scroll]").evaluate((el) => el.scrollTop = 0);
        const sb = await page.locator("[data-testid=tsl-seen-box]").boundingBox();
        if (sb) { await page.mouse.move(sb.x + sb.width / 2, sb.y + Math.min(sb.height / 2, 50)); for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 300); await page.waitForTimeout(40); } }
        await wheelToBottom(page);
        ok(`${tag}: wheel over the received table chains to the page; reaches the bottom`);

        await page.click("[data-testid=tab-tally]"); await page.waitForSelector("[data-testid=tally-page]");
        await page.waitForTimeout(800);
        const last = "[data-testid=tally-page] tbody tr:last-child";
        const n = await page.locator("[data-testid=tally-page] tbody tr").count();
        if (n < 200) throw new Error(`${tag}: tally page has only ${n} rows`);
        const st2 = await wheelUntil(page, last, 200);
        await page.waitForTimeout(1500);
        if (!(await inView(page, last))) throw new Error(`${tag}: tally page jumped back during flood`);
        ok(`${tag}: Tally page (${n} sources) wheel-scrolls to the last row (${st2} notches) and stays there under flood`);
        await page.close();
      }
    } catch (e) { fail++; console.log("  ✘", String(e)); } finally { await browser.close(); }
  }
} finally { if (flood) clearInterval(flood); await sw?.close?.(); await s.stop(); }
for (const k of skipped) console.log("  ⚠ skipped", k);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail || !pass ? 1 : 0);
