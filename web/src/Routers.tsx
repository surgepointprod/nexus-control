// System pages: routers (any mix of Ultrix, Videohub, ATEM), tie lines between them, the signal-flow view, and the
// connection / size pages for Blackmagic routers.
import { useMemo, useState } from "react";
import { api } from "./api";

type Msg = (m: { text: string; error?: boolean }) => void;
export const TYPE_LABEL: Record<string, string> = { ultrix: "Ross Ultrix", videohub: "Videohub", atem: "ATEM" };
const TYPE_LONG: Record<string, string> = { ultrix: "Ross Ultrix (SW-P-08)", videohub: "Blackmagic Videohub", atem: "Blackmagic ATEM" };
const DEF_PORT: Record<string, number> = { ultrix: 8910, videohub: 9990, atem: 9910 };

export function routerPill(r: any) {
  const s = r.status ?? {}; const cls = s.up ? "up" : s.label === "disabled" || s.label === "offline" ? "down" : "idle";
  return <span className={`pill ${cls}`} data-testid="router-status" title={s.detail ?? ""}>{TYPE_LABEL[r.type] ?? r.type} {s.label ?? (s.up ? "connected" : "offline")}</span>;
}
const where = (r: any) => r.type === "ultrix" ? (r.config?.useSimulator ? "built-in simulator" : `${r.config?.host}:${r.config?.port}`) : r.config?.simulator ? "built-in simulator" : `${r.config?.host}:${r.config?.port}`;

