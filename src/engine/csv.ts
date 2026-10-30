// CSV import/export for the configuration tables. Format (header required):
//   name,V,A1,…,A16
// Sources (logical): each cell a physical Ultrix source number (1-based) or blank.
// Virtuals (combinations): each cell a source / virtual NAME, optionally NAME.LEVEL (e.g. MIC3.A1) to take a
//   different level of it; blank = level not provided. Destinations: Ultrix destination number (1-based) or blank.
// Comma, semicolon or tab separated.
import { Engine, Target, VSource } from "./engine.js";

export type Kind = "sources" | "dests" | "virtuals";

/** "MIC3" / "MIC3.A1" → name + optional level index (only if the suffix is a real level and the full text isn't itself a name). */
export function splitRef(text: string, levels: string[], isName: (n: string) => boolean): { name: string; level?: number } {
  const t = text.trim();
  if (isName(t)) return { name: t };
  const m = /^(.*)\.([A-Za-z]+\d*)$/.exec(t);
  if (m) { const l = levels.findIndex((x) => x.toLowerCase() === m[2].toLowerCase()); if (l >= 0) return { name: m[1].trim(), level: l }; }
  return { name: t };
}
export const refText = (e: Engine, t: Target) => t.t === "p" ? String(t.port + 1) : (e.vsources.get(t.id)?.name ?? "") + (t.level !== undefined ? `.${e.levels[t.level]}` : "");
const poolOf = (e: Engine, kind: Kind) => kind === "dests" ? [...e.vdests.values()] : [...e.vsources.values()].filter((v) => v.kind === (kind === "virtuals" ? "virtual" : "source"));

