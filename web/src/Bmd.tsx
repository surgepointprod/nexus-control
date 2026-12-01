// Blackmagic Videohub + ATEM pages: device configuration, Videohub routing (list / XY matrix / labels), ATEM switcher,
// aux, multiviewer, Fairlight audio routing (live) and the ATEM Software Control XML editor.
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";

type Msg = (m: { text: string; error?: boolean }) => void;
const PAIRS = ["1/2", "3/4", "5/6", "7/8", "9/10", "11/12", "13/14", "15/16"];
const ago = (t: number | null) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 1000))} s ago` : "never");
const devs = (state: any, kind: string): any[] => (state.bmd ?? []).filter((d: any) => d.kind === kind);

export function bmdPill(d: any) {
  if (!d.enabled) return <span className="pill down" data-testid={`bmd-status-${d.name}`}>disabled</span>;
  const s = d.status; if (!s) return <span className="pill idle" data-testid={`bmd-status-${d.name}`}>starting</span>;
  const live = d.kind === "videohub" ? s.connected && s.synced : s.connected;
  const present = d.videohub?.present;
  const label = live ? "connected" : s.connected && present === "false" ? "no Videohub attached" : s.connected && present === "needs_update" ? "needs firmware update" : s.connected ? "syncing" : s.error ? "offline" : "connecting";
  const where = d.simulator ? "built-in simulator" : `${d.host}:${d.port}`;
  return <span className={`pill ${live ? "up" : s.error ? "down" : "idle"}`} data-testid={`bmd-status-${d.name}`} title={`${where}${s.error ? ` · ${s.error}` : ""}${s.connectedAt ? ` · connected ${ago(s.connectedAt)}` : ""}${s.reconnects ? ` · ${s.reconnects} reconnects` : ""}`}>{label}</span>;
}
const modelOf = (d: any) => d.kind === "videohub" ? (d.videohub ? `${d.videohub.model} · ${d.videohub.inputs}×${d.videohub.outputs}` : "") : (d.atem ? d.atem.model : "");

/** Device picker shown on the Videohub / ATEM pages when there is more than one. */
function useDevice(state: any, kind: string) {
  const list = devs(state, kind);
  const key = `bmd.sel.${kind}`;
  const [sel, setSelRaw] = useState<number | null>(() => { try { return Number(localStorage.getItem(key)) || null; } catch { return null; } });
  const setSel = (id: number) => { setSelRaw(id); try { localStorage.setItem(key, String(id)); } catch { /* private mode */ } };
  const d = list.find((x) => x.id === sel) ?? list[0];
  const picker = list.length > 1 ? <span className="seg">{list.map((x) => <button key={x.id} className={x.id === d?.id ? "on" : ""} data-testid={`bmd-pick-${x.name}`} onClick={() => setSel(x.id)}>{x.name}</button>)}</span> : null;
  return { d, picker, list };
}

// ---------------------------------------------------------------- configuration
const blank = (kind: string) => ({ kind, name: "", host: "", port: kind === "videohub" ? 9990 : 9910, enabled: true, simulator: false });
export function BmdDevicesPage({ state, setMsg }: { state: any; setMsg: Msg }) {
  const [edit, setEdit] = useState<any>(null);
  const list: any[] = state.bmd ?? [];
  const F = (k: string, v: any) => setEdit({ ...edit, [k]: v });
  const save = async () => {
    try {
      const body = { name: edit.name, host: edit.host, port: edit.port, enabled: edit.enabled, simulator: edit.simulator, kind: edit.kind };
      const r = edit.id ? await api("PUT", `/api/bmd/devices/${edit.id}`, body) : await api("POST", "/api/bmd/devices", body);
      setEdit(null); setMsg({ text: `${r.name} saved` });
    } catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  return <div className="tsl-page" data-testid="bmd-page">
    <table className="tokens" data-testid="bmd-table"><thead><tr><th>Name</th><th>Type</th><th>IP</th><th>Port</th><th>Status</th><th>Model</th><th></th></tr></thead>
      <tbody>{list.length ? list.map((d) => <tr key={d.id} className={edit?.id === d.id ? "on" : ""} data-testid={`bmd-row-${d.name}`}>
        <td>{d.name}</td><td>{d.kind === "videohub" ? "Videohub" : "ATEM"}</td><td className="mono">{d.simulator ? "simulator" : d.host}</td><td className="mono">{d.simulator ? "" : d.port}</td>
        <td>{bmdPill(d)}</td><td className="muted">{modelOf(d)}</td>
        <td><button data-testid={`bmd-edit-${d.name}`} onClick={() => setEdit({ ...d })}>Edit</button> <button title="close and reopen the connection" onClick={() => api("POST", `/api/bmd/devices/${d.id}/reconnect`).catch((e) => setMsg({ text: e.message, error: true }))}>Reconnect</button> <button data-testid={`bmd-del-${d.name}`} title="delete" onClick={async () => { if (!confirm(`Delete ${d.name}?`)) return; await api("DELETE", `/api/bmd/devices/${d.id}`).catch((e) => setMsg({ text: e.message, error: true })); if (edit?.id === d.id) setEdit(null); }}>Delete</button></td>
      </tr>) : <tr><td colSpan={7} className="muted">No Blackmagic devices.</td></tr>}</tbody></table>
    <p><button className="primary" data-testid="bmd-add-videohub" onClick={() => setEdit(blank("videohub"))}>Add Videohub</button> <button className="primary" data-testid="bmd-add-atem" onClick={() => setEdit(blank("atem"))}>Add ATEM</button></p>
    {edit && <div className="tsl-edit" data-testid="bmd-editor">
      <div className="tsl-actions"><button className="primary" data-testid="bmd-save" onClick={save}>Save</button> <button onClick={() => setEdit(null)}>Close</button> <span className="muted">{edit.id ? `Editing ${edit.name}` : edit.kind === "videohub" ? "New Videohub" : "New ATEM"}</span></div>
      <div className="cfg-size">
        <label>Name<input data-testid="bmd-name" value={edit.name} onChange={(e) => F("name", e.target.value)} style={{ width: 200 }} /></label>
        <label title={edit.kind === "videohub" ? "Videohub (or Videohub Server) IP address" : "ATEM switcher IP address (the one ATEM Software Control connects to)"}>IP address<input data-testid="bmd-host" value={edit.host} disabled={edit.simulator} placeholder={edit.kind === "videohub" ? "192.168.10.50" : "192.168.10.240"} onChange={(e) => F("host", e.target.value)} style={{ width: 160 }} /></label>
        <label title={edit.kind === "videohub" ? "Videohub Ethernet Protocol, TCP 9990" : "ATEM control protocol, UDP 9910"}>Port<input type="number" data-testid="bmd-port" value={edit.port} disabled={edit.simulator} onChange={(e) => F("port", e.target.value === "" ? "" : +e.target.value)} /></label>
        <label className="toggle"><input type="checkbox" data-testid="bmd-enabled" checked={edit.enabled} onChange={(e) => F("enabled", e.target.checked)} /> Enabled</label>
        <label className="toggle" title={edit.kind === "videohub" ? "40×40 Videohub simulator inside Nexus Control" : "2 M/E Constellation HD-like simulator inside Nexus Control (not a protocol emulator)"}><input type="checkbox" data-testid="bmd-sim" checked={edit.simulator} onChange={(e) => F("simulator", e.target.checked)} /> Use built-in simulator</label>
      </div>
    </div>}
  </div>;
}

// ---------------------------------------------------------------- Videohub
export function VideohubPage({ state, setMsg, direct }: { state: any; setMsg: Msg; direct: boolean }) {
  const { d, picker } = useDevice(state, "videohub");
  const [view, setView] = useState<"list" | "matrix" | "labels">(() => (localStorage.getItem("vh.view") as any) || "list");
  const [q, setQ] = useState("");
  const [queue, setQueue] = useState(new Map<number, number>());
  const setV = (v: any) => { setView(v); try { localStorage.setItem("vh.view", v); } catch { /* */ } };
  useEffect(() => setQueue(new Map()), [d?.id, direct]);
  if (!d) return <div className="cfg-note" style={{ padding: 20 }} data-testid="vh-empty">No Videohub configured. Add one under <b>Configuration → Blackmagic devices</b>.</div>;
  const vh = d.videohub;
  const head = <div className="bmd-head">{picker}<b>{d.name}</b> {bmdPill(d)} <span className="muted">{modelOf(d)}</span></div>;
  if (!vh) return <div className="tsl-page">{head}<div className="cfg-note">{d.enabled ? (d.status?.error ? `Not connected: ${d.status.error}` : "Connecting…") : "Disabled."}</div></div>;
  const ins: string[] = vh.inputLabels, outs: string[] = vh.outputLabels;
  const route = async (xs: { output: number; input: number }[]) => {
    try { await api("POST", `/api/bmd/videohub/${d.id}/route`, { routes: xs }); setMsg({ text: xs.length === 1 ? `${outs[xs[0].output]} ← ${ins[xs[0].input]}` : `${xs.length} routes taken` }); }
    catch (e: any) { setMsg({ text: e.message, error: true }); }
  };
  const pick = (o: number, i: number) => {
    if (vh.locks[o] === "L") { setMsg({ text: `${outs[o]} is locked by another panel`, error: true }); return; }
    if (direct) route([{ output: o, input: i }]);
    else setQueue((m) => { const n = new Map(m); if (vh.routing[o] === i || n.get(o) === i) n.delete(o); else n.set(o, i); return n; });
  };
  const take = async () => { const xs = [...queue].map(([output, input]) => ({ output, input })); setQueue(new Map()); await route(xs); };
  const lock = (o: number) => {
    const l = vh.locks[o]; const mode = l === "O" ? "unlock" : l === "L" ? "force" : "lock";
    if (mode === "force" && !confirm(`${outs[o]} is locked by another panel. Force unlock?`)) return;
    api("PUT", `/api/bmd/videohub/${d.id}/lock`, { output: o, mode }).catch((e) => setMsg({ text: e.message, error: true }));
  };
  const label = (kind: "input" | "output", index: number, text: string) => api("PUT", `/api/bmd/videohub/${d.id}/label`, { kind, index, label: text }).catch((e) => setMsg({ text: e.message, error: true }));
  const rows = outs.map((l, o) => ({ o, l })).filter((r) => !q || r.l.toLowerCase().includes(q.toLowerCase()) || String(r.o + 1) === q);
  const lockTitle = (l: string) => l === "O" ? "locked by Nexus Control (click to unlock)" : l === "L" ? "locked by another panel (click to force unlock)" : "unlocked (click to lock)";
  return <div className="tsl-page vh-page" data-testid="vh-page">
    {head}
    <div className="bmd-tools">
      <span className="seg"><button className={view === "list" ? "on" : ""} data-testid="vh-view-list" onClick={() => setV("list")}>List</button><button className={view === "matrix" ? "on" : ""} data-testid="vh-view-matrix" onClick={() => setV("matrix")}>Matrix</button><button className={view === "labels" ? "on" : ""} data-testid="vh-view-labels" onClick={() => setV("labels")}>Labels</button></span>
      {view !== "labels" && <input placeholder="filter outputs" value={q} onChange={(e) => setQ(e.target.value)} />}
      {view !== "labels" && !direct && <><button className="primary" data-testid="vh-take" disabled={!queue.size} onClick={take}>TAKE {queue.size || ""}</button><button disabled={!queue.size} onClick={() => setQueue(new Map())}>Clear</button></>}
      {view !== "labels" && direct && <span className="direct-badge">DIRECT ROUTING</span>}
    </div>
    {view === "list" && <table className="tokens vh-list" data-testid="vh-list"><thead><tr><th>Out</th><th>Destination</th><th>Source</th><th>Lock</th></tr></thead><tbody>
      {rows.map(({ o, l }) => { const qd = queue.get(o); const cur = qd ?? vh.routing[o];
        return <tr key={o} className={qd !== undefined ? "queued" : ""} data-testid={`vh-row-${o + 1}`}>
          <td className="mono">{o + 1}</td><td>{l}</td>
          <td><select data-testid={`vh-src-${o + 1}`} value={cur ?? ""} disabled={vh.locks[o] === "L"} onChange={(e) => pick(o, +e.target.value)}>{ins.map((n, i) => <option key={i} value={i}>{i + 1} · {n}</option>)}</select>{qd !== undefined && <span className="muted"> now {ins[vh.routing[o]] ?? "—"}</span>}</td>
          <td><button className={`lockbtn lk-${vh.locks[o]}`} title={lockTitle(vh.locks[o])} data-testid={`vh-lock-${o + 1}`} onClick={() => lock(o)}>{vh.locks[o] === "O" ? "Locked" : vh.locks[o] === "L" ? "Locked (other)" : "–"}</button></td></tr>; })}
    </tbody></table>}
    {view === "matrix" && <div className="xy-wrap" data-testid="vh-matrix"><table className="xy"><thead><tr><th className="corner">Out \ In</th>{ins.map((n, i) => <th key={i} className="xin" title={`${i + 1} · ${n}`}><span>{n}</span></th>)}</tr></thead><tbody>
      {rows.map(({ o, l }) => <tr key={o}><th className="xout" title={`${o + 1} · ${l}${vh.locks[o] !== "U" ? ` · ${lockTitle(vh.locks[o])}` : ""}`}>{o + 1} {l}{vh.locks[o] !== "U" && <i className="lk"> L</i>}</th>
        {ins.map((_, i) => { const on = vh.routing[o] === i, qd = queue.get(o) === i;
          return <td key={i} data-testid={`xy-${o + 1}-${i + 1}`} className={`${on ? "on" : ""} ${qd ? "queued" : ""} ${vh.locks[o] === "L" ? "locked" : ""}`} title={`${l} ← ${ins[i]}`} onClick={() => pick(o, i)}>{on ? <i className="dot" /> : qd ? <i className="dot q" /> : null}</td>; })}</tr>)}
    </tbody></table></div>}
    {view === "labels" && <div className="vh-labels" data-testid="vh-labels">
      {(["input", "output"] as const).map((k) => <div key={k}><h4>{k === "input" ? `Inputs (${ins.length})` : `Outputs (${outs.length})`}</h4><table className="tokens"><tbody>
        {(k === "input" ? ins : outs).map((n, i) => <tr key={i}><td className="mono">{i + 1}</td><td><LabelInput value={n} testId={`vh-label-${k}-${i + 1}`} onSave={(t) => label(k, i, t)} /></td></tr>)}</tbody></table></div>)}
    </div>}
  </div>;
}
function LabelInput({ value, onSave, testId }: { value: string; onSave: (t: string) => void; testId?: string }) {
  const [v, setV] = useState(value); const [focus, setFocus] = useState(false);
  useEffect(() => { if (!focus) setV(value); }, [value, focus]);
  return <input data-testid={testId} value={v} onChange={(e) => setV(e.target.value)} onFocus={() => setFocus(true)} onBlur={() => { setFocus(false); if (v !== value) onSave(v); }} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { setV(value); setTimeout(() => (e.target as HTMLInputElement).blur()); } }} style={{ width: 220 }} />;
}

// ---------------------------------------------------------------- ATEM
type AtemTab = "switcher" | "aux" | "audio" | "xml";
export function AtemPage({ state, setMsg, direct }: { state: any; setMsg: Msg; direct: boolean }) {
  const { d, picker } = useDevice(state, "atem");
  const [tab, setTabRaw] = useState<AtemTab>(() => (localStorage.getItem("atem.tab") as AtemTab) || "switcher");
  const setTab = (t: AtemTab) => { setTabRaw(t); try { localStorage.setItem("atem.tab", t); } catch { /* */ } };
  const a = d?.atem;
  const T = (id: AtemTab, l: string) => <button className={tab === id ? "on" : ""} data-testid={`atem-tab-${id}`} onClick={() => setTab(id)}>{l}</button>;
  const head = d ? <div className="bmd-head">{picker}<b>{d.name}</b> {bmdPill(d)} <span className="muted">{a ? a.model : ""}</span></div> : null;
  const act = (path: string, body: any, ok?: string) => api("POST", `/api/bmd/atem/${d.id}/${path}`, body).then(() => ok && setMsg({ text: ok })).catch((e) => setMsg({ text: e.message, error: true }));
  return <div className="tsl-page atem-page" data-testid="atem-page">
    {head}
    <div className="bmd-tools"><span className="seg">{T("switcher", "Switcher")}{T("aux", "Aux & multiview")}{T("audio", "Audio routing")}{T("xml", "XML file")}</span>
      {d && a && <button title="Save the switcher's current settings as its startup state (ATEM Software Control: Save Startup State)" onClick={() => confirm(`Save the current state of ${d.name} as its startup state?`) && act("save-startup", {}, "startup state saved")}>Save startup state</button>}</div>
    {tab === "xml" ? <AtemXml live={a} setMsg={setMsg} />
      : !d ? <div className="cfg-note" data-testid="atem-empty">No ATEM configured. Add one under <b>Configuration → Blackmagic devices</b>.</div>
      : !a ? <div className="cfg-note">{d.enabled ? (d.status?.error ? `Not connected: ${d.status.error}` : `Connecting to ${d.simulator ? "the simulator" : `${d.host}:${d.port}`}…`) : "Disabled."}</div>
      : tab === "switcher" ? <AtemSwitcher a={a} act={act} />
      : tab === "aux" ? <AtemAux a={a} act={act} />
      : <AtemAudio d={d} a={a} act={act} setMsg={setMsg} direct={direct} />}
  </div>;
}
const inName = (a: any, id: number) => a.inputs.find((i: any) => i.id === id)?.long ?? (id === -1 ? "—" : `#${id}`);
function AtemSwitcher({ a, act }: any) {
  return <div data-testid="atem-switcher">{a.mes.map((m: any) => {
    const srcs = a.inputs.filter((i: any) => i.me & (1 << m.index));
    const row = (kind: "program" | "preview", cur: number) => <div className={`busrow ${kind}`}><span className="buslbl">{kind === "program" ? "Program" : "Preview"}</span>
      {srcs.map((i: any) => <button key={i.id} title={i.long} data-testid={`atem-${kind}-${m.index + 1}-${i.short}`} className={cur === i.id ? `on ${kind}` : ""} onClick={() => act(kind, { me: m.index, input: i.id })}>{i.short}</button>)}</div>;
    return <div key={m.index} className="me" data-testid={`atem-me-${m.index + 1}`}><h4>M/E {m.index + 1} <span className="muted">PGM {inName(a, m.program)} · PVW {inName(a, m.preview)}{m.inTransition ? " · in transition" : ""}</span></h4>
      {row("program", m.program)}{row("preview", m.preview)}
      <div className="busrow"><span className="buslbl" /><button className="primary" data-testid={`atem-cut-${m.index + 1}`} onClick={() => act("cut", { me: m.index })}>CUT</button><button data-testid={`atem-auto-${m.index + 1}`} onClick={() => act("auto", { me: m.index })}>AUTO</button></div></div>;
  })}</div>;
}
function AtemAux({ a, act }: any) {
  const auxSrc = a.inputs.filter((i: any) => i.aux), mvSrc = a.inputs.filter((i: any) => i.mv);
  return <div className="atem-aux" data-testid="atem-aux">
    <div><h4>Aux outputs ({a.auxes.length})</h4><table className="tokens"><tbody>{a.auxes.map((x: any) => <tr key={x.index}><td>Aux {x.index + 1}</td>
      <td><select data-testid={`atem-aux-${x.index + 1}`} value={x.source} onChange={(e) => act("aux", { aux: x.index, input: +e.target.value })}>{!auxSrc.some((i: any) => i.id === x.source) && <option value={x.source}>{inName(a, x.source)}</option>}{auxSrc.map((i: any) => <option key={i.id} value={i.id}>{i.long}</option>)}</select></td></tr>)}</tbody></table></div>
    {a.multiviewers.map((mv: any) => <div key={mv.index}><h4>Multiviewer {mv.index + 1}</h4><div className="mvgrid" data-testid={`atem-mv-${mv.index + 1}`}>{mv.windows.map((w: any) => <label key={w.index}><span className="muted">{w.index + 1}</span>
      <select data-testid={`atem-mv-${mv.index + 1}-${w.index + 1}`} value={w.source} onChange={(e) => act("multiview", { mv: mv.index, window: w.index, input: +e.target.value })}>{!mvSrc.some((i: any) => i.id === w.source) && <option value={w.source}>{inName(a, w.source)}</option>}{mvSrc.map((i: any) => <option key={i.id} value={i.id}>{i.long}</option>)}</select></label>)}</div></div>)}
  </div>;
}
function AtemAudio({ d, a, act, setMsg, direct }: any) {
  const [queue, setQueue] = useState(new Map<number, number>());
  const [q, setQ] = useState(""); const [pname, setPname] = useState("");
  useEffect(() => setQueue(new Map()), [d.id, direct]);
  const audio = a.audio;
  const outs = useMemo(() => {
    if (!audio) return [];
    const m = new Map<number, { outputId: number; name: string; pairs: any[] }>();
    for (const o of audio.outputs) { const g = m.get(o.outputId) ?? { outputId: o.outputId, name: o.name, pairs: [] as any[] }; if (o.pair === 0) g.name = o.name; g.pairs.push(o); m.set(o.outputId, g); }
    return [...m.values()];
  }, [audio]);
  if (!audio) return <div className="cfg-note" data-testid="atem-audio-none">{a.model} does not report audio routing. Live audio routing needs an ATEM Constellation (HD, 4K or 8K) or Television Studio HD8 / 4K8 class switcher on current firmware.</div>;
  const srcName = (id: number) => { const s = audio.sources.find((x: any) => x.id === id); return s ? `${s.name}${s.sourceId === 0 ? "" : ` ${s.pairName}`}` : `#${id}`; };
  const pairsUsed = [...new Set(audio.outputs.map((o: any) => o.pair))].sort((x: any, y: any) => x - y) as number[];
  const pick = (out: number, src: number, cur: number) => {
    if (direct) act("audio-route", { output: out, source: src }, `${audio.outputs.find((o: any) => o.id === out)?.name} ← ${srcName(src)}`);
    else setQueue((m) => { const n = new Map(m); if (src === cur) n.delete(out); else n.set(out, src); return n; });
  };
  const take = async () => { const routes = [...queue].map(([output, source]) => ({ output, source })); setQueue(new Map()); await act("audio-route", { routes }, `${routes.length} audio route${routes.length === 1 ? "" : "s"} taken`); };
  const rows = outs.filter((g) => !q || g.name.toLowerCase().includes(q.toLowerCase()));
  return <div data-testid="atem-audio">
    <div className="bmd-tools">
      <input placeholder="filter outputs" value={q} onChange={(e) => setQ(e.target.value)} />
      {!direct ? <><button className="primary" data-testid="audio-take" disabled={!queue.size} onClick={take}>TAKE {queue.size || ""}</button><button disabled={!queue.size} onClick={() => setQueue(new Map())}>Clear</button></> : <span className="direct-badge">DIRECT ROUTING</span>}
      <span className="sep" />
      <input placeholder="preset name" value={pname} data-testid="audio-preset-name" onChange={(e) => setPname(e.target.value)} style={{ width: 140 }} />
      <button data-testid="audio-preset-save" title="Store the switcher's current audio routing in Nexus Control" disabled={!pname.trim()} onClick={() => api("POST", `/api/bmd/atem/${d.id}/audio-presets`, { name: pname }).then(() => { setMsg({ text: `preset ${pname} stored` }); setPname(""); }).catch((e) => setMsg({ text: e.message, error: true }))}>Store preset</button>
      {(d.presets ?? []).map((p: any) => <span key={p.id} className="preset-chip"><button data-testid={`audio-preset-recall-${p.name}`} title={`Recall ${p.name} (${p.count} outputs)`} onClick={() => api("POST", `/api/bmd/audio-presets/${p.id}/recall`).then((r) => setMsg({ text: `${p.name}: ${r.changed} route${r.changed === 1 ? "" : "s"} changed` })).catch((e) => setMsg({ text: e.message, error: true }))}>{p.name}</button><button title={`Delete ${p.name}`} onClick={() => confirm(`Delete preset ${p.name}?`) && api("DELETE", `/api/bmd/audio-presets/${p.id}`).catch((e) => setMsg({ text: e.message, error: true }))}>×</button></span>)}
    </div>
    <div className="xy-wrap"><table className="tokens audio-grid" data-testid="audio-grid"><thead><tr><th>Output</th>{pairsUsed.map((p) => <th key={p}>Ch {PAIRS[p] ?? p}</th>)}</tr></thead><tbody>
      {rows.map((g) => <tr key={g.outputId} data-testid={`audio-row-${g.name}`}><td title={`audio output id ${g.outputId}`}>{g.name}</td>
        {pairsUsed.map((p) => { const o = g.pairs.find((x: any) => x.pair === p); if (!o) return <td key={p} className="muted" />;
          const qd = queue.get(o.id); const cur = qd ?? o.source;
          return <td key={p} className={qd !== undefined ? "queued" : ""}><select data-testid={`audio-${g.name}-${PAIRS[p]}`} value={cur} title={`${g.name} ch ${PAIRS[p]} ← ${srcName(cur)}${qd !== undefined ? ` (now ${srcName(o.source)})` : ""}`} onChange={(e) => pick(o.id, +e.target.value, o.source)}>
            {!audio.sources.some((s: any) => s.id === cur) && <option value={cur}>#{cur}</option>}
            {audio.sources.map((s: any) => <option key={s.id} value={s.id}>{s.sourceId === 0 ? s.name : `${s.name} ${s.pairName}`}</option>)}</select></td>; })}</tr>)}
    </tbody></table></div>
  </div>;
}

// ---------------------------------------------------------------- ATEM XML
function saveFile(name: string, text: string) { const el = document.createElement("a"); el.href = URL.createObjectURL(new Blob([text], { type: "application/xml" })); el.download = name; el.click(); }
function AtemXml({ live, setMsg }: { live: any; setMsg: Msg }) {
  const [file, setFile] = useState<{ name: string; xml: string } | null>(null);
  const [sum, setSum] = useState<any>(null);
  const [sec, setSec] = useState(0);
  const [edits, setEdits] = useState(new Map<string, string>());
  const [pathQ, setPathQ] = useState("");
  const inp = useRef<HTMLInputElement>(null);
  const parse = async (xml: string, path?: string) => { const s = await api("POST", "/api/bmd/atem-xml/parse", { xml, path }); setSum(s); setSec(0); setEdits(new Map()); return s; };
  const load = async (f: File) => {
    try { const xml = await f.text(); setFile({ name: f.name, xml }); const s = await parse(xml); setMsg({ text: `${f.name}: ${s.elements} elements, ${s.sections.length ? `${s.sections.length} audio routing section${s.sections.length > 1 ? "s" : ""} found` : "no audio routing section found"}`, error: !s.sections.length }); }
    catch (e: any) { setSum(null); setMsg({ text: `${f.name}: ${e.message}`, error: true }); }
  };
  const s = sum?.sections?.[sec];
  const edited = async () => {
    const list = [...edits].map(([k, value]) => { const [el, attr] = k.split("|"); const row = s.rows.find((r: any) => r.el === +el); return { el: +el, attr, value, tag: row?.tag }; });
    return api("POST", "/api/bmd/atem-xml/apply", { xml: file!.xml, edits: list });
  };
  // live ATEM ids (source/output << 16 | pair) shown next to matching numbers in the file, when connected
  const liveName = (v: string) => {
    if (!live?.audio || !/^\d+$/.test(v)) return null; const n = +v;
    // source and output ids share one number space (e.g. 2001 = media player 1 source and aux 1 output), so show every match
    const so = live.audio.sources.find((x: any) => x.id === n), o = live.audio.outputs.find((x: any) => x.id === n);
    const hits = [so && `source ${so.name} ${so.pairName}`, o && `output ${o.name} ch ${o.pairName}`].filter(Boolean);
    return hits.length ? hits.join(" | ") : null;
  };
  const paths = (sum?.paths ?? []).filter((p: any) => !pathQ || p.path.toLowerCase().includes(pathQ.toLowerCase())).slice(0, 200);
  return <div data-testid="atem-xml">
    <div className="bmd-tools">
      <button className="primary" data-testid="xml-open" onClick={() => inp.current?.click()}>Open ATEM XML…</button>
      <input ref={inp} type="file" accept=".xml,application/xml,text/xml" style={{ display: "none" }} data-testid="xml-file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) load(f); }} />
      {file && <span className="muted mono">{file.name} · {(file.xml.length / 1024).toFixed(0)} KB{sum?.product ? ` · ${sum.product}` : ""}</span>}
      {s && <><button data-testid="xml-download" disabled={!edits.size} title="The whole file with your edits; everything else is unchanged" onClick={async () => { try { const r = await edited(); saveFile(file!.name.replace(/\.xml$/i, "") + "-edited.xml", r.xml); setMsg({ text: `${r.changed} value${r.changed === 1 ? "" : "s"} changed · load it with ATEM Software Control → File → Restore` }); } catch (e: any) { setMsg({ text: e.message, error: true }); } }}>Download edited XML</button>
        <button data-testid="xml-extract" title="Only this section inside its parent elements, e.g. to restore while recording a macro. Test on a non-show switcher first." onClick={async () => { try { const full = edits.size ? (await edited()).xml : file!.xml; const s2 = edits.size ? await api("POST", "/api/bmd/atem-xml/parse", { xml: full, path: s.path }) : null; const el = s2 ? s2.sections[sec]?.el ?? s.el : s.el; const r = await api("POST", "/api/bmd/atem-xml/extract", { xml: full, elements: [el] }); saveFile(file!.name.replace(/\.xml$/i, "") + "-audio-routing.xml", r.xml); } catch (e: any) { setMsg({ text: e.message, error: true }); } }}>Download section only</button>
        <button disabled={!edits.size} onClick={() => setEdits(new Map())}>Revert</button></>}
    </div>
    {sum && <div className="bmd-tools">
      {sum.sections.length > 1 && <span className="seg">{sum.sections.map((x: any, i: number) => <button key={i} className={i === sec ? "on" : ""} onClick={() => setSec(i)} title={x.path}>{x.tag}</button>)}</span>}
      <label className="toggle" title="Pick the section by element path if the audio routing was not detected (or a different one was)">Section <input list="xml-paths" placeholder="element path" value={pathQ} data-testid="xml-path" onChange={(e) => setPathQ(e.target.value)} style={{ width: 360 }} />
        <datalist id="xml-paths">{paths.map((p: any) => <option key={p.path} value={p.path}>{p.count}</option>)}</datalist></label>
      <button data-testid="xml-path-use" disabled={!pathQ} onClick={() => parse(file!.xml, pathQ).catch((e) => setMsg({ text: e.message, error: true }))}>Show</button>
      {sum.candidates.length > 0 && pathQ && <button onClick={() => { setPathQ(""); parse(file!.xml); }}>Auto-detect</button>}
    </div>}
    {sum && !s && <div className="cfg-note" data-testid="xml-none">No audio routing section found{sum.product ? ` in this ${sum.product} file` : ""}. Pick an element path above.</div>}
    {s && <div className="xy-wrap"><table className="tokens xml-grid" data-testid="xml-grid"><thead><tr><th className="muted">{s.path}</th>{s.columns.map((c: string) => <th key={c}>{c}</th>)}</tr></thead><tbody>
      {s.rows.map((r: any) => <tr key={r.el}><td className="muted mono">{r.path}</td>{s.columns.map((c: string) => {
        if (r.attrs[c] === undefined) return <td key={c} />;
        const k = `${r.el}|${c}`, v = edits.get(k) ?? r.attrs[c], ln = liveName(v);
        return <td key={c} className={edits.has(k) ? "queued" : ""}><input value={v} data-testid={`xml-${r.el}-${c}`} title={ln ? `live ATEM: ${ln}` : r.attrs[c]} onChange={(e) => setEdits((m) => { const n = new Map(m); if (e.target.value === r.attrs[c]) n.delete(k); else n.set(k, e.target.value); return n; })} style={{ width: Math.min(260, Math.max(60, v.length * 8 + 16)) }} />{ln && <span className="xml-live">{ln}</span>}</td>;
      })}</tr>)}
    </tbody></table></div>}
  </div>;
}
