// ATEM Fairlight audio routing UI shared by the live tab and the XML tab: grid / crosspoint / bulk / changes views over
// one model — output channel pairs (full id = output id × 65536 + pair) each fed by one source channel pair. The live
// protocol (AROP/ARSP/AROC) and the ATEM Software Control XML (<AudioMapping> Output id / sourceId) use the same ids.
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";

type Msg = (m: { text: string; error?: boolean }) => void;
export const PAIRS = ["1/2", "3/4", "5/6", "7/8", "9/10", "11/12", "13/14", "15/16"];
const pairName = (p: number) => PAIRS[p] ?? String(p);
const stripPair = (n: string) => n.replace(/\s+\d+\/\d+$/, "");

export interface RmOut { id: number; outputId: number; pair: number; name: string; cur: number; xmlOnly?: string }
export interface RmSrc { id: number; sourceId: number; pair: number; name: string }
interface Group { outputId: number; name: string; kind: string; pairs: RmOut[] }
export type Pending = Map<number, number>;

/** labels: append the pair only when the device has more than one pair */
function useModel(outputs: RmOut[], sources: RmSrc[]) {
  return useMemo(() => {
    const pairsOf = new Map<number, number>(); for (const s of sources) pairsOf.set(s.sourceId, (pairsOf.get(s.sourceId) ?? 0) + 1);
    const srcLabel = new Map<number, string>();
    for (const s of sources) { const base = stripPair(s.name) || `#${s.sourceId}`; srcLabel.set(s.id, s.sourceId === 0 || (pairsOf.get(s.sourceId) ?? 0) <= 1 ? s.name : `${base} ${pairName(s.pair)}`); }
    const gm = new Map<number, Group>();
    for (const o of outputs) {
      const g = gm.get(o.outputId) ?? { outputId: o.outputId, name: stripPair(o.name) || `#${o.outputId}`, kind: "", pairs: [] };
      if (o.pair === 0) g.name = stripPair(o.name) || g.name; g.pairs.push(o); gm.set(o.outputId, g);
    }
    const groups = [...gm.values()].map((g) => ({ ...g, kind: (g.name.match(/^[A-Za-z]+/)?.[0] ?? "Other"), pairs: g.pairs.sort((a, b) => a.pair - b.pair) }));
    const kinds = [...new Set(groups.map((g) => g.kind))];
    const pairsUsed = [...new Set(outputs.map((o) => o.pair))].sort((a, b) => a - b);
    const byId = new Map(outputs.map((o) => [o.id, o]));
    const groupOf = new Map(groups.flatMap((g) => g.pairs.map((p) => [p.id, g] as const)));
    const srcGroups = [...new Set(sources.map((s) => stripPair(s.name)))];
    return { srcLabel, groups, kinds, pairsUsed, byId, groupOf, srcGroups };
  }, [outputs, sources]);
}

