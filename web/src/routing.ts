// Pure helpers for the Magnum-style grid: name resolution, type-ahead, paste parsing and batching cell entries into takes.
export type Target = { t: "p"; port: number } | { t: "v"; id: number; level?: number };
/** kind "source" = logical source (levels are Ultrix numbers); "virtual" = combination of other sources by name. */
export interface VSource { id: number; name: string; kind?: "source" | "virtual" | "bus"; levels: Record<number, Target>; description?: string; carries?: number[] }
export type CfgKind = "sources" | "dests" | "virtuals" | "subs";
const isBus = (v: VSource) => v.kind === "bus";
/** badge kind: SRC (source), VIRT (virtual), BUS (bus) */
export const badgeKind = (v?: VSource): "src" | "vs" | "sub" => v?.kind === "virtual" ? "vs" : v?.kind === "bus" ? "sub" : "src";
export const BADGE = { src: "SRC", vs: "VIRT", sub: "BUS" } as const;
const isVirtual = (v: VSource) => v.kind === "virtual";
export interface VDest { id: number; name: string; levels: Record<number, number> }
export interface NameState { vsources: VSource[]; levels: string[]; vdests?: VDest[]; size?: { sources: number; dests: number } }
export type Col = "all" | "name" | number; // "all" = all-levels column, "name" = the name column on configuration grids
/** dest is the row key: a virtual destination id on the routing grid, a virtual/dest id on configuration grids */
export interface Entry { dest: number; col: Col; text: string }
/** vdest for a destination row; bus for a Subscription row (routing grid rows for subscriptions use key = -id) */
export interface Take { vdest?: number; bus?: number; vsource: number; levels?: number[] }
export interface Suggestion { label: string; kind: "src" | "vs" | "sub"; target: Target }

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** Sources and Virtuals can be routed by name; raw Ultrix numbers are mapped to Sources on the configuration page. */
export function resolveName(text: string, st: NameState): { ok: true; target: Target; label: string } | { ok: false; error: string } {
  const q = norm(text);
  if (!q) return { ok: false, error: "empty source name" };
  const vq = q.startsWith("@") ? q.slice(1) : q;
  const vs = st.vsources.find((v) => norm(v.name) === vq);
  if (vs) return { ok: true, target: { t: "v", id: vs.id }, label: vs.name };
  if (/^#?\d+$/.test(vq)) return { ok: false, error: `"${text.trim()}" is an Ultrix number — route a source by name (map Ultrix source ${vq.replace("#", "")} under Sources)` };
  let s = suggest(text, st, 3).map((x) => x.label);
  if (!s.length) s = suggest(vq.split(" ")[0], st, 3).map((x) => x.label);
  return { ok: false, error: `unknown source "${text.trim()}"` + (s.length ? ` — did you mean ${s.join(", ")}?` : "") };
}

/** Type-ahead over sources (kind "src") and virtuals ("vs"); prefix matches first, then word-prefix, then substring. */
export function suggest(text: string, st: NameState, limit = 8, exclude?: number): Suggestion[] {
  const q = norm(text).replace(/^@/, "");
  const all: Suggestion[] = st.vsources.filter((v) => v.id !== exclude).map((v) => ({ label: v.name, kind: badgeKind(v), target: { t: "v", id: v.id } as Target }));
  if (!q) return all.slice(0, limit);
  const score = (l: string) => { const n = norm(l); if (n === q) return 0; if (n.startsWith(q)) return 1; if (n.split(" ").some((w) => w.startsWith(q))) return 2; if (n.replace(/ /g, "").includes(q.replace(/ /g, ""))) return 3; return 9; };
  return all.map((s) => [score(s.label), s] as const).filter(([sc]) => sc < 9).sort((a, b) => a[0] - b[0]).slice(0, limit).map(([, s]) => s);
}

/** Physical source a virtual delivers on a level (follows VS→VS references), or undefined. */
export function resolvePort(st: NameState, id: number, level: number, seen = new Set<string>()): number | undefined {
  const k = `${id}:${level}`; if (seen.has(k) || seen.size > 16) return undefined; seen.add(k);
  const t = st.vsources.find((v) => v.id === id)?.levels[level];
  return !t ? undefined : t.t === "p" ? t.port : resolvePort(st, t.id, t.level ?? level, seen);
}

/** The device's own label for a port (hint only, never the stored name): ATEM video / audio / aux names, Videohub input / output labels. */
export function portHint(rs: any, kind: "src" | "dest", level: number, port: number): string {
  if (!rs || port < 0) return "";
  if (rs.routerType === "atem") return (kind === "dest" ? rs.portmap?.dests?.[port] : level === 0 ? rs.portmap?.video?.[port] : rs.portmap?.audio?.[port]) ?? "";
  if (rs.routerType === "videohub") return (kind === "dest" ? rs.device?.outputLabels?.[port] : rs.device?.inputLabels?.[port]) ?? "";
  return "";
}
/** Tally → name (when the destination isn't subscribed to a virtual): the logical Source mapped to that Ultrix
 *  source on that level (lowest id wins), else a virtual that reaches it, else the raw 1-based number flagged unmapped. */
export function reverseName(st: NameState, level: number, port: number): { name: string; unmapped: boolean; id?: number } {
  if (port < 0) return { name: "—", unmapped: false };
  const vs = [...st.vsources].sort((a, b) => a.id - b.id);
  const direct = vs.find((v) => { const t = v.levels[level]; return !isVirtual(v) && t?.t === "p" && t.port === port; });
  const via = direct ?? vs.find((v) => !isBus(v) && resolvePort(st, v.id, level) === port);
  return via ? { name: via.name, unmapped: false, id: via.id } : { name: `#${port + 1}`, unmapped: true };
}

/** "MIC3" / "MIC3.A1" → the named source and an optional level override (when the full text isn't itself a name). */
export function splitRef(text: string, st: NameState): { vs?: VSource; level?: number; name: string } {
  const t = text.trim().replace(/^@/, ""), find = (n: string) => st.vsources.find((x) => norm(x.name) === norm(n));
  const whole = find(t); if (whole) return { vs: whole, name: t };
  const m = /^(.*)\.([A-Za-z]+\d*)$/.exec(t);
  if (m) { const l = st.levels.findIndex((x) => x.toLowerCase() === m[2].toLowerCase()); if (l >= 0) return { vs: find(m[1]), level: l, name: m[1].trim() }; }
  return { name: t };
}

/** Parse a configuration cell. Sources: 1-based Ultrix source number. Destinations: Ultrix destination number.
 *  Virtuals: a source / virtual name, optionally NAME.LEVEL to take another level of it. */
export function parseConfigCell(kind: CfgKind, text: string, st: NameState, selfId?: number): { ok: true; value: string } | { ok: false; error: string } {
  const v = text.trim(); if (!v) return { ok: true, value: "" };
  if (kind === "virtuals") {
    if (/^#?\d+$/.test(v)) return { ok: false, error: `type a source name, not an Ultrix number (map ${v.replace("#", "")} under Sources)` };
    const r = splitRef(v, st);
    if (!r.vs) { const s = suggest(r.name, st, 3, selfId).map((x) => x.label); return { ok: false, error: `unknown source "${r.name}"` + (s.length ? ` — did you mean ${s.join(", ")}?` : "") }; }
    if (r.vs.id === selfId) return { ok: false, error: "a virtual cannot follow itself" };
    return { ok: true, value: r.vs.name + (r.level !== undefined ? `.${st.levels[r.level]}` : "") };
  }
  const max = kind === "dests" ? st.size?.dests : st.size?.sources;
  if (/^\d+$/.test(v)) { const n = +v; return n >= 1 && (!max || n <= max) ? { ok: true, value: String(n) } : { ok: false, error: `${kind === "dests" ? "destination" : "source"} ${n} out of range (1–${max})` }; }
  return { ok: false, error: kind === "dests" ? `"${v}" is not a destination number` : `"${v}" is not an Ultrix source number — combinations of other sources go under Virtuals` };
}

export function parseClipboard(text: string): string[][] {
  const rows = text.replace(/\r/g, "").split("\n");
  if (rows.length > 1 && rows[rows.length - 1] === "") rows.pop();
  return rows.map((r) => r.split("\t"));
}

/** Turn typed/pasted cell entries on the routing grid (rows = virtual destinations) into VS→VD takes.
 *  Any invalid entry rejects the whole batch. An explicit level cell needs that level on both sides; the "all" column
 *  takes the VS on every level and the server skips/report levels missing on either side. */
export function planTakes(entries: Entry[], st: NameState): { ok: true; takes: Take[] } | { ok: false; errors: { entry: Entry; error: string }[] } {
  const errors: { entry: Entry; error: string }[] = [];
  const takes = new Map<string, Take>();
  for (const e of entries) {
    if (!e.text.trim()) continue;
    const r = resolveName(e.text, st);
    if (!r.ok) { errors.push({ entry: e, error: r.error }); continue; }
    const vsId = (r.target as { id: number }).id;
    const src = st.vsources.find((v) => v.id === vsId)!;
    const hasLevel = (l: number) => !!src.levels[l] || (isBus(src) && !!src.carries?.includes(l));
    if (e.dest < 0) { // a Subscription row
      const bus = st.vsources.find((v) => v.id === -e.dest);
      if (!bus) continue;
      if (vsId === bus.id) { errors.push({ entry: e, error: `${bus.name} cannot be routed into itself` }); continue; }
      if (typeof e.col === "number" && !bus.carries?.includes(e.col)) { errors.push({ entry: e, error: `${bus.name} does not carry ${st.levels[e.col]}` }); continue; }
      if (typeof e.col === "number" && !hasLevel(e.col)) { errors.push({ entry: e, error: `${r.label} has no ${st.levels[e.col]} source` }); continue; }
      const k = `bus${bus.id}|${e.col === "all" ? "all" : "lv"}|${vsId}`;
      if (e.col === "all") { takes.set(k, { bus: bus.id, vsource: vsId }); continue; }
      if (typeof e.col !== "number") continue;
      const t = takes.get(k) ?? { bus: bus.id, vsource: vsId, levels: [] }; if (!t.levels!.includes(e.col)) t.levels!.push(e.col); takes.set(k, t); continue;
    }
    if (e.col === "all") { takes.set(`${e.dest}|all|${vsId}`, { vdest: e.dest, vsource: vsId }); continue; }
    if (typeof e.col !== "number") continue;
    const vd = st.vdests?.find((v) => v.id === e.dest);
    if (vd && vd.levels[e.col] === undefined) { errors.push({ entry: e, error: `${vd.name} has no ${st.levels[e.col]} destination` }); continue; }
    if (!hasLevel(e.col)) { errors.push({ entry: e, error: `${r.label} has no ${st.levels[e.col]} source` }); continue; }
    const k = `${e.dest}|lv|${vsId}`;
    const t = takes.get(k) ?? { vdest: e.dest, vsource: vsId, levels: [] };
    if (!t.levels!.includes(e.col)) t.levels!.push(e.col);
    takes.set(k, t);
  }
  return errors.length ? { ok: false, errors } : { ok: true, takes: [...takes.values()] };
}

/** Fill-down: first row's value of each column copied into the rest of the selection. */
export function fillDown(rect: { dests: number[]; cols: Col[] }, valueAt: (dest: number, col: Col) => string): Entry[] {
  const [top, ...rest] = rect.dests;
  return rect.cols.flatMap((c) => rest.map((d) => ({ dest: d, col: c, text: valueAt(top, c) })));
}

/** Paste: a single value fills the whole selection; a block is laid out from the selection's top-left. */
export function pasteEntries(clip: string[][], rect: { dests: number[]; cols: Col[] }, allDests: number[], allCols: Col[]): Entry[] {
  if (clip.length === 1 && clip[0].length === 1) return rect.dests.flatMap((d) => rect.cols.map((c) => ({ dest: d, col: c, text: clip[0][0] })));
  const r0 = allDests.indexOf(rect.dests[0]), c0 = allCols.indexOf(rect.cols[0]);
  const out: Entry[] = [];
  clip.forEach((row, i) => row.forEach((text, j) => { const d = allDests[r0 + i], c = allCols[c0 + j]; if (d !== undefined && c !== undefined) out.push({ dest: d, col: c, text }); }));
  return out;
}

// (same as src/engine/alerts.ts levelRanges; the web bundle does not import server code)
/** [0,1,2,...,16] with names V,A1..A16 → "V, A1–A16". Consecutive level indexes collapse into ranges. */
export function levelRanges(levels: number[], names: string[]): string {
  const ls = [...new Set(levels)].sort((a, b) => a - b), out: string[] = [];
  for (let i = 0; i < ls.length; ) {
    let j = i; while (j + 1 < ls.length && ls[j + 1] === ls[j] + 1 && sameFamily(names[ls[j]], names[ls[j + 1]])) j++;
    const a = names[ls[i]] ?? `L${ls[i]}`, b = names[ls[j]] ?? `L${ls[j]}`;
    out.push(i === j ? a : j === i + 1 ? `${a}, ${b}` : `${a}–${b}`); i = j + 1;
  }
  return out.join(", ");
}
// "V" and "A1" are different families, so V–A16 is never written; A1..A16 is.
const sameFamily = (a = "", b = "") => a.replace(/\d+$/, "") === b.replace(/\d+$/, "") && /\d$/.test(a) && /\d$/.test(b);


/** Sources of other routers that can reach this one through tie lines, as pseudo sources (id = SYS × router + id) so
 *  the grid can route them by name. A name that is unique in the system is used as is; otherwise "Router/Name". */
export const SYS = 1_000_000;
export interface SysSource { router: number; routerName: string; id: number; name: string; kind: string; levels: string[] }
export function systemNames<T extends NameState & { ties?: { fromRouter: number; toRouter: number }[]; systemSources?: SysSource[] }>(st: T, rid: number): T {
  if (!st.ties?.length || !st.systemSources) return st;
  const reach = new Set<number>([rid]); let grew = true;
  while (grew) { grew = false; for (const t of st.ties) if (reach.has(t.toRouter) && !reach.has(t.fromRouter)) { reach.add(t.fromRouter); grew = true; } }
  const remote = st.systemSources.filter((s) => s.router !== rid && reach.has(s.router) && s.levels.some((n) => st.levels.includes(n)));
  if (!remote.length) return st;
  const local = new Set(st.vsources.map((v) => norm(v.name))), count = new Map<string, number>();
  for (const s of remote) count.set(norm(s.name), (count.get(norm(s.name)) ?? 0) + 1);
  const extra: VSource[] = remote.map((s) => ({
    id: SYS * s.router + s.id, kind: "source" as const,
    name: !local.has(norm(s.name)) && count.get(norm(s.name)) === 1 ? s.name : `${s.routerName}/${s.name}`,
    levels: Object.fromEntries(st.levels.map((n, i) => [i, n] as const).filter(([, n]) => s.levels.includes(n)).map(([i]) => [i, { t: "p", port: -1 } as Target])),
  }));
  return { ...st, vsources: [...st.vsources, ...extra] };
}
