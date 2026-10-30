// Alert grouping: one action across 17 levels used to produce 17 near-identical alerts. Per-level alerts are collected for a
// short coalesce window and flushed as one alert per destination per event, with the levels written as ranges ("V, A1–A16").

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

export interface GroupedAlert { type: "alert"; key: string; kind: string; severity: string; message: string; dest?: string; levels: number[]; levelNames: string[] }
interface Pending { kind: string; severity: string; dest: string; detail: string; levels: Set<number>; fmt: (dest: string, ranges: string, n: number) => string }

export class AlertGrouper {
  private pending = new Map<string, Pending>(); private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private emit: (a: GroupedAlert) => void, private names: () => string[], public windowMs = 600) {}
  /** queue one level of an event; identical (kind, dest, detail) within the window are merged, duplicate levels deduped */
  add(kind: string, severity: string, dest: string, level: number, detail: string, fmt: Pending["fmt"]) {
    const k = `${kind}|${dest}|${detail}`;
    const p = this.pending.get(k) ?? { kind, severity, dest, detail, levels: new Set<number>(), fmt };
    p.levels.add(level); this.pending.set(k, p);
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), this.windowMs); this.timer.unref?.(); }
  }
  flush() {
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    const names = this.names();
    for (const [k, p] of this.pending) {
      const levels = [...p.levels].sort((a, b) => a - b);
      this.emit({ type: "alert", key: k, kind: p.kind, severity: p.severity, dest: p.dest, levels, levelNames: levels.map((l) => names[l]), message: p.fmt(p.dest, levelRanges(levels, names), levels.length) });
    }
    this.pending.clear();
  }
}