export function parseCsv(text: string): string[][] {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const first = lines.split("\n")[0] ?? "";
  const sep = first.includes("\t") ? "\t" : first.split(";").length > first.split(",").length ? ";" : ",";
  const rows: string[][] = []; let row: string[] = [], f = "", q = false;
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i];
    if (q) { if (c === '"') { if (lines[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"' && f === "") q = true;
    else if (c === sep) { row.push(f); f = ""; }
    else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

const esc = (s: string) => (/[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCsv(e: Engine, kind: Kind): string {
  const head = ["name", ...e.levels];
  const rows = kind === "dests"
    ? [...e.vdests.values()].map((v) => [v.name, ...e.levels.map((_, l) => (v.levels[l] === undefined ? "" : String(v.levels[l] + 1)))])
    : (poolOf(e, kind) as VSource[]).map((v) => [v.name, ...e.levels.map((_, l) => { const t = v.levels[l]; return !t ? "" : refText(e, t); })]);
  return [head, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
}

export interface ImportRow { name: string; levels: Record<number, string> }

/** Validate rows and apply them as an upsert by name (replace=true also deletes rows absent from the import). All-or-nothing on validation errors. */
export function importRows(e: Engine, kind: Kind, rows: ImportRow[], opts: { replace?: boolean; actor?: string } = {}) {
  const actor = opts.actor ?? "import", errors: string[] = [];
  const names = new Map<string, number>();
  rows.forEach((r, i) => { const n = r.name.trim().toLowerCase(); if (!n) errors.push(`row ${i + 1}: name required`); else if (names.has(n)) errors.push(`row ${i + 1}: duplicate name "${r.name}"`); else names.set(n, i); });
  const existing = new Map(poolOf(e, kind).map((v) => [v.name.toLowerCase(), v.id]));
  // names are unique across Sources and Virtuals
  const allSrc = new Map([...e.vsources.values()].map((v) => [v.name.toLowerCase(), v.id]));
  if (kind !== "dests") rows.forEach((r, i) => { const n = r.name.trim().toLowerCase(); if (allSrc.has(n) && !existing.has(n)) errors.push(`row ${i + 1}: "${r.name}" is already used by a ${kind === "virtuals" ? "source" : "virtual"} (names are shared)`); });
  const known = (n: string) => names.has(n.toLowerCase()) || allSrc.has(n.toLowerCase());
  rows.forEach((r, i) => {
    for (const [l, raw] of Object.entries(r.levels)) {
      const v = raw.trim(); if (!v) continue; const L = e.levels[+l];
      if (kind === "virtuals") {
        const ref = splitRef(v, e.levels, known);
        if (/^\d+$/.test(v)) errors.push(`row ${i + 1} "${r.name}" ${L}: virtuals take a source name, not an Ultrix number ("${v}") — map numbers under Sources`);
        else if (!known(ref.name)) errors.push(`row ${i + 1} "${r.name}" ${L}: unknown source "${ref.name}"`);
        else if (ref.name.toLowerCase() === r.name.trim().toLowerCase()) errors.push(`row ${i + 1} "${r.name}" ${L}: cannot point at itself`);
      } else if (/^\d+$/.test(v)) {
        const n = +v, max = kind === "dests" ? e.size.dests : e.size.sources;
        if (n < 1 || n > max) errors.push(`row ${i + 1} "${r.name}" ${L}: ${kind === "dests" ? "destination" : "source"} ${n} out of range (1–${max})`);
      } else errors.push(`row ${i + 1} "${r.name}" ${L}: "${v}" is not ${kind === "dests" ? "a destination" : "an Ultrix source"} number${kind === "sources" ? " (combinations of other sources go under Virtuals)" : ""}`);
    }
  });
  if (opts.replace) for (const [n, id] of existing) if (!names.has(n)) {
    if (kind !== "dests") {
      const v = e.vsources.get(id)!;
      if ([...e.subs.values()].includes(id)) errors.push(`cannot remove "${v.name}": destinations are subscribed to it`);
    }
  }
  if (errors.length) return { ok: false as const, errors };

  let created = 0, updated = 0, removed = 0; const held: string[] = [];
  const ids = new Map<string, number>();
  for (const r of rows) {
    const id = existing.get(r.name.trim().toLowerCase());
    if (id !== undefined) { ids.set(r.name.trim().toLowerCase(), id); updated++; continue; }
    const v = kind === "dests" ? e.createVDest(r.name, {}, actor) : e.createVSource(r.name.trim(), {}, actor, kind === "virtuals" ? "virtual" : "source"); ids.set(r.name.trim().toLowerCase(), v.id); created++;
  }
  const failures: string[] = [];
  for (const r of rows) {
    const id = ids.get(r.name.trim().toLowerCase())!;
    for (let l = 0; l < e.levels.length; l++) {
      if (!(l in r.levels)) continue;
      const v = (r.levels[l] ?? "").trim();
      try {
        if (kind === "dests") { const d = v ? +v - 1 : null; if (e.vdests.get(id)!.levels[l] !== (d ?? undefined)) e.setVDestLevel(id, l, d, actor); }
        else {
          let t: Target | null = null;
          if (v && kind === "sources") t = { t: "p", port: +v - 1 };
          else if (v) { const ref = splitRef(v, e.levels, known); const rid = ids.get(ref.name.toLowerCase()) ?? allSrc.get(ref.name.toLowerCase())!; t = ref.level === undefined ? { t: "v", id: rid } : { t: "v", id: rid, level: ref.level }; }
          const cur = e.vsources.get(id)!.levels[l];
          if (JSON.stringify(cur ?? null) !== JSON.stringify(t)) { const out = e.repoint(id, l, t, actor); out.held.forEach((h) => held.push(`${h.dest + 1}: ${h.reason}`)); }
        }
      } catch (x: any) { failures.push(`"${r.name}" ${e.levels[l]}: ${x.message}`); }
    }
  }
  if (opts.replace) for (const [n, id] of existing) if (!names.has(n)) {
    try { kind === "dests" ? e.deleteVDest(id, actor) : e.deleteVSource(id, actor); removed++; } catch (x: any) { failures.push(`remove: ${x.message}`); }
  }
  return { ok: true as const, created, updated, removed, held, failures };
}

export function importCsv(e: Engine, kind: Kind, text: string, opts: { replace?: boolean; actor?: string } = {}) {
  const rows = parseCsv(text);
  if (!rows.length) return { ok: false as const, errors: ["empty CSV"] };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  if (head[0] !== "name") return { ok: false as const, errors: [`first column header must be "name" (got "${rows[0][0]}")`] };
  const cols = head.slice(1).map((h) => e.levels.findIndex((l) => l.toLowerCase() === h));
  const bad = head.slice(1).filter((_, i) => cols[i] < 0 && head[i + 1] !== "");
  if (bad.length) return { ok: false as const, errors: [`unknown level column(s): ${bad.join(", ")} (expected ${e.levels.join(", ")})`] };
  return importRows(e, kind, rows.slice(1).map((r) => ({ name: r[0] ?? "", levels: Object.fromEntries(cols.map((l, i) => [l, r[i + 1] ?? ""]).filter(([l]) => (l as number) >= 0)) })), opts);
}

// ---------- Subscriptions (logical buses): name,description,carries ----------
// carries: "all" (or blank) = every level, else level names / ranges like "V, A1–A4" (a hyphen works too).
import { levelRanges } from "./alerts.js";
export function carriesText(e: Engine, c: number[]) { return c.length === e.levels.length ? "all" : levelRanges(c, e.levels); }
export function parseCarries(e: Engine, text: string): number[] | string {
  const t = text.trim(); if (!t || /^all$/i.test(t)) return e.levels.map((_, i) => i);
  const out: number[] = []; const idx = (n: string) => e.levels.findIndex((x) => x.toLowerCase() === n.trim().toLowerCase());
  for (const part of t.split(/[,;\s]+(?![–-])/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(.+?)\s*[–-]\s*(.+)$/.exec(part);
    if (m) { const a = idx(m[1]), b = idx(m[2]); if (a < 0 || b < 0 || b < a) return `bad level range "${part}"`; for (let l = a; l <= b; l++) out.push(l); }
    else { const l = idx(part); if (l < 0) return `unknown level "${part}"`; out.push(l); }
  }
  return out;
}
export function subsToCsv(e: Engine) {
  const rows = [...e.vsources.values()].filter((v) => v.kind === "bus").map((v) => [v.name, v.description ?? "", carriesText(e, v.carries!)]);
  return [["name", "description", "carries"], ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
}
export interface SubRow { name: string; description?: string; carries?: string }
export function importSubs(e: Engine, rows: SubRow[], opts: { replace?: boolean; actor?: string } = {}) {
  const actor = opts.actor ?? "import", errors: string[] = [], seen = new Set<string>();
  const parsed = rows.map((r, i) => {
    const n = r.name.trim(); if (!n) errors.push(`row ${i + 1}: name required`); else if (seen.has(n.toLowerCase())) errors.push(`row ${i + 1}: duplicate name "${n}"`); seen.add(n.toLowerCase());
    const other = [...e.vsources.values()].find((v) => v.name.toLowerCase() === n.toLowerCase());
    if (other && other.kind !== "bus") errors.push(`row ${i + 1}: "${n}" is already used by a ${other.kind === "virtual" ? "virtual" : "source"} (names are shared)`);
    const c = r.carries === undefined ? undefined : parseCarries(e, r.carries); if (typeof c === "string") errors.push(`row ${i + 1} "${n}": ${c}`);
    if (Array.isArray(c) && !c.length) errors.push(`row ${i + 1} "${n}": carries no levels`);
    return { n, other, description: r.description, carries: Array.isArray(c) ? c : undefined };
  });
  if (errors.length) return { ok: false as const, errors, created: 0, updated: 0, removed: 0, failures: [] as string[] };
  let created = 0, updated = 0, removed = 0; const failures: string[] = [];
  for (const p of parsed) {
    if (p.other) { e.updateSubscription(p.other.id, { description: p.description, carries: p.carries }, actor); updated++; }
    else { e.createSubscription(p.n, { description: p.description, carries: p.carries }, actor); created++; }
  }
  if (opts.replace) for (const v of [...e.vsources.values()]) if (v.kind === "bus" && !seen.has(v.name.toLowerCase())) { try { e.deleteVSource(v.id, actor); removed++; } catch (x: any) { failures.push(`remove ${v.name}: ${x.message}`); } }
  return { ok: true as const, created, updated, removed, failures };
}
export function importSubsCsv(e: Engine, text: string, opts: { replace?: boolean; actor?: string } = {}) {
  const rows = parseCsv(text); if (!rows.length) return { ok: false as const, errors: ["empty file"], created: 0, updated: 0, removed: 0, failures: [] };
  const h = rows[0].map((x) => x.trim().toLowerCase()); const ix = (k: string) => h.indexOf(k);
  if (ix("name") < 0) return { ok: false as const, errors: ['header must include "name" (and optionally description, carries)'], created: 0, updated: 0, removed: 0, failures: [] };
  return importSubs(e, rows.slice(1).map((r) => ({ name: r[ix("name")] ?? "", description: ix("description") >= 0 ? r[ix("description")] ?? "" : undefined, carries: ix("carries") >= 0 ? r[ix("carries")] ?? "" : undefined })), opts);
}
