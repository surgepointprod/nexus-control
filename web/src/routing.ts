// Pure helpers for the Magnum-style grid: name resolution, type-ahead, paste parsing and batching cell entries into takes.
export type Target = { t: "p"; port: number } | { t: "v"; id: number };
export interface NameState { names: { sources: string[] }; vsources: { id: number; name: string; levels: Record<number, Target> }[]; levels: string[] }
export type Col = "all" | number; // "all" = the destination's all-levels / virtual source column
export interface Entry { dest: number; col: Col; text: string }
export interface Take { dest: number; source: Target; levels?: number[] }
export interface Suggestion { label: string; kind: "src" | "vs"; target: Target }

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export function resolveName(text: string, st: NameState): { ok: true; target: Target; label: string } | { ok: false; error: string } {
  const q = norm(text);
  if (!q) return { ok: false, error: "empty source name" };
  const vq = q.startsWith("@") ? q.slice(1) : q;
  const vs = st.vsources.find((v) => norm(v.name) === vq);
  if (vs) return { ok: true, target: { t: "v", id: vs.id }, label: vs.name };
  if (!q.startsWith("@")) {
    const p = st.names.sources.findIndex((n) => norm(n) === q);
    if (p >= 0) return { ok: true, target: { t: "p", port: p }, label: st.names.sources[p] };
    if (/^\d+$/.test(q)) {
      const n = parseInt(q, 10) - 1;
      if (n >= 0 && n < st.names.sources.length) return { ok: true, target: { t: "p", port: n }, label: st.names.sources[n] };
      return { ok: false, error: `source number ${q} out of range (1–${st.names.sources.length})` };
    }
  }
  let s = suggest(text, st, 3).map((x) => x.label);
  if (!s.length) s = suggest(q.replace(/^@/, "").split(" ")[0], st, 3).map((x) => x.label);
  return { ok: false, error: `unknown source "${text.trim()}"` + (s.length ? ` — did you mean ${s.join(", ")}?` : "") };
}

/** Type-ahead: virtual sources and physical sources; prefix matches first, then word-prefix, then substring. */
export function suggest(text: string, st: NameState, limit = 8): Suggestion[] {
  const q = norm(text).replace(/^@/, "");
  const all: Suggestion[] = [
    ...st.vsources.map((v) => ({ label: v.name, kind: "vs" as const, target: { t: "v", id: v.id } as Target })),
    ...st.names.sources.map((n, i) => ({ label: n, kind: "src" as const, target: { t: "p", port: i } as Target })),
  ];
  if (!q) return all.slice(0, limit);
  const score = (l: string) => { const n = norm(l); if (n === q) return 0; if (n.startsWith(q)) return 1; if (n.split(" ").some((w) => w.startsWith(q))) return 2; if (n.replace(/ /g, "").includes(q.replace(/ /g, ""))) return 3; return 9; };
  return all.map((s) => [score(s.label), s] as const).filter(([sc]) => sc < 9).sort((a, b) => a[0] - b[0]).slice(0, limit).map(([, s]) => s);
}

export function parseClipboard(text: string): string[][] {
  const rows = text.replace(/\r/g, "").split("\n");
  if (rows.length > 1 && rows[rows.length - 1] === "") rows.pop();
  return rows.map((r) => r.split("\t"));
}

/** Turn typed/pasted cell entries into takes. Any invalid name rejects the whole batch (nothing is routed). */
export function planTakes(entries: Entry[], st: NameState): { ok: true; takes: Take[] } | { ok: false; errors: { entry: Entry; error: string }[] } {
  const errors: { entry: Entry; error: string }[] = [];
  const takes = new Map<string, Take>();
  for (const e of entries) {
    if (!e.text.trim()) continue;
    const r = resolveName(e.text, st);
    if (!r.ok) { errors.push({ entry: e, error: r.error }); continue; }
    if (e.col === "all") { takes.set(`${e.dest}|all|${JSON.stringify(r.target)}`, { dest: e.dest, source: r.target }); continue; }
    if (r.target.t === "v" && !st.vsources.find((v) => v.id === (r.target as any).id)!.levels[e.col]) {
      errors.push({ entry: e, error: `${r.label} has no ${st.levels[e.col]} level mapped` }); continue;
    }
    const k = `${e.dest}|lv|${JSON.stringify(r.target)}`;
    const t = takes.get(k) ?? { dest: e.dest, source: r.target, levels: [] };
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