export function RouteMatrix({ outputs, sources, pending, onPick, onMany, prefix, direct }: {
  outputs: RmOut[]; sources: RmSrc[]; pending: Pending; prefix: string; direct?: boolean;
  onPick: (out: number, src: number) => void; onMany: (xs: [number, number][], what: string) => void;
}) {
  const m = useModel(outputs, sources);
  const [view, setViewRaw] = useState<string>(() => localStorage.getItem(`${prefix}.view`) || "grid");
  const setView = (v: string) => { setViewRaw(v); try { localStorage.setItem(`${prefix}.view`, v); } catch { /* */ } };
  const [kind, setKind] = useState<string>(""); const [q, setQ] = useState("");
  const lbl = (id: number) => m.srcLabel.get(id) ?? (id === 0 ? "No Audio" : `#${id}`);
  const groups = m.groups.filter((g) => (!kind || g.kind === kind) && (!q || g.name.toLowerCase().includes(q.toLowerCase())));
  const V = (id: string, l: string, t: string) => <button className={view === id ? "on" : ""} data-testid={`${prefix}-view-${id}`} title={t} onClick={() => setView(id)}>{l}</button>;
  const anyXmlOnly = outputs.some((o) => o.xmlOnly);
  const sel = (o: RmOut) => { const qd = pending.get(o.id); const cur = qd ?? o.cur;
    return <td key={o.pair} className={`${qd !== undefined ? "queued" : ""}${o.xmlOnly ? " xml-only" : ""}`}><select data-testid={`${prefix}-${m.groupOf.get(o.id)!.name}-${pairName(o.pair)}`} value={cur}
      title={`${m.groupOf.get(o.id)!.name} ch ${pairName(o.pair)} ← ${lbl(cur)}${qd !== undefined ? ` (now ${lbl(o.cur)})` : ""}${o.xmlOnly ? ` · XML only: ${o.xmlOnly}` : ""}`} onChange={(e) => onPick(o.id, +e.target.value)}>
      {!m.srcLabel.has(cur) && <option value={cur}>{lbl(cur)}</option>}
      {sources.map((s) => <option key={s.id} value={s.id}>{m.srcLabel.get(s.id)}</option>)}</select></td>; };
  return <div data-testid={`${prefix}-matrix`}>
    <div className="bmd-tools">
      <span className="seg">{V("grid", "Grid", "Every output channel pair as a dropdown")}{V("xpt", "Crosspoint", "One output: sources down, channel pairs across")}{V("bulk", "Bulk", "One source onto many channel pairs at once")}{V("diff", `Changes${pending.size ? ` (${pending.size})` : ""}`, direct ? "Changes are sent straight away in direct routing" : "Everything pending, old → new")}</span>
      {m.kinds.length > 1 && <span className="seg">{[["", "All"], ...m.kinds.map((k) => [k, k])].map(([k, l]) => <button key={k} className={kind === k ? "on" : ""} data-testid={`${prefix}-kind-${l}`} onClick={() => setKind(k)}>{l}</button>)}</span>}
      {view !== "diff" && <input placeholder="filter outputs" value={q} onChange={(e) => setQ(e.target.value)} />}
      {anyXmlOnly && <span className="legend-xml" title="The connected ATEM does not list this output / source over the control protocol, so it can only be set in the file">XML only</span>}
    </div>
    {view === "grid" ? <div className="xy-wrap"><table className="tokens audio-grid" data-testid={`${prefix}-grid`}><thead><tr><th>Output</th>{m.pairsUsed.map((p) => <th key={p}>Ch {pairName(p)}</th>)}</tr></thead><tbody>
      {groups.map((g) => <tr key={g.outputId} data-testid={`${prefix}-row-${g.name}`}><td title={`audio output id ${g.outputId}`}>{g.name}</td>
        {m.pairsUsed.map((p) => { const o = g.pairs.find((x) => x.pair === p); return o ? sel(o) : <td key={p} className="muted" />; })}</tr>)}
    </tbody></table></div>
      : view === "xpt" ? <Crosspoint m={m} groups={groups} sources={sources} pending={pending} onPick={onPick} lbl={lbl} prefix={prefix} />
      : view === "bulk" ? <Bulk m={m} groups={groups} sources={sources} pending={pending} onMany={onMany} lbl={lbl} prefix={prefix} />
      : <Diff m={m} pending={pending} lbl={lbl} prefix={prefix} />}
  </div>;
}

function Crosspoint({ m, groups, sources, pending, onPick, lbl, prefix }: any) {
  const [out, setOut] = useState<number>(groups[0]?.outputId ?? 0); const [sq, setSq] = useState("");
  const g: Group | undefined = groups.find((x: Group) => x.outputId === out) ?? groups[0];
  if (!g) return <div className="cfg-note">No outputs match the filter.</div>;
  const rows = (sources as RmSrc[]).filter((s) => !sq || lbl(s.id).toLowerCase().includes(sq.toLowerCase()));
  const cur = (o: RmOut) => pending.get(o.id) ?? o.cur;
  return <div data-testid={`${prefix}-xpt`}>
    <div className="bmd-tools"><label className="toggle">Output <select data-testid={`${prefix}-xpt-out`} value={g.outputId} onChange={(e) => setOut(+e.target.value)}>{groups.map((x: Group) => <option key={x.outputId} value={x.outputId}>{x.name}</option>)}</select></label>
      <input placeholder="filter sources" value={sq} onChange={(e) => setSq(e.target.value)} />
      <span className="muted">{g.pairs.map((o) => `${pairName(o.pair)} ${lbl(cur(o))}`).join(" · ")}</span></div>
    <div className="xy-wrap"><table className="tokens audio-xpt"><thead><tr><th>Source</th>{g.pairs.map((o) => <th key={o.pair} className={o.xmlOnly ? "xml-only" : ""} title={o.xmlOnly}>Ch {pairName(o.pair)}</th>)}</tr></thead><tbody>
      {rows.map((s) => <tr key={s.id}><td>{lbl(s.id)}</td>{g.pairs.map((o) => { const on = cur(o) === s.id, was = o.cur === s.id && pending.has(o.id);
        return <td key={o.pair} className={`axp${on ? " on" : ""}${on && pending.has(o.id) ? " queued" : ""}${was ? " was" : ""}`} data-testid={`${prefix}-xp-${g.name}-${pairName(o.pair)}-${lbl(s.id)}`} title={`${g.name} ch ${pairName(o.pair)} ← ${lbl(s.id)}`} onClick={() => onPick(o.id, s.id)}>{on ? "●" : ""}</td>; })}</tr>)}
    </tbody></table></div>
  </div>;
}

