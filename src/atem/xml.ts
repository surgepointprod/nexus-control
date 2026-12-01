// ATEM Software Control "File > Save As" / "Restore" XML: find the audio routing part, edit it, write the file back
// with every other byte unchanged. The element names of the audio routing section are NOT hard-coded: no public,
// verifiable sample from a Constellation was available when this was written, so the section is located from the
// uploaded file itself (elements whose name contains "Routing" inside something audio/Fairlight related, or any element
// path the user picks) and edits only replace attribute values in place.

export interface XmlAttr { name: string; value: string; vStart: number; vEnd: number; quote: string }
export interface XmlEl { i: number; name: string; start: number; tagEnd: number; end: number; selfClosing: boolean; parent: number; depth: number; attrs: XmlAttr[]; children: number[] }
export interface XmlDoc { text: string; els: XmlEl[]; root: number }

const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
  const l = e.toLowerCase();
  return l === "amp" ? "&" : l === "lt" ? "<" : l === "gt" ? ">" : l === "quot" ? '"' : l === "apos" ? "'" : String.fromCodePoint(l.startsWith("#x") ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
});
const encode = (s: string, quote: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(quote === "'" ? /'/g : /"/g, quote === "'" ? "&apos;" : "&quot;").replace(/\r?\n/g, "&#10;");

/** Minimal, offset-preserving XML scanner (elements + attributes; skips comments, CDATA, PIs, DOCTYPE). */
export function parseXml(text: string): XmlDoc {
  if (text.charCodeAt(0) === 0xfeff) { /* BOM: offsets stay in the original string */ }
  const els: XmlEl[] = []; const stack: number[] = [];
  let p = 0; const n = text.length;
  while (p < n) {
    const lt = text.indexOf("<", p); if (lt < 0) break;
    if (text.startsWith("<!--", lt)) { const e = text.indexOf("-->", lt + 4); if (e < 0) throw new Error("unterminated comment"); p = e + 3; continue; }
    if (text.startsWith("<![CDATA[", lt)) { const e = text.indexOf("]]>", lt + 9); if (e < 0) throw new Error("unterminated CDATA"); p = e + 3; continue; }
    if (text.startsWith("<?", lt)) { const e = text.indexOf("?>", lt + 2); if (e < 0) throw new Error("unterminated processing instruction"); p = e + 2; continue; }
    if (text.startsWith("<!", lt)) { const e = text.indexOf(">", lt + 2); if (e < 0) throw new Error("unterminated declaration"); p = e + 1; continue; }
    if (text[lt + 1] === "/") {
      const e = text.indexOf(">", lt); if (e < 0) throw new Error("unterminated end tag");
      const name = text.slice(lt + 2, e).trim(); const top = stack.pop();
      if (top === undefined || els[top].name !== name) throw new Error(`mismatched </${name}> at offset ${lt}${top !== undefined ? ` (open element is <${els[top].name}>)` : ""}`);
      els[top].end = e + 1; p = e + 1; continue;
    }
    // start tag
    const m = /^<([A-Za-z_][\w.\-:]*)/.exec(text.slice(lt, lt + 200)); if (!m) throw new Error(`bad tag at offset ${lt}`);
    const el: XmlEl = { i: els.length, name: m[1], start: lt, tagEnd: -1, end: -1, selfClosing: false, parent: stack.length ? stack[stack.length - 1] : -1, depth: stack.length, attrs: [], children: [] };
    let q = lt + m[0].length;
    for (;;) {
      while (q < n && /\s/.test(text[q])) q++;
      if (text[q] === "/" && text[q + 1] === ">") { el.selfClosing = true; el.tagEnd = q + 2; break; }
      if (text[q] === ">") { el.tagEnd = q + 1; break; }
      const am = /^([A-Za-z_][\w.\-:]*)\s*=\s*(["'])/.exec(text.slice(q, q + 300)); if (!am) throw new Error(`bad attribute in <${el.name}> at offset ${q}`);
      const quote = am[2]; const vStart = q + am[0].length; const vEnd = text.indexOf(quote, vStart); if (vEnd < 0) throw new Error(`unterminated attribute value in <${el.name}>`);
      el.attrs.push({ name: am[1], value: decode(text.slice(vStart, vEnd)), vStart, vEnd, quote });
      q = vEnd + 1;
    }
    if (el.parent >= 0) els[el.parent].children.push(el.i);
    els.push(el);
    if (el.selfClosing) el.end = el.tagEnd; else stack.push(el.i);
    p = el.tagEnd;
  }
  if (stack.length) throw new Error(`unclosed <${els[stack[stack.length - 1]].name}>`);
  const root = els.findIndex((e) => e.parent === -1); if (root < 0) throw new Error("no root element");
  return { text, els, root };
}

export const pathOf = (d: XmlDoc, i: number) => { const parts: string[] = []; for (let e = i; e >= 0; e = d.els[e].parent) parts.unshift(d.els[e].name); return parts.join("/"); };

export interface RoutingRow { el: number; tag: string; path: string; attrs: Record<string, string>; text?: string }
export interface RoutingSection { el: number; path: string; tag: string; attrs: Record<string, string>; rows: RoutingRow[]; columns: string[] }
export interface XmlSummary {
  root: { name: string; attrs: Record<string, string> }; product: string | null;
  sections: RoutingSection[]; candidates: string[];
  /** every distinct element path with its count (to pick a section by hand) */
  paths: { path: string; count: number }[]; size: number; elements: number;
}

const attrsOf = (e: XmlEl) => Object.fromEntries(e.attrs.map((a) => [a.name, a.value]));

/** Rows of a section: every descendant element that has attributes (grouped in document order). */
export function sectionOf(d: XmlDoc, i: number): RoutingSection {
  const e = d.els[i]; const rows: RoutingRow[] = []; const cols = new Set<string>(); const base = pathOf(d, i).length + 1;
  const walk = (k: number) => { for (const c of d.els[k].children) { const ce = d.els[c]; if (ce.attrs.length) { rows.push({ el: c, tag: ce.name, path: pathOf(d, c).slice(base), attrs: attrsOf(ce) }); ce.attrs.forEach((a) => cols.add(a.name)); } walk(c); } };
  walk(i);
  return { el: i, path: pathOf(d, i), tag: e.name, attrs: attrsOf(e), rows, columns: [...cols] };
}

/** Audio routing candidates: elements named like *Routing* that sit in (or are named) something audio / Fairlight. */
export function findAudioRouting(d: XmlDoc): number[] {
  const hits: number[] = [];
  for (const e of d.els) {
    if (!/routing/i.test(e.name)) continue;
    const path = pathOf(d, e.i);
    if (!/audio|fairlight|madi/i.test(path)) continue;
    // keep the outermost match only
    let inside = false; for (let p = e.parent; p >= 0; p = d.els[p].parent) if (hits.includes(p)) { inside = true; break; }
    if (!inside) hits.push(e.i);
  }
  return hits;
}

export function summarize(text: string, pickPath?: string): XmlSummary {
  const d = parseXml(text);
  const counts = new Map<string, number>(); for (const e of d.els) { const p = pathOf(d, e.i); counts.set(p, (counts.get(p) ?? 0) + 1); }
  const auto = findAudioRouting(d);
  const picked = pickPath ? d.els.filter((e) => pathOf(d, e.i) === pickPath).map((e) => e.i) : [];
  if (pickPath && !picked.length) throw new Error(`no element at ${pickPath}`);
  const r = d.els[d.root]; const ra = attrsOf(r);
  return {
    root: { name: r.name, attrs: ra }, product: ra.product ?? ra.Product ?? null,
    sections: (pickPath ? picked : auto).map((i) => sectionOf(d, i)),
    candidates: auto.map((i) => pathOf(d, i)),
    paths: [...counts].map(([path, count]) => ({ path, count })), size: text.length, elements: d.els.length,
  };
}

export interface XmlEdit { el: number; attr: string; value: string; tag?: string }
/** Replace attribute values in place; everything else in the file is byte-for-byte unchanged. */
export function applyEdits(text: string, edits: XmlEdit[]): { xml: string; changed: number } {
  const d = parseXml(text);
  const reps: { s: number; e: number; v: string }[] = [];
  for (const ed of edits) {
    const el = d.els[ed.el]; if (!el) throw new Error(`element #${ed.el} not in this file`);
    if (ed.tag && el.name !== ed.tag) throw new Error(`element #${ed.el} is <${el.name}>, expected <${ed.tag}> (was the file changed?)`);
    const a = el.attrs.find((x) => x.name === ed.attr); if (!a) throw new Error(`<${el.name}> #${ed.el} has no attribute ${ed.attr}`);
    if (a.value === String(ed.value)) continue;
    reps.push({ s: a.vStart, e: a.vEnd, v: encode(String(ed.value), a.quote) });
  }
  reps.sort((a, b) => b.s - a.s);
  for (let k = 1; k < reps.length; k++) if (reps[k].s === reps[k - 1].s) throw new Error("the same attribute is edited twice");
  let out = text; for (const r of reps) out = out.slice(0, r.s) + r.v + out.slice(r.e);
  return { xml: out, changed: reps.length };
}

/** A small file with only the given sections inside their ancestor elements (root attributes kept). Per Blackmagic's
 *  forum advice, restoring a partial XML while recording a macro captures just those settings. Unverified by us on
 *  hardware: try it on a test show first. */
export function extractSections(text: string, els: number[]): string {
  const d = parseXml(text);
  const decl = /^\uFEFF?\s*<\?xml[^>]*\?>/.exec(text)?.[0].replace(/^\uFEFF/, "").trim() ?? '<?xml version="1.0" encoding="UTF-8"?>';
  // tree of the ancestors we need
  const keep = new Set<number>(); for (const i of els) { if (!d.els[i]) throw new Error(`element #${i} not in this file`); for (let p = d.els[i].parent; p >= 0; p = d.els[p].parent) keep.add(p); }
  const emit = (i: number, ind: string): string => {
    const e = d.els[i];
    if (els.includes(i)) return ind + text.slice(e.start, e.end);
    const open = text.slice(e.start, e.tagEnd).replace(/\/>$/, ">");
    const kids = e.children.filter((c) => keep.has(c) || els.includes(c)).map((c) => emit(c, ind + "    ")).join("\n");
    return `${ind}${open}\n${kids}\n${ind}</${e.name}>`;
  };
  return `${decl}\n${emit(d.root, "")}\n`;
}
