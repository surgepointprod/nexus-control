// Renders web/public/favicon.svg to PNG fallbacks and a docs preview (light + dark tabs, 16/32/180 px).
import fs from "node:fs"; import { chromium } from "playwright";
const svg = fs.readFileSync("web/public/favicon.svg", "utf8"), uri = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
const b = await chromium.launch(); const p = await b.newPage();
for (const [n, f] of [[32, "web/public/favicon-32.png"], [180, "web/public/apple-touch-icon.png"]] as const) {
  await p.setViewportSize({ width: n, height: n });
  await p.setContent(`<style>*{margin:0}body{background:transparent}</style><img src="${uri}" width="${n}" height="${n}">`);
  await p.screenshot({ path: f, omitBackground: true });
}
await p.setViewportSize({ width: 520, height: 230 });
const row = (bg: string, fg: string) => `<div style="background:${bg};color:${fg};padding:14px;display:flex;gap:18px;align-items:center;font:13px sans-serif">${[16, 32, 64, 180].map((s) => `<img src="${uri}" width="${s}" height="${s}">`).join("")}<span>${bg === "#fff" ? "light" : "dark"} tab</span></div>`;
await p.setContent(`<style>*{margin:0}</style>${row("#fff", "#333")}${row("#202124", "#ddd")}`);
await p.screenshot({ path: "docs/icon.png", fullPage: true });
await b.close(); console.log("icons rendered");
