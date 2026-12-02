// Signal flow across routers. A tie line connects a destination port on one router to a source port on another, on
// a set of levels (matched by level NAME: "V", "A1" …, so an ATEM's A1–A8 meet an Ultrix's A1–A8).
// findPath() picks the hops for one level of a system route:
//   - fewest hops first; among equal hop counts, reuse a tie that already carries this signal before a free one;
//   - a tie is busy when its far-end source is on air on a destination of the far router (other than the one being
//     routed now) that is mapped to a Destination or feeds another tie; busy ties are never broken;
//   - a tie whose sending destination is locked / protected (Nexus Control lock) cannot be (re)routed, but can still be
//     reused if it already carries the signal.
export interface Tie { id: number; name: string; fromRouter: number; fromDest: number; toRouter: number; toSrc: number; levels: string[] }
export interface PathRouter {
  id: number; name: string; levels: string[];
  tally(level: number, dest: number): number;
  held(dest: number, level: number): string | null;
  /** is this destination port in use at all on this level (mapped to a Destination)? unmapped ports never block a tie */
  mapped?(level: number, dest: number): boolean;
  dests: number;
}
export interface Hop { router: number; level: number; dest: number; src: number; reuse: boolean; tie?: number }
export interface Origin { router: number; port: number; ties: number[] }

export class SignalFlow {
  constructor(public routers: Map<number, PathRouter>, public ties: Tie[]) {}
  lvl(router: number, name: string) { return this.routers.get(router)?.levels.indexOf(name) ?? -1; }
  carries(t: Tie, name: string) { return t.levels.includes(name) && this.lvl(t.fromRouter, name) >= 0 && this.lvl(t.toRouter, name) >= 0; }
  /** where the signal on (router, source port) really comes from, following tie lines upstream */
  origin(router: number, name: string, port: number, depth = 0, ties: number[] = []): Origin {
    if (port < 0 || depth > 8) return { router, port, ties };
    const t = this.ties.find((x) => x.toRouter === router && x.toSrc === port && this.carries(x, name));
    if (!t) return { router, port, ties };
    const up = this.routers.get(t.fromRouter)!.tally(this.lvl(t.fromRouter, name), t.fromDest);
    return this.origin(t.fromRouter, name, up, depth + 1, [t.id, ...ties]);
  }
  /** (router, port) and every upstream (router, port) the signal passes through, nearest first, ending at its origin */
  chain(router: number, name: string, port: number): { router: number; port: number }[] {
    const out = [{ router, port }]; const seen = new Set<string>([`${router}:${port}`]);
    for (let i = 0; i < 8; i++) {
      const cur = out[out.length - 1]; if (cur.port < 0) break;
      const t = this.ties.find((x) => x.toRouter === cur.router && x.toSrc === cur.port && this.carries(x, name)); if (!t) break;
      const up = this.routers.get(t.fromRouter)!.tally(this.lvl(t.fromRouter, name), t.fromDest);
      const k = `${t.fromRouter}:${up}`; if (seen.has(k)) break; seen.add(k);
      out.push({ router: t.fromRouter, port: up });
    }
    return out;
  }
  /** destinations on `router` (level `name`) currently showing source `port`, excluding one. Only destinations that
   *  are mapped to a Destination or feed a tie line count: an unused output showing it does not make a tie busy. */
  users(router: number, name: string, port: number, except?: { router: number; dest: number }) {
    const r = this.routers.get(router)!; const l = this.lvl(router, name); const out: number[] = [];
    const feeds = new Set(this.ties.filter((t) => t.fromRouter === router && this.carries(t, name)).map((t) => t.fromDest));
    for (let d = 0; d < r.dests; d++) {
      if (r.tally(l, d) !== port || (except && except.router === router && except.dest === d)) continue;
      if (r.mapped && !r.mapped(l, d) && !feeds.has(d)) continue;
      out.push(d);
    }
    return out;
  }
  /**
   * Hops to bring the signal at (srcRouter, srcPort) to (dstRouter, dstDest) on level `name`. Throws with a reason
   * when there is no usable path.
   */
  findPath(req: { srcRouter: number; srcPort: number; name: string; dstRouter: number; dstDest: number }): Hop[] {
    const { srcRouter, srcPort, name, dstRouter, dstDest } = req;
    if (this.lvl(srcRouter, name) < 0) throw new Error(`${this.routers.get(srcRouter)?.name} has no level ${name}`);
    if (this.lvl(dstRouter, name) < 0) throw new Error(`${this.routers.get(dstRouter)?.name} has no level ${name}`);
    const want = this.origin(srcRouter, name, srcPort); const same = (o: Origin) => o.router === want.router && o.port === want.port;
    let best: { cost: number; hops: Hop[] } | null = null; const why = new Set<string>();
    const walk = (router: number, port: number, seen: Set<number>, hops: Hop[], cost: number) => {
      if (best && cost >= best.cost) return;
      if (router === dstRouter) {
        const hop: Hop = { router, level: this.lvl(router, name), dest: dstDest, src: port, reuse: this.routers.get(router)!.tally(this.lvl(router, name), dstDest) === port };
        const c = cost; if (!best || c < best.cost) best = { cost: c, hops: [...hops, hop] }; return;
      }
      for (const t of this.ties) {
        if (t.fromRouter !== router || seen.has(t.toRouter) || !this.carries(t, name)) continue;
        const R = this.routers.get(router)!, l = this.lvl(router, name);
        const onTie = this.origin(t.toRouter, name, t.toSrc);
        const reuse = same(onTie) && onTie.port >= 0;
        if (!reuse) {
          const busy = this.users(t.toRouter, name, t.toSrc, { router: dstRouter, dest: dstDest });
          if (busy.length && !same(onTie)) { why.add(`tie ${t.name} busy`); continue; }
          const h = R.held(t.fromDest, l); if (h) { why.add(`tie ${t.name} ${h}`); continue; }
        }
        walk(t.toRouter, t.toSrc, new Set([...seen, t.toRouter]), [...hops, { router, level: l, dest: t.fromDest, src: port, reuse, tie: t.id }], cost + (reuse ? 10 : 11));
      }
    };
    walk(srcRouter, srcPort, new Set([srcRouter]), [], 0);
    if (!best) {
      const any = this.ties.some((t) => this.carries(t, name));
      throw new Error(`no ${why.size ? "free " : ""}tie line path from ${this.routers.get(srcRouter)?.name} to ${this.routers.get(dstRouter)?.name} on ${name}${why.size ? ` (${[...why].join(", ")})` : any ? "" : " (no tie lines carry this level)"}`);
    }
    return (best as { hops: Hop[] }).hops;
  }
}