// ---------------------------------------------------------------- routers
const blank = (type = "videohub") => ({ type, name: "", host: "", port: String(DEF_PORT[type]), simulator: false, enabled: true, sources: "64", dests: "64", levels: "17" });
export function RoutersPage({ state, setMsg, onPick }: { state: any; setMsg: Msg; onPick: (id: number) => void }) {
  const [f, setF] = useState<any>(null);
  const list: any[] = state.routers ?? [];
  const F = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  const save = async () => {
    try {
      const body: any = { name: f.name, host: f.host, port: f.port === "" ? undefined : +f.port };
      if (f.type === "ultrix") Object.assign(body, f.id ? { useSimulator: f.simulator } : { simulator: f.simulator, sources: +f.sources, dests: +f.dests, levels: +f.levels });
      else Object.assign(body, { simulator: f.simulator, enabled: f.enabled });
      const r = f.id ? await api("PUT", `/api/routers/${f.id}`, body) : await api("POST", "/api/routers", { ...body, type: f.type });
      setF(null); setMsg({ text: `${r.name} saved` });
    } catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  const edit = (r: any) => setF({ id: r.id, type: r.type, name: r.name, host: r.config?.host ?? "", port: String(r.config?.port ?? ""), simulator: r.type === "ultrix" ? !!r.config?.useSimulator : !!r.config?.simulator, enabled: r.config?.enabled !== false });
  return <div className="tsl-page" data-testid="routers-page">
    <table className="tokens" data-testid="routers-table"><thead><tr><th>Name</th><th>Type</th><th>Address</th><th>Status</th><th>Size</th><th>Levels</th><th>Sources</th><th>Destinations</th><th></th></tr></thead>
      <tbody>{list.map((r) => <tr key={r.id} className={f?.id === r.id ? "on" : ""} data-testid={`router-row-${r.name}`}>
        <td><b>{r.name}</b>{r.default ? <span className="muted"> default</span> : null}</td><td>{TYPE_LONG[r.type]}</td><td className="mono">{where(r)}</td><td>{routerPill(r)}</td>
        <td className="mono">{r.size.dests} × {r.size.sources}</td><td className="mono">{r.levels.length === 1 ? r.levels[0] : `${r.levels[0]}, ${r.levels[1]}–${r.levels[r.levels.length - 1]}`}</td><td>{r.counts.sources}</td><td>{r.counts.dests}</td>
        <td className="row-actions"><button data-testid={`router-open-${r.name}`} onClick={() => onPick(r.id)}>Open</button><button onClick={() => edit(r)}>Edit</button>
          {!r.default && <button onClick={() => confirm(`Remove ${r.name}? Its sources, destinations, virtuals and tie lines are deleted.`) && api("DELETE", `/api/routers/${r.id}`).then(() => setMsg({ text: `${r.name} removed` })).catch((e) => setMsg({ text: e.message, error: true }))}>Remove</button>}</td></tr>)}</tbody></table>
    <div className="bmd-tools">{["ultrix", "videohub", "atem"].map((t) => <button key={t} data-testid={`router-add-${t}`} onClick={() => setF(blank(t))}>Add {TYPE_LONG[t]}</button>)}</div>
    {f && <div className="cfg-size" data-testid="router-form">
      <b>{f.id ? `Edit ${TYPE_LONG[f.type]}` : `New ${TYPE_LONG[f.type]}`}</b>
      <label>Name<input data-testid="router-name" value={f.name} onChange={(e) => F("name", e.target.value)} placeholder={f.type === "atem" ? "e.g. Constellation" : f.type === "videohub" ? "e.g. VH 40" : "e.g. Ultrix B"} /></label>
      <label className="toggle"><input type="checkbox" data-testid="router-sim" checked={f.simulator} onChange={(e) => F("simulator", e.target.checked)} /> Built-in simulator</label>
      <label>IP address<input data-testid="router-host" value={f.host} disabled={f.simulator} onChange={(e) => F("host", e.target.value)} placeholder="e.g. 10.0.1.60" /></label>
      <label>Port<input type="number" value={f.port} disabled={f.simulator} onChange={(e) => F("port", e.target.value)} style={{ width: 90 }} /></label>
      {f.type === "ultrix" && !f.id && <><label>Sources<input type="number" value={f.sources} onChange={(e) => F("sources", e.target.value)} style={{ width: 80 }} /></label>
        <label>Destinations<input type="number" value={f.dests} onChange={(e) => F("dests", e.target.value)} style={{ width: 80 }} /></label>
        <label>Levels<input type="number" min={1} max={17} value={f.levels} onChange={(e) => F("levels", e.target.value)} style={{ width: 60 }} /></label></>}
      {f.type !== "ultrix" && <label className="toggle"><input type="checkbox" checked={f.enabled} onChange={(e) => F("enabled", e.target.checked)} /> Enabled</label>}
      <button className="primary" data-testid="router-save" onClick={save}>Save</button><button onClick={() => setF(null)}>Cancel</button>
    </div>}
    <div className="cfg-note">
      <p>Each router has its own Sources, Destinations, Virtuals, Buses and routing grid. Pick the router in the sidebar.</p>
      <p><b>Videohub</b>: one level, V. Sources are inputs, destinations are outputs. Locks become Videohub locks.<br />
        <b>ATEM</b>: level V is the aux (SDI) output video; A1–A8 are the embedded pairs 1/2 to 15/16 of each aux, and MADI outputs on their pairs. Program, preview, M/E and multiview stay on the Switcher page.<br />
        Names are created from the device the first time it connects (Configuration lists, generate again from Router connection).</p>
    </div>
  </div>;
}

// ---------------------------------------------------------------- port names
/** name of a destination port (0-based) on a router, from its Destinations list or the device */
function destPortName(rs: any, p: number) {
  const vd = (rs?.vdests ?? []).find((v: any) => Object.values(v.levels).includes(p));
  return vd ? vd.name : rs?.portmap?.dests?.[p] ?? "";
}
function srcPortName(rs: any, p: number) {
  const vs = (rs?.vsources ?? []).find((v: any) => v.kind === "source" && Object.values(v.levels).some((t: any) => t?.t === "p" && t.port === p));
  return vs ? vs.name : rs?.portmap?.video?.[p] ?? "";
}
function PortInput({ value, rs, kind, onChange, testId }: { value: number; rs: any; kind: "src" | "dest"; onChange: (p: number) => void; testId?: string }) {
  const [v, setV] = useState(value >= 0 ? String(value + 1) : "");
  const max = kind === "dest" ? rs?.size?.dests ?? 0 : rs?.size?.sources ?? 0;
  const id = `pl-${kind}-${rs?.routerId}`;
  const commit = () => { const n = parseInt(v, 10); if (Number.isInteger(n) && n - 1 !== value) onChange(n - 1); };
  const name = value >= 0 ? (kind === "dest" ? destPortName(rs, value) : srcPortName(rs, value)) : "";
  return <span className="port-in"><input data-testid={testId} list={id} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} style={{ width: 70 }} />
    <datalist id={id}>{Array.from({ length: Math.min(max, 512) }, (_, i) => <option key={i} value={i + 1}>{kind === "dest" ? destPortName(rs, i) : srcPortName(rs, i)}</option>)}</datalist>
    <span className="muted">{name}</span></span>;
}

