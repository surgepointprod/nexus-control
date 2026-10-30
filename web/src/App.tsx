import { useEffect, useMemo, useState, useCallback } from "react";
import { api, token, setToken } from "./api";
import { SpreadGrid, CellView, GridCol, ck } from "./SpreadGrid";
import { Col, Entry, planTakes, resolveName, Target } from "./routing";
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

/** cell errors that clear themselves */
function useFlash() {
  const [errors, setErrors] = useState(new Map<string, string>());
  const flash = useCallback((m: Map<string, string>) => {
    setErrors(m); setTimeout(() => setErrors((cur) => (cur === m ? new Map() : cur)), 8000);
  }, []);
  return [errors, flash] as const;
}

function Main() {
  const { state, alerts, setAlerts } = useLiveState();
  const [tab, setTab] = useState<"grid" | "vs">("grid");
  const [destQ, setDestQ] = useState("");
  const [presetMode, setPresetMode] = useState(false);
  const [presets, setPresets] = useState(new Map<string, Entry>());
  const [msg, setMsg] = useState<{ text: string; error?: boolean }>({ text: "" });
  const [errors, flash] = useFlash();

  const runTakes = useCallback(async (entries: Entry[]) => {
    const plan = planTakes(entries, state);
    if (!plan.ok) {
      flash(new Map(plan.errors.map((e) => [ck(e.entry.dest, e.entry.col), e.error])));
      setMsg({ text: `Nothing routed — ${plan.errors[0].error}${plan.errors.length > 1 ? ` (+${plan.errors.length - 1} more)` : ""}`, error: true });
      return false;
    }
    let routed = 0; const held: string[] = [], unresolved: string[] = [];
    for (const t of plan.takes) {
      try {
        const r = await api("POST", "/api/take", { ...t, panel: "web" });
        routed += r.routed.length;
        r.held.forEach((h: any) => held.push(`${state.names.dests[t.dest]} ${state.levels[h.level]} (${h.reason})`));
        r.unresolved.forEach((l: number) => unresolved.push(`${state.names.dests[t.dest]} ${state.levels[l]}`));
      } catch (e: any) { setMsg({ text: e.message, error: true }); return false; }
    }
    setMsg({ text: `TAKE: ${routed} crosspoint(s)` + (held.length ? ` · held: ${held.join(", ")}` : "") + (unresolved.length ? ` · unmapped: ${unresolved.join(", ")}` : ""), error: held.length > 0 });
    return true;
  }, [state]);

  const onEntries = useCallback((entries: Entry[]) => {
    if (!presetMode) { runTakes(entries); return; }
    const plan = planTakes(entries, state);
    if (!plan.ok) { flash(new Map(plan.errors.map((e) => [ck(e.entry.dest, e.entry.col), e.error]))); setMsg({ text: plan.errors[0].error, error: true }); return; }
    setPresets((p) => { const n = new Map(p); entries.forEach((e) => (e.text.trim() ? n.set(ck(e.dest, e.col), { ...e, text: (resolveName(e.text, state) as any).label }) : n.delete(ck(e.dest, e.col)))); return n; });
    setMsg({ text: `${entries.length} preset(s) — press TAKE (Ctrl+Enter)` });
  }, [presetMode, state, runTakes]);

  const take = useCallback(async () => { if (presets.size && (await runTakes([...presets.values()]))) setPresets(new Map()); }, [presets, runTakes]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); take(); }
      if (e.key === "Escape" && presets.size && !document.querySelector(".se")) setPresets(new Map());
    };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [take, presets]);

  if (!state) return <div style={{ padding: 20 }}>Connecting…</div>;
  const presetView = new Map([...presets].map(([k, e]) => [k, e.text]));

  return <>
    <header>
      <h1>⚡ Surge Router</h1>
      <span className={`pill ${state.routerUp ? "up" : "down"}`}>Ultrix {state.routerUp ? "connected" : "offline"}</span>
      <span>{state.size.dests} dst × {state.size.sources} src · {state.levels.length} levels</span>
      <button className={tab === "grid" ? "on" : ""} onClick={() => setTab("grid")}>Routing</button>
      <button className={tab === "vs" ? "on" : ""} onClick={() => setTab("vs")}>Virtual sources ({state.vsources.length})</button>
      <span style={{ flex: 1 }} />
      <label>External change policy <select value={state.policy} onChange={(e) => api("PUT", "/api/policy", { policy: e.target.value })}>
        <option value="flag">flag</option><option value="follow">follow</option><option value="reassert">reassert</option></select></label>
      <button onClick={() => { setToken(""); location.reload(); }}>Sign out</button>
    </header>
    <div className="bar">
      {tab === "grid" && <>
        <input placeholder="filter destinations" value={destQ} onChange={(e) => setDestQ(e.target.value)} />
        <label className="toggle"><input type="checkbox" checked={presetMode} onChange={(e) => { setPresetMode(e.target.checked); setPresets(new Map()); }} /> Preset mode</label>
        {presetMode && <><button className="primary" disabled={!presets.size} onClick={take}>TAKE {presets.size || ""} (Ctrl+⏎)</button><button disabled={!presets.size} onClick={() => setPresets(new Map())}>Clear presets</button></>}
        <span className="hint">Type a source or virtual source name in a cell · Enter routes{presetMode ? " (as preset)" : ""} · Shift+click/arrows selects · Ctrl+V paste · Ctrl+D fill down · “All levels” column routes a virtual source on all its levels</span>
      </>}
      {tab === "vs" && <VsToolbar state={state} setMsg={setMsg} />}
      <span className={`msg ${msg.error ? "error" : ""}`} data-testid="msg">{msg.text}</span>
    </div>
    <main>
      <div className="grid">{tab === "grid"
        ? <RoutingGrid state={state} destQ={destQ} onEntries={onEntries} errors={errors} presets={presetView} />
        : <VsGrid state={state} setMsg={setMsg} errors={errors} flash={flash} />}</div>
      <Side state={state} alerts={alerts} clear={() => setAlerts([])} />
    </main>
  </>;
}