function Bulk({ m, groups, sources, onMany, lbl, prefix }: any) {
  const [src, setSrc] = useState<number>(0); const [scope, setScope] = useState("output"); const [out, setOut] = useState<number>(groups[0]?.outputId ?? 0); const [pair, setPair] = useState(0);
  const [fromDev, setFromDev] = useState<number>((sources as RmSrc[]).find((s) => s.sourceId > 0)?.sourceId ?? 0);
  const devices = useMemo(() => { const mm = new Map<number, RmSrc[]>(); for (const s of sources as RmSrc[]) if (s.sourceId) mm.set(s.sourceId, [...(mm.get(s.sourceId) ?? []), s]); return [...mm].filter(([, v]) => v.length > 1).map(([id, v]) => ({ id, name: stripPair(v[0].name), pairs: v })); }, [sources]);
  const g: Group | undefined = groups.find((x: Group) => x.outputId === out) ?? groups[0];
  const targets = (): RmOut[] => scope === "output" ? (g?.pairs ?? []) : scope === "pair" ? groups.flatMap((x: Group) => x.pairs.filter((o) => o.pair === pair)) : groups.flatMap((x: Group) => x.pairs);
  const n = targets().length;
  const dev = devices.find((x) => x.id === fromDev);
  return <div className="bulk" data-testid={`${prefix}-bulk`}>
    <div className="bulk-card"><h4>One source onto many channel pairs</h4>
      <label>Source <select data-testid={`${prefix}-bulk-src`} value={src} onChange={(e) => setSrc(+e.target.value)}>{(sources as RmSrc[]).map((s) => <option key={s.id} value={s.id}>{lbl(s.id)}</option>)}</select></label>
      <label><input type="radio" checked={scope === "output"} onChange={() => setScope("output")} data-testid={`${prefix}-bulk-scope-output`} /> every pair of <select value={g?.outputId} onChange={(e) => setOut(+e.target.value)}>{groups.map((x: Group) => <option key={x.outputId} value={x.outputId}>{x.name}</option>)}</select></label>
      <label><input type="radio" checked={scope === "pair"} onChange={() => setScope("pair")} data-testid={`${prefix}-bulk-scope-pair`} /> ch <select value={pair} onChange={(e) => setPair(+e.target.value)}>{m.pairsUsed.map((p: number) => <option key={p} value={p}>{pairName(p)}</option>)}</select> on every listed output</label>
      <label><input type="radio" checked={scope === "all"} onChange={() => setScope("all")} data-testid={`${prefix}-bulk-scope-all`} /> every pair on every listed output</label>
      <button className="primary" data-testid={`${prefix}-bulk-apply`} disabled={!n} onClick={() => onMany(targets().map((o) => [o.id, src]), `${lbl(src)} → ${n} channel pair${n === 1 ? "" : "s"}`)}>Apply to {n}</button>
    </div>
    {devices.length > 0 && g && <div className="bulk-card"><h4>Embed a source's pairs 1:1</h4>
      <label>From <select data-testid={`${prefix}-bulk-dev`} value={fromDev} onChange={(e) => setFromDev(+e.target.value)}>{devices.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.pairs.length} pairs)</option>)}</select></label>
      <label>To <select data-testid={`${prefix}-bulk-to`} value={g.outputId} onChange={(e) => setOut(+e.target.value)}>{groups.map((x: Group) => <option key={x.outputId} value={x.outputId}>{x.name}</option>)}</select></label>
      <button data-testid={`${prefix}-bulk-embed`} disabled={!dev} onClick={() => { const xs = g.pairs.map((o) => [o.id, dev!.pairs.find((s) => s.pair === o.pair)?.id] as [number, number | undefined]).filter((x): x is [number, number] => x[1] !== undefined); onMany(xs, `${dev!.name} → ${g.name}, ${xs.length} pairs 1:1`); }}>Apply</button>
      <span className="muted">ch 1/2 ← 1/2, 3/4 ← 3/4 …</span>
    </div>}
  </div>;
}