// ---------------------------------------------------------------- tie lines
export function TiesPage({ state, setMsg }: { state: any; setMsg: Msg }) {
  const routers: any[] = state.routers ?? []; const ties: any[] = state.ties ?? [];
  const rs = (id: number) => state.routerStates?.[id];
  const [nf, setNf] = useState<any>({ name: "", fromRouter: routers[1]?.id ?? 1, fromDest: -1, toRouter: routers[0]?.id ?? 1, toSrc: -1, levels: "" });
  const put = (t: any, patch: any) => api("PUT", `/api/ties/${t.id}`, patch).then(() => setMsg({ text: `${t.name} saved` })).catch((e) => setMsg({ text: e.message, error: true }));
  const RSel = ({ value, onChange, testId }: any) => <select data-testid={testId} value={value} onChange={(e) => onChange(+e.target.value)}>{routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>;
  const onAir = (t: any) => { const st = rs(t.toRouter); if (!st) return ""; const xs = t.levels.map((n: string) => st.tieIn?.[`${st.levels.indexOf(n)}:${t.toSrc}`]?.name).filter((x: string) => x && x !== "—"); return [...new Set(xs)].join(", "); };
  return <div className="tsl-page" data-testid="ties-page">
    <table className="tokens ties" data-testid="ties-table"><thead><tr><th>Name</th><th>From router</th><th>Destination</th><th></th><th>To router</th><th>Source</th><th>Levels</th><th>Carrying</th><th></th></tr></thead>
      <tbody>
        {ties.map((t) => <tr key={t.id} data-testid={`tie-row-${t.name}`}>
          <td><input defaultValue={t.name} onBlur={(e) => e.target.value !== t.name && put(t, { name: e.target.value })} style={{ width: 200 }} /></td>
          <td><RSel value={t.fromRouter} onChange={(v: number) => put(t, { fromRouter: v })} /></td>
          <td><PortInput value={t.fromDest} rs={rs(t.fromRouter)} kind="dest" onChange={(p) => put(t, { fromDest: p })} /></td><td className="muted">→</td>
          <td><RSel value={t.toRouter} onChange={(v: number) => put(t, { toRouter: v })} /></td>
          <td><PortInput value={t.toSrc} rs={rs(t.toRouter)} kind="src" onChange={(p) => put(t, { toSrc: p })} /></td>
          <td><input className="mono" defaultValue={levelText(t.levels)} onBlur={(e) => e.target.value !== levelText(t.levels) && put(t, { levels: e.target.value })} style={{ width: 110 }} /></td>
          <td>{onAir(t)}</td>
          <td><button onClick={() => confirm(`Delete tie line ${t.name}?`) && api("DELETE", `/api/ties/${t.id}`).catch((e) => setMsg({ text: e.message, error: true }))}>Delete</button></td></tr>)}
        <tr className="new-row" data-testid="tie-new">
          <td><input data-testid="tie-name" placeholder="name (optional)" value={nf.name} onChange={(e) => setNf({ ...nf, name: e.target.value })} style={{ width: 200 }} /></td>
          <td><RSel testId="tie-from-router" value={nf.fromRouter} onChange={(v: number) => setNf({ ...nf, fromRouter: v })} /></td>
          <td><PortInput key={`f${nf.fromRouter}`} testId="tie-from-dest" value={nf.fromDest} rs={rs(nf.fromRouter)} kind="dest" onChange={(p) => setNf({ ...nf, fromDest: p })} /></td><td className="muted">→</td>
          <td><RSel testId="tie-to-router" value={nf.toRouter} onChange={(v: number) => setNf({ ...nf, toRouter: v })} /></td>
          <td><PortInput key={`t${nf.toRouter}`} testId="tie-to-src" value={nf.toSrc} rs={rs(nf.toRouter)} kind="src" onChange={(p) => setNf({ ...nf, toSrc: p })} /></td>
          <td><input data-testid="tie-levels" className="mono" placeholder="all common" value={nf.levels} onChange={(e) => setNf({ ...nf, levels: e.target.value })} style={{ width: 110 }} /></td>
          <td /><td><button className="primary" data-testid="tie-add" onClick={() => api("POST", "/api/ties", nf).then((t) => { setMsg({ text: `tie line ${t.name} added` }); setNf({ ...nf, name: "", fromDest: -1, toSrc: -1 }); }).catch((e) => setMsg({ text: e.message, error: true }))}>Add</button></td></tr>
      </tbody></table>
    <div className="cfg-note">
      <p>A tie line is a cable from a destination of one router to a source of another, on the levels it carries (matched by name: V, A1 …). Levels can be written as ranges, e.g. <code>V, A1-A8</code>.</p>
      <p>Route a source of another router from any routing grid by its name: Nexus Control finds the shortest path, reuses a tie already carrying that source, prefers free ties, never breaks a tie in use and skips ties whose sending destination is locked. All hops are routed on TAKE; the path is in the cell tooltip.</p>
    </div>
  </div>;
}
function levelText(ls: string[]) {
  const out: string[] = []; let i = 0;
  while (i < ls.length) { let j = i; const m = /^([A-Za-z]+)(\d+)$/.exec(ls[i]); if (m) while (j + 1 < ls.length && ls[j + 1] === `${m[1]}${+m[2] + (j + 1 - i)}`) j++; out.push(j > i + 1 ? `${ls[i]}-${ls[j]}` : j === i + 1 ? `${ls[i]}, ${ls[j]}` : ls[i]); i = j + 1; }
  return out.join(", ");
}

// ---------------------------------------------------------------- signal flow (read-only)
export function FlowPage({ state }: { state: any }) {
  const routers: any[] = state.routers ?? []; const ties: any[] = state.ties ?? [];
  const layout = useMemo(() => {
    const rank = new Map<number, number>(routers.map((r) => [r.id, 0]));
    for (let k = 0; k < routers.length; k++) for (const t of ties) if ((rank.get(t.toRouter) ?? 0) < (rank.get(t.fromRouter) ?? 0) + 1) rank.set(t.toRouter, Math.min(routers.length, (rank.get(t.fromRouter) ?? 0) + 1));
    const cols = new Map<number, number[]>(); for (const r of routers) { const c = rank.get(r.id)!; cols.set(c, [...(cols.get(c) ?? []), r.id]); }
    const pos = new Map<number, { x: number; y: number }>();
    for (const [c, ids] of cols) ids.forEach((id, i) => pos.set(id, { x: 30 + c * 300, y: 30 + i * 140 }));
    const w = Math.max(...[...pos.values()].map((p) => p.x)) + 230, h = Math.max(...[...pos.values()].map((p) => p.y)) + 120;
    return { pos, w, h };
  }, [routers, ties]);
  const W = 200, H = 84;
  const pairs = new Map<string, any[]>(); for (const t of ties) pairs.set(`${t.fromRouter}>${t.toRouter}`, [...(pairs.get(`${t.fromRouter}>${t.toRouter}`) ?? []), t]);
  const onAir = (t: any) => { const st = state.routerStates?.[t.toRouter]; return t.levels.some((n: string) => { const x = st?.tieIn?.[`${st.levels.indexOf(n)}:${t.toSrc}`]; return x && x.name !== "—"; }); };
  return <div data-testid="flow-page">
    <svg className="flow" width={layout.w} height={layout.h} data-testid="flow-svg">
      <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#7a8494" /></marker></defs>
      {[...pairs].map(([k, ts], i) => {
        const [a, b] = k.split(">").map(Number); const pa = layout.pos.get(a), pb = layout.pos.get(b); if (!pa || !pb) return null;
        const back = pb.x <= pa.x; const x1 = pa.x + W, y1 = pa.y + H / 2 + (i % 3) * 6 - 6, x2 = back ? pb.x + W : pb.x, y2 = pb.y + H / 2 + (i % 3) * 6 - 6;
        const mx = back ? Math.max(x1, x2) + 60 : (x1 + x2) / 2;
        const used = ts.filter(onAir).length; const lv = [...new Set(ts.flatMap((t) => t.levels))] as string[];
        return <g key={k} data-testid={`flow-edge-${a}-${b}`}><path d={back ? `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}` : `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} className={`flow-edge ${used ? "used" : ""}`} markerEnd="url(#arr)" />
          <text x={mx} y={(y1 + y2) / 2 - 6} className="flow-lbl" textAnchor="middle">{ts.length} tie{ts.length === 1 ? "" : "s"} · {levelText(lv)}</text>
          <text x={mx} y={(y1 + y2) / 2 + 8} className="flow-lbl muted" textAnchor="middle">{used} in use</text></g>;
      })}
      {routers.map((r) => { const p = layout.pos.get(r.id)!; return <g key={r.id} data-testid={`flow-node-${r.name}`}>
        <rect x={p.x} y={p.y} width={W} height={H} rx={6} className={`flow-node ${r.status?.up ? "up" : "down"}`} />
        <text x={p.x + 12} y={p.y + 22} className="flow-name">{r.name}</text>
        <text x={p.x + 12} y={p.y + 42} className="flow-sub">{TYPE_LONG[r.type]}</text>
        <text x={p.x + 12} y={p.y + 62} className="flow-sub mono">{r.size.dests} × {r.size.sources} · {r.levels.length} lvl · {r.status?.label}</text></g>; })}
    </svg>
    <div className="cfg-note"><p>Read-only. Edit tie lines under System, Tie lines. A tie is in use when its far-end source carries a signal.</p></div>
  </div>;
}

// ---------------------------------------------------------------- Blackmagic router connection / size
export function DevicePage({ state, info, setMsg }: { state: any; info: any; setMsg: Msg }) {
  const d = state.device ?? {}; const type = state.routerType;
  const [f, setF] = useState({ host: d.host ?? "", port: String(d.port ?? DEF_PORT[type]), simulator: !!d.simulator, enabled: d.enabled !== false });
  const rid = state.routerId;
  const run = (p: Promise<any>, ok: (r: any) => string) => p.then((r) => setMsg({ text: ok(r) })).catch((e) => setMsg({ text: e.message, error: true }));
  const report = (r: any) => `${r.created ?? 0} created${r.virtuals ? ` (${r.virtuals} virtuals)` : ""}${r.failures?.length ? ` · ${r.failures.join("; ")}` : ""}`;
  return <div data-testid="device-page">
    <div className="cfg-size">
      <label className="toggle"><input type="checkbox" data-testid="dev-sim" checked={f.simulator} onChange={(e) => setF({ ...f, simulator: e.target.checked })} /> Built-in simulator</label>
      <label>IP address<input data-testid="dev-host" value={f.host} disabled={f.simulator} onChange={(e) => setF({ ...f, host: e.target.value })} /></label>
      <label>Port<input type="number" value={f.port} disabled={f.simulator} onChange={(e) => setF({ ...f, port: e.target.value })} style={{ width: 90 }} /></label>
      <label className="toggle"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Enabled</label>
      <button className="primary" data-testid="dev-save" onClick={() => run(api("PUT", `/api/routers/${rid}`, { ...f, port: f.port === "" ? undefined : +f.port }), () => "saved, reconnecting")}>Save & reconnect</button>
      <button onClick={() => run(api("POST", `/api/routers/${rid}/reconnect`), () => "reconnecting")}>Reconnect</button>
    </div>
    <div className="bmd-tools">
      <button data-testid="dev-gen" title="Create Sources, Destinations (and for an ATEM, Virtuals) for ports that have none, named from the device" onClick={async () => { try { const a = await api("POST", "/api/config/dests/generate", {}); const b = await api("POST", "/api/config/sources/generate", {}); setMsg({ text: `destinations: ${report(a)} · sources: ${report(b)}` }); } catch (e: any) { setMsg({ text: e.message, error: true }); } }}>Generate names from device</button>
      {type === "videohub" && <><button data-testid="vh-pull" title="Videohub labels become the names of the Sources / Destinations on those ports" onClick={() => run(api("POST", `/api/routers/${rid}/videohub/pull-labels`), (r) => `labels pulled: ${r.renamed} renamed, ${r.created} created`)}>Pull labels from Videohub</button>
        <button data-testid="vh-push" title="Source / Destination names become the Videohub input / output labels" onClick={() => run(api("POST", `/api/routers/${rid}/videohub/push-labels`), (r) => `${r.sent} labels sent`)}>Push names to Videohub</button></>}
    </div>
    <div className="cfg-note" data-testid="dev-status">
      <p><b>Status:</b> {info ? routerPill(info) : null} {d.target}</p>
      {type === "videohub" && d.model && <p>{d.friendlyName ? `${d.friendlyName} · ` : ""}{d.model} · {d.inputs} inputs × {d.outputs} outputs</p>}
      {type === "atem" && state.atem && <p>{state.atem.model} · {state.atem.auxes.length} aux · {state.atem.audio ? `${state.atem.audio.outputs.length} audio output pairs` : "no audio routing on this model"}</p>}
      {d.status?.error && <p style={{ color: "#e6a23c" }}>Last error: {d.status.error}</p>}
    </div>
  </div>;
}
export function BmdSizePage({ state }: { state: any }) {
  const pm = state.portmap; const d = state.device ?? {};
  const rows: [string, string[]][] = state.routerType === "atem" ? [["Destinations", pm?.dests ?? []], ["Video sources (V)", pm?.video ?? []], ["Audio sources (A1–A8)", pm?.audio ?? []]] : [["Outputs", d.outputLabels ?? []], ["Inputs", d.inputLabels ?? []]];
  return <div data-testid="bmd-size">
    <div className="cfg-note"><p>The size follows the device: {state.size.dests} destinations × {state.size.sources} sources, levels {state.levels.join(" ")}.{state.routerType === "atem" ? " Port numbers are given once per device id and kept, so a firmware update or new MADI card does not move existing ports." : ""}</p></div>
    <div className="port-tables">{rows.map(([h, xs]) => <table key={h} className="tokens"><thead><tr><th>#</th><th>{h}</th></tr></thead><tbody>{xs.map((n, i) => <tr key={i}><td className="mono">{i + 1}</td><td>{n}</td></tr>)}</tbody></table>)}</div>
  </div>;
}