const vsName = (s: State, id: number) => s.vsources.find((v: any) => v.id === id)?.name;

function RoutingGrid({ state, destQ, onEntries, errors, presets }: any) {
  const rows = useMemo(() => state.names.dests.map((label: string, key: number) => ({ key, label })).filter((r: any) => r.label.toLowerCase().includes(destQ.toLowerCase())), [state.names, destQ]);
  const cols = useMemo<GridCol[]>(() => [{ id: "all", header: "All levels / VS", pinned: true, width: 130 }, ...state.levels.map((n: string, i: number) => ({ id: i, header: n, width: i === 0 ? 118 : 104 }))], [state.levels]);
  const cell = useCallback((d: number, col: Col): CellView => {
    const lock = state.locks[d]?.mode;
    if (col === "all") {
      const subs = state.levels.map((_: any, l: number) => state.subs[`${d}:${l}`]);
      const vs = subs.find((x: any) => x !== undefined);
      const srcs = new Set(state.tally.map((t: number[]) => t[d]));
      if (vs !== undefined) {
        const v = state.vsources.find((x: any) => x.id === vs);
        const full = v && Object.keys(v.levels).every((l) => state.subs[`${d}:${l}`] === vs);
        return { text: (vsName(state, vs) ?? "") + (full ? "" : " (partial)"), value: vsName(state, vs) ?? "", title: full ? `all mapped levels follow ${v?.name}` : "some levels follow a virtual source", lock, muted: !full };
      }
      return { text: srcs.size === 1 ? state.names.sources[[...srcs][0] as number] ?? "" : "(mixed)", muted: srcs.size !== 1, lock };
    }
    const k = `${d}:${col}`, sub = state.subs[k], src = state.tally[col][d];
    const name = state.names.sources[src] ?? (src < 0 ? "—" : `#${src + 1}`);
    const diverged = state.diverged.includes(k), pending = state.pending.includes(k);
    return {
      text: name, value: sub !== undefined ? vsName(state, sub) : name, sub: sub !== undefined ? vsName(state, sub) : undefined, diverged, pending, lock,
      title: [`${state.names.dests[d]} ${state.levels[col]}: ${name}`, sub !== undefined && `subscribed to ${vsName(state, sub)}`, diverged && "DIVERGED (external change)", pending && "pending confirmation", lock && `${lock}ed by ${state.locks[d].owner}`].filter(Boolean).join(" · "),
    };
  }, [state]);
  return <SpreadGrid testId="routing-grid" rows={rows} rowHeader="Destination" cols={cols} names={state} errors={errors} presets={presets}
    cell={cell}
    onEntries={onEntries}
    extraCols={[{ headerName: "", colId: "lk", pinned: "left", width: 44, cellRenderer: (p: any) => {
      const d = p.data.key, lock = state.locks[d], next = !lock ? "protect" : lock.mode === "protect" ? "lock" : null;
      return <button className="lockbtn" title="none → protect → lock" onClick={() => api("PUT", `/api/locks/${d}`, { mode: next }).catch((e) => alert(e.message))}>{lock ? (lock.mode === "lock" ? "🔒" : "P") : "–"}</button>;
    } }]} />;
}