function Diff({ m, pending, lbl, prefix }: any) {
  const rows = [...(pending as Pending)].map(([out, src]) => ({ o: m.byId.get(out) as RmOut | undefined, out, src })).sort((a, b) => a.out - b.out);
  if (!rows.length) return <div className="cfg-note" data-testid={`${prefix}-diff-empty`}>No pending changes.</div>;
  return <div className="xy-wrap"><table className="tokens" data-testid={`${prefix}-diff`}><thead><tr><th>Output</th><th>Ch</th><th>Now</th><th /><th>New</th><th /></tr></thead><tbody>
    {rows.map(({ o, out, src }) => <tr key={out}><td>{o ? m.groupOf.get(out)?.name : `#${out}`}</td><td>{o ? pairName(o.pair) : ""}</td><td className="muted">{o ? lbl(o.cur) : ""}</td><td>→</td><td><b>{lbl(src)}</b></td><td className="muted">{o?.xmlOnly ? "XML only" : ""}</td></tr>)}
  </tbody></table></div>;
}

// ---------------------------------------------------------------- live tab
export function AtemAudio({ d, a, act, setMsg, direct, state }: any) {
  const [queue, setQueue] = useState<Pending>(new Map());
  const [pname, setPname] = useState("");
  useEffect(() => setQueue(new Map()), [d.id, direct]);
  const audio = a.audio;
  const outputs: RmOut[] = useMemo(() => (audio?.outputs ?? []).map((o: any) => ({ id: o.id, outputId: o.outputId, pair: o.pair, name: o.name, cur: o.source })), [audio]);
  const sources: RmSrc[] = useMemo(() => (audio?.sources ?? []).map((s: any) => ({ id: s.id, sourceId: s.sourceId, pair: s.pair, name: s.name })), [audio]);
  if (!audio) return <div className="cfg-note" data-testid="atem-audio-none">{a.model} does not report audio routing. Live audio routing needs an ATEM Constellation (HD, 4K or 8K) or Television Studio HD8 / 4K8 class switcher on current firmware.</div>;
  const curOf = new Map(outputs.map((o) => [o.id, o.cur]));
  const send = (xs: [number, number][], what: string) => act("audio-route", { routes: xs.map(([output, source]) => ({ output, source })) }, what);
  const onPick = (out: number, src: number) => {
    if (direct) send([[out, src]], `${outputs.find((o) => o.id === out)?.name} ch ${pairName(outputs.find((o) => o.id === out)?.pair ?? 0)} ← routed`);
    else setQueue((m) => { const n = new Map(m); if (src === curOf.get(out)) n.delete(out); else n.set(out, src); return n; });
  };
  const onMany = (xs: [number, number][], what: string) => {
    const ch = xs.filter(([o, s]) => curOf.get(o) !== s);
    if (direct) { if (ch.length > 8 && !confirm(`Route ${what} now? (${ch.length} changes)`)) return; send(ch, `${what}: ${ch.length} changed`); }
    else { setQueue((m) => { const n = new Map(m); for (const [o, s] of xs) { if (curOf.get(o) === s) n.delete(o); else n.set(o, s); } return n; }); setMsg({ text: `${what}: ${ch.length} queued, press TAKE` }); }
  };
  const take = async () => { const xs = [...queue]; setQueue(new Map()); await send(xs, `${xs.length} audio route${xs.length === 1 ? "" : "s"} taken`); };
  return <div data-testid="atem-audio">
    <div className="bmd-tools">
      {!direct ? <><button className="primary" data-testid="audio-take" disabled={!queue.size} onClick={take}>TAKE {queue.size || ""}</button><button disabled={!queue.size} onClick={() => setQueue(new Map())}>Clear</button></> : <span className="direct-badge">DIRECT ROUTING</span>}
      <span className="sep" />
      <input placeholder="preset name" value={pname} data-testid="audio-preset-name" onChange={(e) => setPname(e.target.value)} style={{ width: 140 }} />
      <button data-testid="audio-preset-save" title="Store the switcher's current audio routing in Nexus Control" disabled={!pname.trim()} onClick={() => api("POST", `/api/bmd/atem/${d.id}/audio-presets`, { name: pname }).then(() => { setMsg({ text: `preset ${pname} stored` }); setPname(""); }).catch((e) => setMsg({ text: e.message, error: true }))}>Store preset</button>
      {(d.presets ?? []).map((p: any) => <span key={p.id} className="preset-chip"><button data-testid={`audio-preset-recall-${p.name}`} title={`Recall ${p.name} (${p.count} outputs)`} onClick={() => api("POST", `/api/bmd/audio-presets/${p.id}/recall`).then((r) => setMsg({ text: `${p.name}: ${r.changed} route${r.changed === 1 ? "" : "s"} changed` })).catch((e) => setMsg({ text: e.message, error: true }))}>{p.name}</button><button title={`Delete ${p.name}`} onClick={() => confirm(`Delete preset ${p.name}?`) && api("DELETE", `/api/bmd/audio-presets/${p.id}`).catch((e) => setMsg({ text: e.message, error: true }))}>×</button></span>)}
    </div>
    <MacroRecord d={d} a={a} setMsg={setMsg} state={state} />
    <RouteMatrix outputs={outputs} sources={sources} pending={queue} onPick={onPick} onMany={onMany} prefix="audio" direct={direct} />
  </div>;
}

