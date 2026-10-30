import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { AgGridReact } from "ag-grid-react";
import { themeQuartz, colorSchemeDark, ColDef } from "ag-grid-community";
import { api, token, setToken } from "./api";

const theme = themeQuartz.withPart(colorSchemeDark).withParams({ fontSize: 12, rowHeight: 26, headerHeight: 30, spacing: 4 });
type Target = { t: "p"; port: number } | { t: "v"; id: number };
type State = any;

export function App() {
  const [tok, setTok] = useState(token);
  if (!tok) return <Login onToken={(t) => { setToken(t); setTok(t); }} />;
  return <Main />;
}

function Login({ onToken }: { onToken: (t: string) => void }) {
  const [u, setU] = useState("admin"), [p, setP] = useState(""), [err, setErr] = useState("");
  return <form className="login" onSubmit={async (e) => { e.preventDefault(); try { onToken((await api("POST", "/api/login", { username: u, password: p })).token); } catch (x: any) { setErr(x.message); } }}>
    <h2>Surge Router</h2><input value={u} onChange={(e) => setU(e.target.value)} placeholder="user" />
    <input type="password" value={p} onChange={(e) => setP(e.target.value)} placeholder="password" autoFocus />
    <button className="primary">Sign in</button><div style={{ color: "#e74c3c" }}>{err}</div></form>;
}