function VsToolbar({ state, setMsg }: any) {
  const [name, setName] = useState("");
  return <><input placeholder="new virtual source name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.target as any).nextSibling.click()} />
    <button onClick={async () => { try { await api("POST", "/api/vsources", { name }); setName(""); setMsg({ text: `created ${name}` }); } catch (e: any) { setMsg({ text: e.message, error: true }); } }}>Add</button>
    <span className="hint">Type a source or another virtual source per level · empty + Enter clears a level · paste / fill-down work here too · subscribed destinations follow, locked ones are reported held</span></>;
}

function VsGrid({ state, setMsg, errors, flash }: any) {
  const rows = state.vsources.map((v: any) => ({ key: v.id, label: v.name }));
  const cols: GridCol[] = state.levels.map((n: string, i: number) => ({ id: i, header: n, width: 104 }));
  const subCount = (id: number) => Object.values(state.subs).filter((v) => v === id).length;
  const cell = useCallback((id: number, col: Col): CellView => {
    const t: Target | undefined = state.vsources.find((v: any) => v.id === id)?.levels[col as number];
    if (!t) return { text: "", muted: true };
    return t.t === "p" ? { text: state.names.sources[t.port] } : { text: vsName(state, t.id), sub: vsName(state, t.id), title: `→ resolves via ${vsName(state, t.id)}` };
  }, [state]);
  const onEntries = async (entries: Entry[]) => {
    const errs = new Map<string, string>(); const ops: [number, number, Target | null][] = [];
    for (const e of entries) {
      if (!e.text.trim()) { ops.push([e.dest, e.col as number, null]); continue; }
      const r = resolveName(e.text, state);
      if (!r.ok) errs.set(ck(e.dest, e.col), r.error); else ops.push([e.dest, e.col as number, r.target]);
    }
    if (errs.size) { flash(errs); setMsg({ text: `Nothing changed — ${[...errs.values()][0]}`, error: true }); return; }
    let rer = 0, held = 0;
    for (const [id, l, target] of ops) {
      try { const r = await api("PUT", `/api/vsources/${id}/levels/${l}`, { target }); rer += r.rerouted.length; held += r.held.length; }
      catch (x: any) { flash(new Map([[ck(id, l), x.message]])); setMsg({ text: x.message, error: true }); return; }
    }
    setMsg({ text: `repoint: ${ops.length} level(s), ${rer} destination(s) rerouted${held ? `, ${held} held` : ""}`, error: held > 0 });
  };
  return <SpreadGrid testId="vs-grid" rows={rows} rowHeader="Virtual source" cols={cols} names={state} errors={errors} presets={new Map()}
    excludeSelf={(id) => vsName(state, id)} cell={cell} onEntries={onEntries}
    extraCols={[
      { headerName: "Subs", colId: "subs", pinned: "left", width: 60, valueGetter: (p: any) => subCount(p.data.key) },
      { headerName: "", colId: "del", pinned: "left", width: 50, cellRenderer: (p: any) => <button className="lockbtn" title="delete" onClick={() => api("DELETE", `/api/vsources/${p.data.key}`).catch((e) => setMsg({ text: e.message, error: true }))}>✕</button> },
    ]} />;
}

function Side({ state, alerts, clear }: any) {
  const div: string[] = state.diverged;
  return <aside>
    <h3>Diverged subscriptions ({div.length})</h3>
    {div.map((k) => { const [d, l] = k.split(":").map(Number); return <div key={k} className="alert">
      {state.names.dests[d]} {state.levels[l]}: now {state.names.sources[state.tally[l][d]]}, wants {vsName(state, state.subs[k])}
      <div><button onClick={() => api("POST", `/api/divergence/${d}/${l}`, { action: "reassert" })}>Reassert</button> <button onClick={() => api("POST", `/api/divergence/${d}/${l}`, { action: "release" })}>Release</button></div></div>; })}
    <h3>Alerts <button style={{ fontSize: 10, padding: "0 6px" }} onClick={clear}>clear</button></h3>
    {alerts.map((a: any, i: number) => <div key={i} className={`alert ${a.severity}`}>{new Date(a.ts).toLocaleTimeString()} {a.message}</div>)}
    <h3>Legend</h3>
    <div className="legend"><span className="xc sub"><b className="vs">VS</b> subscribed</span><span className="xc div">diverged</span><span className="xc pend">pending</span><span className="xc preset">preset</span><span className="xc err">invalid</span></div>
  </aside>;
}