function MacroRecord({ d, a, setMsg }: any) {
  const [open, setOpen] = useState(false);
  const firstFree = (a.macros ?? []).find((x: any) => !x.used)?.index ?? 0;
  const [idx, setIdx] = useState<number>(firstFree); const [name, setName] = useState("Audio routing"); const [preset, setPreset] = useState(0); const [over, setOver] = useState(false);
  if (!a.macros?.length) return null;
  const slot = a.macros[idx];
  const rec = async () => {
    const what = preset ? (d.presets ?? []).find((p: any) => p.id === preset)?.name : "the current routing";
    if (!confirm(`Record ${what} into macro ${idx + 1} "${name}" on ${d.name}?${slot?.used ? `\nThis replaces macro ${idx + 1} "${slot.name}".` : ""}`)) return;
    try { const r = await api("POST", `/api/bmd/atem/${d.id}/audio-macro`, { index: idx, name, preset: preset || undefined, overwrite: over }); setMsg({ text: `macro ${r.index + 1} "${r.name}" recorded with ${r.sent} routing commands` }); setOpen(false); }
    catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  return <div className="bmd-tools macro-rec">
    <button data-testid="audio-macro-open" className={open ? "on" : ""} title="Record routing into a macro on the switcher, so it can be recalled without Nexus Control (ATEM panel, Software Control, Companion)" onClick={() => setOpen(!open)}>Record to macro…</button>
    {a.macroRecording !== null && <span className="pill idle">recording macro {a.macroRecording + 1}</span>}
    {open && <>
      <label className="toggle">Slot <select data-testid="audio-macro-slot" value={idx} onChange={(e) => { setIdx(+e.target.value); setOver(false); }}>{a.macros.map((x: any) => <option key={x.index} value={x.index}>{x.index + 1}{x.used ? ` · ${x.name}` : " · empty"}</option>)}</select></label>
      <label className="toggle">Name <input data-testid="audio-macro-name" value={name} onChange={(e) => setName(e.target.value)} style={{ width: 160 }} /></label>
      <label className="toggle">Routing <select data-testid="audio-macro-preset" value={preset} onChange={(e) => setPreset(+e.target.value)}><option value={0}>current (all {a.audio?.outputs.length ?? 0} pairs)</option>{(d.presets ?? []).map((p: any) => <option key={p.id} value={p.id}>preset {p.name}</option>)}</select></label>
      {slot?.used && <label className="toggle"><input type="checkbox" data-testid="audio-macro-overwrite" checked={over} onChange={(e) => setOver(e.target.checked)} /> replace "{slot.name}"</label>}
      <button className="primary" data-testid="audio-macro-record" disabled={!name.trim() || (slot?.used && !over)} onClick={rec}>Record</button>
    </>}
  </div>;
}

// ---------------------------------------------------------------- XML tab (audio mapping)
export function saveFile(name: string, text: string) { const el = document.createElement("a"); el.href = URL.createObjectURL(new Blob([text], { type: "application/xml" })); el.download = name; el.click(); }

export function XmlMapping({ file, mapping, d, live, state, setMsg }: { file: { name: string; xml: string }; mapping: any; d: any; live: any; state: any; setMsg: Msg }) {
  const [pending, setPending] = useState<Pending>(new Map());
  const [pname, setPname] = useState("");
  const fileRef = useRef(file.xml);
  useEffect(() => { if (fileRef.current !== file.xml) { fileRef.current = file.xml; setPending(new Map()); } }, [file.xml]);
  const liveOut = useMemo(() => new Set((live?.audio?.outputs ?? []).map((o: any) => o.id)), [live]);
  const liveSrc = useMemo(() => new Set((live?.audio?.sources ?? []).map((s: any) => s.id)), [live]);
  const hasLive = !!live?.audio;
  const xmlOnly = (out: number, src: number) => !hasLive ? undefined : !liveOut.has(out) ? "the connected ATEM does not list this output" : !liveSrc.has(src) ? "the connected ATEM does not list this source" : undefined;
  const outputs: RmOut[] = useMemo(() => mapping.outputs.map((o: any) => ({ id: o.id, outputId: o.outputId, pair: o.pair, name: o.name, cur: o.sourceId, xmlOnly: xmlOnly(o.id, pending.get(o.id) ?? o.sourceId) })), [mapping, pending, liveOut, liveSrc]);
  const sources: RmSrc[] = useMemo(() => mapping.sources.map((s: any) => ({ id: s.id, sourceId: s.sourceId, pair: s.pair, name: s.name })), [mapping]);
  const curOf = useMemo(() => new Map(outputs.map((o) => [o.id, o.cur])), [outputs]);
  const setMany = (xs: [number, number][]) => setPending((m) => { const n = new Map(m); for (const [o, s] of xs) { if (!curOf.has(o)) continue; if (curOf.get(o) === s) n.delete(o); else n.set(o, s); } return n; });
  const routes = () => Object.fromEntries([...pending].map(([o, s]) => [String(o), s]));
  const base = file.name.replace(/\.xml$/i, "");
  const download = async (sectionOnly: boolean) => {
    try {
      const r = await api("POST", "/api/bmd/atem-xml/routes", { xml: file.xml, routes: routes() });
      if (!sectionOnly) { saveFile(`${base}-edited.xml`, r.xml); setMsg({ text: `${r.changed} route${r.changed === 1 ? "" : "s"} changed · load it with ATEM Software Control → File → Restore` }); return; }
      const s2 = await api("POST", "/api/bmd/atem-xml/parse", { xml: r.xml });
      const x = await api("POST", "/api/bmd/atem-xml/extract", { xml: r.xml, elements: [s2.mapping.section] });
      saveFile(`${base}-audio-mapping.xml`, x.xml); setMsg({ text: `audio mapping only (${r.changed} changed)` });
    } catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  const loadPreset = async (p: any) => {
    try { const r = await api("GET", `/api/bmd/audio-presets/${p.id}`); const xs = Object.entries(r.routes).map(([o, s]) => [+o, s as number] as [number, number]); const known = xs.filter(([o]) => curOf.has(o)); setMany(known); setMsg({ text: `${p.name}: ${known.filter(([o, s]) => curOf.get(o) !== s).length} changes pending${xs.length - known.length ? `, ${xs.length - known.length} outputs not in this file` : ""}` }); }
    catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  const fromLive = () => { const xs = (live.audio.outputs as any[]).map((o) => [o.id, o.source] as [number, number]).filter(([o]) => curOf.has(o)); setMany(xs); setMsg({ text: `live routing copied: ${xs.filter(([o, s]) => curOf.get(o) !== s).length} changes pending` }); };
  const sendLive = async () => {
    const all = outputs.map((o) => [o.id, pending.get(o.id) ?? o.cur] as [number, number]);
    const ok = all.filter(([o, s]) => liveOut.has(o) && liveSrc.has(s)), skip = all.length - ok.length;
    const ch = ok.filter(([o, s]) => (live.audio.outputs as any[]).find((x) => x.id === o)?.source !== s);
    if (!confirm(`Send this file's routing to ${d.name} live? ${ch.length} channel pairs change${skip ? `; ${skip} XML-only pairs are skipped` : ""}.`)) return;
    try { await api("POST", `/api/bmd/atem/${d.id}/audio-route`, { routes: ch.map(([output, source]) => ({ output, source })) }); setMsg({ text: `${ch.length} routes sent to ${d.name}${skip ? ` · ${skip} XML-only skipped` : ""}` }); }
    catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  const lib = [...(state.audioLibrary ?? []).map((p: any) => ({ ...p, from: "library" })), ...((state.bmd ?? []).filter((x: any) => x.kind === "atem").flatMap((x: any) => (x.presets ?? []).map((p: any) => ({ ...p, from: x.name }))))];
  const nXmlOnly = outputs.filter((o) => o.xmlOnly).length;
  return <div data-testid="xml-mapping">
    <div className="bmd-tools">
      <button className="primary" data-testid="xml-download" disabled={!pending.size} title="The whole file with your edits; everything else is byte-for-byte unchanged" onClick={() => download(false)}>Download edited XML</button>
      <button data-testid="xml-extract" title="Only the audio mapping inside its parent elements — e.g. to restore while recording a macro. Test on a non-show switcher first." onClick={() => download(true)}>Download audio mapping only</button>
      <button disabled={!pending.size} data-testid="xml-revert" onClick={() => setPending(new Map())}>Revert</button>
      <span className="sep" />
      {hasLive && <><button data-testid="xml-from-live" title={`Copy ${d.name}'s current live routing into this file`} onClick={fromLive}>Copy live routing in</button>
        <button data-testid="xml-send-live" title={`Route ${d.name} live to match this file (live-controllable pairs only)`} onClick={sendLive}>Send to {d.name}</button></>}
    </div>
    <div className="bmd-tools">
      <input placeholder="preset name" value={pname} data-testid="xml-preset-name" onChange={(e) => setPname(e.target.value)} style={{ width: 140 }} />
      <button data-testid="xml-preset-save" disabled={!pname.trim()} title="Store this file's routing (with your edits) as a library preset" onClick={() => api("POST", "/api/bmd/audio-presets", { name: pname, routes: Object.fromEntries(outputs.map((o) => [String(o.id), pending.get(o.id) ?? o.cur])) }).then(() => { setMsg({ text: `preset ${pname} stored` }); setPname(""); }).catch((e) => setMsg({ text: e.message, error: true }))}>Store preset</button>
      {lib.map((p: any) => <span key={p.id} className="preset-chip"><button data-testid={`xml-preset-load-${p.name}`} title={`Load ${p.name} (${p.from}, ${p.count} outputs) into this file`} onClick={() => loadPreset(p)}>{p.name}</button>{p.from === "library" && <button title={`Delete ${p.name}`} onClick={() => confirm(`Delete preset ${p.name}?`) && api("DELETE", `/api/bmd/audio-presets/${p.id}`).catch((e) => setMsg({ text: e.message, error: true }))}>×</button>}</span>)}
    </div>
    <div className="cfg-note xml-guide" data-testid="xml-guide">
      {mapping.outputs.length} output channel pairs, {mapping.sources.length} sources in <span className="mono">{mapping.path}</span>.
      {hasLive ? (nXmlOnly ? ` ${nXmlOnly} pairs are XML only — ${d.name} does not list the output or source over the control protocol.` : ` Every pair here is also live on ${d.name}: you can route it from the Audio routing tab, or Send to ${d.name}.`) : " Connect the ATEM this file came from to see which pairs are live and which are XML only."}
      {" "}To apply a file: ATEM Software Control → File → Restore, tick only Audio (if offered), on a non-show switcher first.
    </div>
    <RouteMatrix outputs={outputs} sources={sources} pending={pending} prefix="xmlmap" onPick={(o, s) => setMany([[o, s]])} onMany={(xs, what) => { setMany(xs); setMsg({ text: `${what}: queued in the file` }); }} />
  </div>;
}