function useLiveState() {
  const [state, setState] = useState<State | null>(null);
  const [alerts, setAlerts] = useState<{ severity: string; message: string; ts: number }[]>([]);
  useEffect(() => {
    let ws: WebSocket, closed = false;
    const open = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?token=${encodeURIComponent(token)}`);
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data);
        if (msg.type === "snapshot") setState(msg.state);
        else if (msg.event.type === "alert") setAlerts((a) => [{ ...msg.event, ts: Date.now() }, ...a].slice(0, 50));
      };
      ws.onclose = () => { if (!closed) setTimeout(open, 1000); };
    };
    open();
    return () => { closed = true; ws?.close(); };
  }, []);
  return { state, alerts, setAlerts };
}

function Main() {
  const { state, alerts, setAlerts } = useLiveState();
  const [tab, setTab] = useState<"grid" | "vs">("grid");
  const [levels, setLevels] = useState<number[]>([0]);
  const [destQ, setDestQ] = useState(""), [srcQ, setSrcQ] = useState("");
  const [preset, setPreset] = useState<{ dest: number; source: Target } | null>(null);
  const [msg, setMsg] = useState("");
  const destSearch = useRef<HTMLInputElement>(null);

  const take = useCallback(async () => {
    if (!preset) return;
    try {
      const r = await api("POST", "/api/take", { ...preset, levels, panel: "web" });
      setMsg(`TAKE ${r.routed.length} level(s)` + (r.held.length ? ` · held: ${r.held[0].reason}` : "") + (r.unresolved.length ? ` · unresolved: ${r.unresolved.length}` : ""));
      setPreset(null);
    } catch (e: any) { setMsg(e.message); }
  }, [preset, levels]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === "INPUT" && e.key !== "Escape") return;
      if (e.key === "Enter" && tab === "grid") { e.preventDefault(); take(); }
      if (e.key === "Escape") setPreset(null);
      if (e.key === "/") { e.preventDefault(); destSearch.current?.focus(); }
    };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [take, tab]);

  if (!state) return <div style={{ padding: 20 }}>Connecting…</div>;
  const toggleLevel = (i: number, e: React.MouseEvent) =>
    setLevels((ls) => (e.shiftKey || e.metaKey || e.ctrlKey ? (ls.includes(i) ? ls.filter((x) => x !== i) : [...ls, i].sort((a, b) => a - b)) : [i]));

  return <>
    <header>
      <h1>⚡ Surge Router</h1>
      <span className={`pill ${state.routerUp ? "up" : "down"}`}>Ultrix {state.routerUp ? "connected" : "offline"}</span>
      <span>{state.size.dests} dst × {state.size.sources} src · {state.levels.length} levels</span>
      <button className={tab === "grid" ? "on" : ""} onClick={() => setTab("grid")}>Crosspoint grid</button>
      <button className={tab === "vs" ? "on" : ""} onClick={() => setTab("vs")}>Virtual sources ({state.vsources.length})</button>
      <span style={{ flex: 1 }} />
      <label>External change policy <select value={state.policy} onChange={(e) => api("PUT", "/api/policy", { policy: e.target.value })}>
        <option value="flag">flag</option><option value="follow">follow</option><option value="reassert">reassert</option></select></label>
      <button onClick={() => { setToken(""); location.reload(); }}>Sign out</button>
    </header>
    {tab === "grid" ? <>
      <div className="bar">
        <span className="levels">Levels: {state.levels.map((n: string, i: number) => <button key={n} className={levels.includes(i) ? "on" : ""} onClick={(e) => toggleLevel(i, e)}>{n}</button>)}
          <button onClick={() => setLevels(state.levels.map((_: any, i: number) => i))}>All</button></span>
        <input ref={destSearch} placeholder="/ search destinations" value={destQ} onChange={(e) => setDestQ(e.target.value)} />
        <input placeholder="search sources" value={srcQ} onChange={(e) => setSrcQ(e.target.value)} />
        <span>Preset: <b>{preset ? `${state.names.dests[preset.dest]} ← ${srcName(state, preset.source)}` : "—"}</b></span>
        <button className="primary" disabled={!preset} onClick={take}>TAKE ⏎</button>
        <span style={{ color: "#aaa" }}>{msg}</span>
      </div>
      <main><div className="grid"><XGrid state={state} level={levels[0]} destQ={destQ} srcQ={srcQ} preset={preset} setPreset={setPreset} /></div>
        <Side state={state} alerts={alerts} clear={() => setAlerts([])} /></main>
    </> : <main><div className="grid"><VsEditor state={state} setMsg={setMsg} /></div><Side state={state} alerts={alerts} clear={() => setAlerts([])} /></main>}
  </>;
}

const srcName = (s: State, t: Target) => (t.t === "p" ? s.names.sources[t.port] : `VS:${s.vsources.find((v: any) => v.id === t.id)?.name}`);

function XGrid({ state, level, destQ, srcQ, preset, setPreset }: any) {
  const rows = useMemo(() => state.names.dests.map((name: string, d: number) => ({ d, name })).filter((r: any) => r.name.toLowerCase().includes(destQ.toLowerCase())), [state.names, destQ]);
  const cols = useMemo<ColDef[]>(() => {
    const q = srcQ.toLowerCase();
    const vs: ColDef[] = state.vsources.filter((v: any) => v.name.toLowerCase().includes(q)).map((v: any) => ({
      headerName: `VS ${v.name}`, colId: `v${v.id}`, width: 74, headerClass: "vs-h", sortable: false,
      cellRenderer: (p: any) => {
        const d = p.data.d, sub = state.subs[`${d}:${level}`] === v.id, isPre = preset?.dest === d && preset.source.t === "v" && preset.source.id === v.id;
        return <span className={`xp ${sub ? "on" : ""} ${isPre ? "preset" : ""}`} onClick={() => setPreset({ dest: d, source: { t: "v", id: v.id } })}>{sub ? "◆" : "·"}</span>;
      },
    }));
    const phys: ColDef[] = state.names.sources.map((n: string, s: number) => ({ n, s })).filter((x: any) => x.n.toLowerCase().includes(q)).map(({ n, s }: any) => ({
      headerName: n, colId: `p${s}`, width: 64, sortable: false,
      cellRenderer: (p: any) => {
        const d = p.data.d, on = state.tally[level][d] === s, isPre = preset?.dest === d && preset.source.t === "p" && preset.source.port === s;
        return <span className={`xp ${on ? "on" : ""} ${isPre ? "preset" : ""}`} onClick={() => setPreset({ dest: d, source: { t: "p", port: s } })}>{on ? "●" : "·"}</span>;
      },
    }));
    return [
      { headerName: "Destination", field: "name", pinned: "left", width: 110 },
      { headerName: `${state.levels[level]} source`, colId: "cur", pinned: "left", width: 190, cellRenderer: (p: any) => {
        const d = p.data.d, k = `${d}:${level}`, sub = state.subs[k], lock = state.locks[d];
        return <span>{state.names.sources[state.tally[level][d]] ?? "?"}
          {sub !== undefined && <span className="tag sub">↳ {state.vsources.find((v: any) => v.id === sub)?.name}</span>}
          {state.diverged.includes(k) && <span className="tag div">diverged</span>}
          {state.pending.includes(k) && <span className="tag pend">pending</span>}
          {lock && <span className="tag lock">{lock.mode === "lock" ? "LOCK" : "PROT"}</span>}</span>;
      } },
      { headerName: "", colId: "lk", pinned: "left", width: 56, cellRenderer: (p: any) => {
        const d = p.data.d, lock = state.locks[d], next = !lock ? "protect" : lock.mode === "protect" ? "lock" : null;
        return <button style={{ padding: "0 6px", fontSize: 10 }} title="cycle: none → protect → lock" onClick={() => api("PUT", `/api/locks/${d}`, { mode: next }).catch((e) => alert(e.message))}>{lock ? lock.mode[0].toUpperCase() : "–"}</button>;
      } },
      ...vs, ...phys,
    ];
  }, [state, level, srcQ, preset]);
  return <AgGridReact theme={theme} rowData={rows} columnDefs={cols} getRowId={(p) => String(p.data.d)} suppressColumnVirtualisation={false} />;
}

function VsEditor({ state, setMsg }: any) {
  const [name, setName] = useState("");
  const subCount = (id: number) => Object.values(state.subs).filter((v) => v === id).length;
  const fmt = (t: Target | undefined) => (!t ? "" : t.t === "p" ? String(t.port + 1) : "@" + state.vsources.find((v: any) => v.id === t.id)?.name);
  const parse = (s: string): Target | null => {
    s = s.trim(); if (!s) return null;
    if (s.startsWith("@")) { const v = state.vsources.find((x: any) => x.name === s.slice(1)); if (!v) throw new Error("unknown virtual source " + s); return { t: "v", id: v.id }; }
    const n = state.names.sources.indexOf(s); if (n >= 0) return { t: "p", port: n };
    const port = parseInt(s, 10) - 1; if (isNaN(port)) throw new Error("enter a source number, name, or @VirtualSource"); return { t: "p", port };
  };
  const rows = state.vsources.map((v: any) => ({ ...v, subs: subCount(v.id) }));
  const cols: ColDef[] = [
    { headerName: "Virtual source", field: "name", pinned: "left", width: 150, editable: true },
    { headerName: "Subs", field: "subs", pinned: "left", width: 64 },
    ...state.levels.map((n: string, l: number) => ({ headerName: n, colId: `l${l}`, width: 70, editable: true, valueGetter: (p: any) => fmt(p.data.levels[l]) })),
    { headerName: "", colId: "del", width: 70, cellRenderer: (p: any) => <button style={{ padding: "0 6px", fontSize: 10 }} onClick={() => api("DELETE", `/api/vsources/${p.data.id}`).catch((e) => setMsg(e.message))}>delete</button> },
  ];
  return <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
    <div className="bar"><input placeholder="new virtual source name" value={name} onChange={(e) => setName(e.target.value)} />
      <button onClick={async () => { try { await api("POST", "/api/vsources", { name }); setName(""); } catch (e: any) { setMsg(e.message); } }}>Add</button>
      <span style={{ color: "#aaa" }}>Edit a cell to repoint: source number (1-based), source name, or @OtherVS. Subscribed destinations follow; locked ones are reported as held.</span></div>
    <div style={{ flex: 1 }}><AgGridReact theme={theme} rowData={rows} columnDefs={cols} getRowId={(p) => String(p.data.id)}
      onCellValueChanged={async (e) => {
        try {
          if (e.colDef.field === "name") await api("PATCH", `/api/vsources/${e.data.id}`, { name: e.newValue });
          else { const l = +e.column.getColId().slice(1); const r = await api("PUT", `/api/vsources/${e.data.id}/levels/${l}`, { target: parse(String(e.newValue ?? "")) });
            setMsg(`repoint: ${r.rerouted.length} rerouted, ${r.held.length} held`); }
        } catch (x: any) { setMsg(x.message); alert(x.message); }
      }} /></div></div>;
}

function Side({ state, alerts, clear }: any) {
  const div: string[] = state.diverged;
  return <aside>
    <h3>Diverged subscriptions ({div.length})</h3>
    {div.map((k) => { const [d, l] = k.split(":").map(Number); return <div key={k} className="alert">
      {state.names.dests[d]} {state.levels[l]}: now {state.names.sources[state.tally[l][d]]}, wants {state.vsources.find((v: any) => v.id === state.subs[k])?.name}
      <div><button onClick={() => api("POST", `/api/divergence/${d}/${l}`, { action: "reassert" })}>Reassert</button> <button onClick={() => api("POST", `/api/divergence/${d}/${l}`, { action: "release" })}>Release</button></div></div>; })}
    <h3>Alerts <button style={{ fontSize: 10, padding: "0 6px" }} onClick={clear}>clear</button></h3>
    {alerts.map((a: any, i: number) => <div key={i} className={`alert ${a.severity}`}>{new Date(a.ts).toLocaleTimeString()} {a.message}</div>)}
  </aside>;
}
