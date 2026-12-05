declare const __APP_VERSION__: string;
import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { api, token, setToken, rpath, setRouterId } from "./api";
import { SpreadGrid, CellView, GridCol, ck } from "./SpreadGrid";
import { AtemPage } from "./Atem";
import { RoutersPage, TiesPage, FlowPage, DevicePage, BmdSizePage, routerPill, TYPE_LABEL } from "./Routers";
import { badgeKind, Col, Entry, planTakes, resolveName, reverseName, parseConfigCell, resolvePort, levelRanges, systemNames, SYS, portHint } from "./routing";
type State = any;

export function App() {
  const [tok, setTok] = useState(token);
  if (!tok) return <Login onToken={(t) => { setToken(t); setTok(t); }} />;
  return <Main />;
}

function Login({ onToken }: { onToken: (t: string) => void }) {
  const [u, setU] = useState("admin"), [p, setP] = useState(""), [err, setErr] = useState("");
  return <form className="login" onSubmit={async (e) => { e.preventDefault(); try { onToken((await api("POST", "/api/login", { username: u, password: p })).token); } catch (x: any) { setErr(x.message); } }}>
    <h2>Nexus Control</h2><div className="credit" data-testid="login-credit">by <a href="https://www.surgepointproductions.com" target="_blank" rel="noopener">Surge Point Productions</a></div><input value={u} onChange={(e) => setU(e.target.value)} placeholder="user" />
    <input type="password" value={p} onChange={(e) => setP(e.target.value)} placeholder="password" autoFocus />
    <button className="primary">Sign in</button><div style={{ color: "#e74c3c" }}>{err}</div></form>;
}

const logout = () => { setToken(""); location.reload(); };

function useLiveState() {
  const [state, setState] = useState<State | null>(null);
  const [alerts, setAlerts] = useState<{ severity: string; message: string; ts: number; key?: string; count: number; levelNames?: string[] }[]>([]);
  /** null = fine; otherwise a visible "server unreachable" message (the router being offline is NOT this) */
  const [conn, setConn] = useState<string | null>(null);
  useEffect(() => {
    let ws: WebSocket | undefined, closed = false, tries = 0, timer: any;
    // Bootstrap over plain HTTP first: a stale/invalid token gets a 401 here → back to the login page
    // (a WebSocket rejected with 401 only reports a generic close, which used to retry forever on "Connecting…").
    const boot = async () => {
      try {
        const r = await fetch("/api/state", { headers: { authorization: `Bearer ${token}` } });
        if (r.status === 401) { logout(); return; }
        if (!r.ok) throw new Error(`server answered HTTP ${r.status}`);
        setState(await r.json()); setConn(null); tries = 0; open();
      } catch (x: any) { retry(`Can't reach the Nexus Control server at ${location.host} (${x.message ?? x}). Is it running? Retrying…`); }
    };
    const retry = (why: string) => { if (closed) return; tries++; setConn(why); timer = setTimeout(boot, Math.min(1000 * tries, 5000)); };
    const open = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?token=${encodeURIComponent(token)}`);
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data);
        if (msg.type === "snapshot") { setState(msg.state); setConn(null); }
        else if (msg.event.type === "alert") setAlerts((a) => {
          // same event for the same destination again → bump its count badge instead of adding another line
          const ev = msg.event, i = a.findIndex((x) => x.message === ev.message && (x.key ?? "") === (ev.key ?? ""));
          if (i >= 0) { const m = { ...a[i], ts: Date.now(), count: a[i].count + 1 }; return [m, ...a.slice(0, i), ...a.slice(i + 1)]; }
          return [{ ...ev, ts: Date.now(), count: 1 }, ...a].slice(0, 50);
        });
      };
      ws.onclose = () => { if (!closed) retry(`Lost the live connection to the Nexus Control server at ${location.host}. Reconnecting…`); };
    };
    boot();
    return () => { closed = true; clearTimeout(timer); ws?.close(); };
  }, []);
  return { state, alerts, setAlerts, conn };
}

/** cell errors that clear themselves */
function useFlash() {
  const [errors, setErrors] = useState(new Map<string, string>());
  const flash = useCallback((m: Map<string, string>) => {
    setErrors(m); setTimeout(() => setErrors((cur) => (cur === m ? new Map() : cur)), 8000);
  }, []);
  return [errors, flash] as const;
}

type Tab = "grid" | "tally" | "settings" | "atem" | "sources" | "dests" | "virtuals" | "subs" | "size" | "conn" | "routers" | "ties" | "flow" | "tsl" | "tokens";

function Main() {
  const [srvVer, setSrvVer] = useState("");
  useEffect(() => { fetch("/api/version").then(r => r.json()).then(j => setSrvVer(j.version || "")).catch(() => {}); }, []);
  const { state: full, alerts, setAlerts, conn } = useLiveState();
  const [tabRaw, setTab] = useState<Tab>(() => (localStorage.getItem("tab") as Tab) || "grid");
  // the router being shown: grid, configuration lists and tally are per router
  const [ridRaw, setRid] = useState<number>(() => Number(localStorage.getItem("router")) || 1);
  const rid = full?.routerStates?.[ridRaw] ? ridRaw : 1;
  setRouterId(rid);
  const state = useMemo(() => (full ? { ...full, ...(full.routerStates?.[rid] ?? {}) } : null), [full, rid]);
  const names = useMemo(() => (state ? systemNames(state, rid) : null), [state, rid]);
  const rtype: string = state?.routerType ?? "ultrix";
  const [noticeOff, setNoticeOff] = useState(false);
  const [navOpen, setNavOpenRaw] = useState(() => { try { return localStorage.getItem("navCollapsed") !== "1"; } catch { return true; } });
  const setNavOpen = (o: boolean) => { setNavOpenRaw(o); try { localStorage.setItem("navCollapsed", o ? "0" : "1"); } catch { /* private mode */ } };
  const [destQ, setDestQ] = useState("");
  // Queued mode is the default; direct routing must be switched on, and the choice is remembered per browser.
  const [direct, setDirectRaw] = useState(() => { try { return localStorage.getItem("routingMode") === "direct"; } catch { return false; } });
  const setDirect = (on: boolean) => { setDirectRaw(on); try { localStorage.setItem("routingMode", on ? "direct" : "queued"); } catch { /* private mode */ } };
  const presetMode = !direct;
  const [presets, setPresets] = useState(new Map<string, Entry>());
  const [msg, setMsg] = useState<{ text: string; error?: boolean }>({ text: "" });
  const [errors, flash] = useFlash();

  const runTakes = useCallback(async (entries: Entry[]) => {
    const plan = planTakes(entries, names!);
    if (!plan.ok) {
      flash(new Map(plan.errors.map((e) => [ck(e.entry.dest, e.entry.col), e.error])));
      setMsg({ text: `Nothing routed — ${plan.errors[0].error}${plan.errors.length > 1 ? ` (+${plan.errors.length - 1} more)` : ""}`, error: true });
      return false;
    }
    let routed = 0, routedSkipped = 0; const held: string[] = [], skipped: string[] = [], lines: string[] = [];
    const lvNames = (ls: { level: number }[]) => levelRanges(ls.map((x) => x.level), state.levels);
    // group per-level reasons: "DST 002 held on V, A1–A16 (locked by bob)"
    const grouped = (who: string, xs: { level: number; reason: string }[]) => { const m = new Map<string, number[]>(), orig = new Map<string, string>(); for (const x of xs) { const r = x.reason.replace(new RegExp(`\\b(${state.levels.join("|")})\\b`), "").replace(/\s+/g, " ").trim(); m.set(r, [...(m.get(r) ?? []), x.level]); orig.set(r, x.reason); } return [...m].map(([r, ls]) => `${who}${levelRanges(ls, state.levels)} (${ls.length === 1 ? orig.get(r) : r.replace(/ has no destination\b/, " has no destination on these levels")})`); };
    for (const t of plan.takes) {
      try {
        const remote = t.vsource >= SYS;
        if (remote && t.bus !== undefined) throw new Error(`${vsName(names, t.vsource)} is on another router: route it to a destination, not a bus`);
        const r = await api("POST", "/api/take", remote ? { vdest: t.vdest, vsource: t.vsource % SYS, srcRouter: Math.floor(t.vsource / SYS), levels: t.levels, panel: "web" } : { ...t, panel: "web" });
        routed += r.routed.length;
        const to = t.bus !== undefined ? `BUS ${vsName(state, t.bus)}` : vdName(state, t.vdest!);
        if (r.routed.length) lines.push(`${vsName(names, t.vsource)} → ${to}: ${lvNames(r.routed)}${r.paths?.length ? ` via ${[...new Set(r.paths.map((p: any) => p.path))].join(" / ")}` : ""}` + (t.bus !== undefined ? ` (${new Set((r.rerouted ?? []).map((x: any) => x.dest)).size} following destination(s) rerouted)` : ""));
        if (r.followed?.length) lines.push(`${to} now follows ${vsName(state, t.vsource)} on ${lvNames(r.followed)} (nothing routed into it yet)`);
        held.push(...grouped(`${to} `, r.held));
        if (r.heldDests?.length) { const by = new Map<string, any[]>(); for (const h of r.heldDests) by.set(h.reason, [...(by.get(h.reason) ?? []), h]); for (const [why, hs] of by) held.push(`${new Set(hs.map((h) => h.dest)).size} following destination(s) (${why})`); }
        skipped.push(...grouped("", r.skipped)); routedSkipped += r.skipped.length;
      } catch (e: any) { setMsg({ text: e.message, error: true }); return false; }
    }
    setMsg({ text: `TAKE: ${routed} crosspoint(s)` + (lines.length ? ` — routed ${lines.join("; ")}` : "") + (held.length ? ` · held: ${held.join(", ")}` : "") + (skipped.length ? ` · skipped ${routedSkipped}: ${skipped.join("; ")}` : ""), error: held.length > 0 || routed === 0 });
    return true;
  }, [state, names]);

  const onEntries = useCallback((entries: Entry[]) => {
    if (!presetMode) { runTakes(entries); return; }
    const plan = planTakes(entries, names!);
    if (!plan.ok) { flash(new Map(plan.errors.map((e) => [ck(e.entry.dest, e.entry.col), e.error]))); setMsg({ text: plan.errors[0].error, error: true }); return; }
    setPresets((p) => { const n = new Map(p); entries.forEach((e) => (e.text.trim() ? n.set(ck(e.dest, e.col), { ...e, text: (resolveName(e.text, names!) as any).label }) : n.delete(ck(e.dest, e.col)))); return n; });
    setMsg({ text: `${entries.length} queued, press TAKE (Ctrl+Enter)` });
  }, [presetMode, names, runTakes]);

  const take = useCallback(async () => { if (presets.size && (await runTakes([...presets.values()]))) setPresets(new Map()); }, [presets, runTakes]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && presets.size) { e.preventDefault(); take(); } };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [take, presets]);

  if (!state) return <div style={{ padding: 20 }} data-testid="loading">{conn ? <div className="srv-down" data-testid="server-unreachable">⚠ {conn}</div> : "Connecting to the Nexus Control server…"}
    <p><button onClick={logout}>Back to sign-in</button></p></div>;
  const presetView = new Map([...presets].map(([k, e]) => [k, e.text]));
  const T = (id: Tab, label: string) => <button className={tab === id ? "on" : ""} data-testid={`tab-${id}`} onClick={() => { setTab(id); try { localStorage.setItem("tab", id); } catch { /* private mode */ } setMsg({ text: "" }); }}>{label}</button>;
  const pickRouter = (id: number) => { setRid(id); setPresets(new Map()); setMsg({ text: "" }); try { localStorage.setItem("router", String(id)); } catch { /* private mode */ } if (tab === "atem" && full.routerStates?.[id]?.routerType !== "atem") setTab("grid"); };
  const info = (full.routers ?? []).find((r: any) => r.id === rid);
  const pages: Tab[] = ["grid", "tally", ...(rtype === "atem" ? ["atem" as Tab] : []), "sources", "dests", "virtuals", "subs", "size", "conn", "routers", "ties", "flow", "tsl", "settings", "tokens"];
  const tab: Tab = pages.includes(tabRaw) ? tabRaw : "grid";

  return <div className={`app ${navOpen ? "" : "nav-collapsed"}`}>
    {conn && <div className="srv-down" data-testid="server-unreachable">⚠ {conn}</div>}
    <nav className="sidebar" data-testid="sidebar">
      <div className="nav-top">
        <div className="brand"><h1><img src="/favicon.svg" alt="" className="mark" />Nexus Control</h1><button className="collapse" data-testid="nav-toggle" title={navOpen ? "collapse sidebar" : "expand sidebar"} onClick={() => setNavOpen(!navOpen)}>{navOpen ? "«" : "»"}</button></div>
        <div className="nav-body">
          <label className="router-pick">Router <select data-testid="router-select" value={rid} onChange={(e) => pickRouter(+e.target.value)}>
            {(full.routers ?? []).map((r: any) => <option key={r.id} value={r.id}>{r.name} ({TYPE_LABEL[r.type] ?? r.type})</option>)}</select></label>
          {rtype === "ultrix"
            ? <span className={`pill ${state.routerUp ? "up" : "down"}`} data-testid="router-status" title={state.connection ? `${state.connection.target.host}:${state.connection.target.port}` : ""}>{state.connection?.simulator ? "Simulator" : "Ultrix"} {state.routerUp ? "connected" : "offline"}</span>
            : info && routerPill(info)}
          <div className="meta mono">{state.size.dests} dst × {state.size.sources} src{rtype === "ultrix" ? ` · matrix ${state.matrix + 1}` : ""} · {state.levels.length} level{state.levels.length === 1 ? "" : "s"}</div>
          <div className="navlist">
            {T("grid", "Routing")}
            {T("tally", "Tally")}
            {rtype === "atem" && T("atem", "Switcher")}
            <div className="navhead">{state.routerName ?? "Router"}</div>
      {T("sources", `Sources (${state.vsources.filter((v: any) => v.kind !== "virtual" && v.kind !== "bus").length})`)}
      {T("dests", `Destinations (${state.vdests.length})`)}
      {T("virtuals", `Virtuals (${state.vsources.filter((v: any) => v.kind === "virtual").length})`)}
      {T("subs", `Buses (${buses(state).length})`)}
      {T("size", "Router size")}
      {T("conn", "Router connection")}
            <div className="navhead">System</div>
      {T("routers", `Routers (${full.routers?.length ?? 1})`)}
      {T("ties", `Tie lines (${full.ties?.length ?? 0})`)}
      {T("flow", "Signal flow")}
      {T("tsl", `TSL devices (${state.tsl?.length ?? 0})`)}
      {T("settings", "System settings")}
      {T("tokens", "API tokens")}
          </div>
          <label className={`toggle ${direct ? "direct-on" : ""}`} title="Off: typing queues routes and TAKE fires them. On: Enter routes immediately."><input type="checkbox" data-testid="direct-toggle" checked={direct} onChange={(e) => { setDirect(e.target.checked); setPresets(new Map()); }} /> Direct routing</label>
      <label>External change policy <select value={state.policy} onChange={(e) => api("PUT", "/api/policy", { policy: e.target.value })}>
        <option value="flag">flag</option><option value="follow">follow</option><option value="reassert">reassert</option></select></label>
          <button onClick={logout}>Sign out</button>
        </div>
      </div>
      <div className="nav-bottom"><Side state={state} alerts={alerts} clear={() => setAlerts([])} /></div>
      <footer className="credit" data-testid="footer-credit">Nexus Control by <a href="https://www.surgepointproductions.com" target="_blank" rel="noopener">Surge Point Productions</a><div className="ver" data-testid="app-version">v{__APP_VERSION__}{srvVer && srvVer !== __APP_VERSION__ ? <span className="stale" data-testid="stale-bundle"> · server v{srvVer}: stale UI, hard-refresh (Cmd+Shift+R) or run npm start</span> : null}</div></footer>
    </nav>
    <section className="content">
      <div className="bar">
      {tab === "grid" && <>
        <input placeholder="filter destinations" value={destQ} onChange={(e) => setDestQ(e.target.value)} />
        {presetMode && <><button className="primary" disabled={!presets.size} onClick={take}>TAKE {presets.size || ""} (Ctrl+⏎)</button><button disabled={!presets.size} onClick={() => setPresets(new Map())}>Clear</button></>}
        {!presetMode && <span className="direct-badge" data-testid="direct-badge">● DIRECT ROUTING ENABLED ●</span>}
      </>}
      {(tab === "sources" || tab === "dests" || tab === "virtuals" || tab === "subs") && <CfgToolbar kind={tab} state={state} setMsg={setMsg} />}
      <span className={`msg ${msg.error ? "error" : ""}`} data-testid="msg">{msg.text}</span>
      </div>
      <main>
      {state.notices?.length > 0 && !noticeOff && <div className="notice" data-testid="migration-notice"><b>Database migrated to one Ultrix ID per source/destination:</b><ul>{state.notices.map((n: string, i: number) => <li key={i}>{n}</li>)}</ul><button onClick={() => setNoticeOff(true)}>Dismiss</button></div>}
      <div className={["size", "conn", "tokens", "tsl", "tally", "atem", "routers", "ties", "flow", "settings"].includes(tab) ? "page-scroll" : "grid"} data-testid="content-scroll">{tab === "grid"
        ? (state.vdests.length ? <RoutingGrid key={rid} state={state} names={names} destQ={destQ} onEntries={onEntries} errors={errors} presets={presetView} />
          : <div className="cfg-note" style={{ padding: 20 }}>No destinations yet. Build them under <b>Configuration → Destinations</b> (or import a CSV / generate 1:1).</div>)
        : tab === "size" ? (rtype === "ultrix" ? <SizePage key={rid} state={state} setMsg={setMsg} /> : <BmdSizePage state={state} />)
        : tab === "conn" ? (rtype === "ultrix" ? <ConnPage key={rid} state={state} setMsg={setMsg} /> : <DevicePage key={rid} state={state} info={info} setMsg={setMsg} />)
        : tab === "routers" ? <RoutersPage state={full} setMsg={setMsg} onPick={(id: number) => { pickRouter(id); setTab("grid"); }} />
        : tab === "ties" ? <TiesPage state={full} setMsg={setMsg} />
        : tab === "flow" ? <FlowPage state={full} />
        : tab === "tokens" ? <TokensPage setMsg={setMsg} />
        : tab === "tsl" ? <TslPage state={full} setMsg={setMsg} />
        : tab === "settings" ? <SettingsPage state={full} setMsg={setMsg} />
        : tab === "atem" ? <AtemPage key={rid} state={state} info={info} setMsg={setMsg} />
        : tab === "tally" ? <TallyPage state={state} setMsg={setMsg} />
        : tab === "subs" ? <SubsGrid key={rid} state={state} setMsg={setMsg} errors={errors} flash={flash} />
        : <CfgGrid key={`${rid}-${tab}`} kind={tab} state={state} setMsg={setMsg} errors={errors} flash={flash} />}</div>
      </main>
    </section>
  </div>;
}

const vsName = (s: State, id: number) => s.vsources.find((v: any) => v.id === id)?.name;
const vsKind = (s: State, id: number) => badgeKind(s.vsources.find((v: any) => v.id === id));
const buses = (s: State): any[] => s.vsources.filter((v: any) => v.kind === "bus");
/** what a bus level ultimately carries: the first non-bus source routed in (through nested subs) */
const underName = (s: State, busId: number, l: number, depth = 0): string | undefined => {
  const t = s.vsources.find((v: any) => v.id === busId)?.levels[l]; if (!t || t.t !== "v" || depth > 8) return undefined;
  const v = s.vsources.find((x: any) => x.id === t.id); if (!v) return undefined;
  return v.kind === "bus" ? underName(s, v.id, t.level ?? l, depth + 1) : v.name + (t.level !== undefined ? `.${s.levels[t.level]}` : "");
};
const refName = (s: State, t: any) => (vsName(s, t.id) ?? "?") + (t.level !== undefined ? `.${s.levels[t.level]}` : "");
/** what is on a source port: through a tie line, the name where the signal enters the system; else reverseName */
const srcName = (s: State, l: number, port: number) => { const t = s.tieIn?.[`${l}:${port}`]; return t && t.name !== "—" ? { name: t.name, unmapped: false, id: undefined } : reverseName(s, l, port); };
const vdName = (s: State, id: number) => s.vdests.find((v: any) => v.id === id)?.name ?? `VD ${id}`;

function RoutingGrid({ state, names, destQ, onEntries, errors, presets }: any) {
  const rows = useMemo(() => [...state.vdests.map((v: any) => ({ key: v.id, label: v.name })), ...buses(state).map((b: any) => ({ key: -b.id, label: `BUS ${b.name}` }))].filter((r: any) => r.label.toLowerCase().includes(destQ.toLowerCase())), [state.vdests, state.vsources, destQ]);
  const cols = useMemo<GridCol[]>(() => [{ id: "all", header: "All levels", pinned: true, width: 130 }, ...state.levels.map((n: string, i: number) => ({ id: i, header: n, width: i === 0 ? 118 : 104 }))], [state.levels]);
  const cell = useCallback((id: number, col: Col): CellView => {
    const v = cell0(id, col); const st = state.srcTally ?? {};
    const vs = id < 0 ? -id : col === "all" ? state.routes?.[id]?.vs : state.routes?.[id]?.levels?.[col as number]?.vs;
    return vs != null && st[vs] ? { ...v, tally: st[vs] } : v;
  }, [state]);
  const cell0 = useCallback((id: number, col: Col): CellView => {
    if (id < 0) { // Bus row: shows what is routed into it
      const b = state.vsources.find((v: any) => v.id === -id); if (!b) return { text: "" };
      if (col === "all") {
        const ids = new Set<string>(b.carries.map((l: number) => b.levels[l] ? refName(state, b.levels[l]) : ""));
        const one = ids.size === 1 ? [...ids][0] : undefined;
        return one ? { text: "", sub: one, value: one, subKind: vsKind(state, b.levels[b.carries[0]].id), title: `${b.name} carries ${one} on every level` } : { text: ids.size > 1 ? "(mixed)" : "", muted: true, title: b.description };
      }
      const l = col as number;
      if (!b.carries.includes(l)) return { text: "", muted: true, nolvl: true, title: `${b.name} does not carry ${state.levels[l]}` };
      const t = b.levels[l]; if (!t) return { text: "—", muted: true, title: `nothing routed into ${b.name} ${state.levels[l]}` };
      const p = resolvePort(state, b.id, l), nm = refName(state, t);
      return { text: p === undefined ? "—" : `#${p + 1}`, sub: nm, value: nm, subKind: vsKind(state, t.id), title: `${b.name} ${state.levels[l]} ← ${nm}${p === undefined ? "" : ` (Ultrix source ${p + 1})`}` };
    }
    const vd = state.vdests.find((v: any) => v.id === id); if (!vd) return { text: "" };
    const lock = state.locks[id]?.mode;
    const lv = Object.keys(vd.levels).map(Number);
    if (col === "all") {
      const subs = lv.map((l) => state.subs[`${vd.levels[l]}:${l}`]);
      const vs = subs.find((x: any) => x !== undefined);
      if (vs !== undefined) {
        const full = subs.every((x: any) => x === vs);
        return { text: (vsName(state, vs) ?? "") + (full ? "" : " (partial)"), value: vsName(state, vs) ?? "", title: full ? `every mapped level follows ${vsName(state, vs)}` : "some levels follow a source", lock, muted: !full };
      }
      const names = new Set(lv.map((l) => srcName(state, l, state.tally[l][vd.levels[l]]).name));
      return { text: names.size === 1 ? [...names][0] : lv.length ? "(mixed)" : "", muted: names.size !== 1, lock };
    }
    const d = vd.levels[col as number];
    if (d === undefined) return { text: "", muted: true, title: `${vd.name} has no ${state.levels[col as number]} destination`, nolvl: true };
    const k = `${d}:${col}`, sub = state.subs[k], src = state.tally[col as number][d];
    const rn = srcName(state, col as number, src);
    const port = src < 0 ? "—" : `#${src + 1}`;
    const sys = state.sysRoutes?.[k], tie = state.tieIn?.[`${col}:${src}`];
    const diverged = state.diverged.includes(k) || !!sys?.diverged, pending = state.pending.includes(k);
    const shown = sub !== undefined ? vsName(state, sub) : rn.unmapped ? undefined : rn.name;
    return {
      text: sub !== undefined ? port : rn.unmapped ? port : rn.name, port: sub === undefined && !rn.unmapped && src >= 0 ? port : undefined,
      value: shown ?? "", sub: sub !== undefined ? shown : undefined, subKind: sub !== undefined ? vsKind(state, sub) : undefined,
      under: sub !== undefined && vsKind(state, sub) === "sub" ? (underName(state, sub, col as number) ?? "(empty)") : undefined, unmapped: rn.unmapped && sub === undefined, diverged, pending, lock,
      title: [`${vd.name} ${state.levels[col as number]} (dest ${d + 1}): ${rn.unmapped ? `source ${src + 1} — no source mapped` : `${rn.name} (source ${port})`}${portHint(state, "src", col as number, src) ? ` · device: ${portHint(state, "src", col as number, src)}` : ""}`, sub !== undefined && `following ${({ vs: "virtual", sub: "bus", src: "source" } as const)[vsKind(state, sub)]} ${vsName(state, sub)}${vsKind(state, sub) === "sub" ? ` (now ${underName(state, sub, col as number) ?? "nothing"})` : ""}`, tie && `via tie ${tie.tie}: ${tie.path}`, sys && `system route ${sys.name} via ${sys.path}${sys.diverged ? " (DIVERGED: the signal no longer arrives)" : ""}`, diverged && !sys?.diverged && "DIVERGED (external change)", pending && "pending (awaiting router confirmation)", lock && `${lock}ed by ${state.locks[id].owner}`].filter(Boolean).join(" · "),
    };
  }, [state]);
  return <SpreadGrid testId="routing-grid" rows={rows} rowHeader="Destination" cols={cols} names={names ?? state} errors={errors} presets={presets}
    cell={cell} onEntries={onEntries}
    extraCols={[{ headerName: "", colId: "lk", pinned: "left", width: 44, cellRenderer: (p: any) => {
      if (p.data.key < 0) return <span className="subtag" title="bus">BUS</span>;
      const d = p.data.key, lock = state.locks[d], next = !lock ? "protect" : lock.mode === "protect" ? "lock" : null;
      return <button className="lockbtn" title="none → protect → lock" onClick={() => api("PUT", `/api/locks/${d}`, { mode: next }).catch((e) => alert(e.message))}>{lock ? (lock.mode === "lock" ? "🔒" : "P") : "–"}</button>;
    } }]} />;
}

function download(name: string, text: string) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" })); a.download = name; a.click();
}

function CfgToolbar({ kind, state, setMsg }: any) {
  const [replace, setReplace] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const label = kind === "sources" ? "sources" : kind === "dests" ? "destinations" : kind === "subs" ? "buses" : "virtuals";
  const report = (r: any) => setMsg({ text: `${label}: ${r.created} created, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ""}${r.held?.length ? `, ${r.held.length} held` : ""}${r.failures?.length ? ` · ${r.failures.join("; ")}` : ""}`, error: !!r.failures?.length });
  return <>
    <button data-testid="cfg-export" onClick={async () => { try { const r = await fetch(rpath(`/api/config/${kind}/csv`), { headers: { authorization: `Bearer ${token}` } }); download(`surge-${state.routerId && state.routerId !== 1 ? `${String(state.routerName).replace(/[^\w-]+/g, "_")}-` : ""}${kind}.csv`, await r.text()); } catch (e: any) { setMsg({ text: e.message, error: true }); } }}>Export CSV</button>
    <button onClick={() => file.current?.click()}>Import CSV…</button>
    <input ref={file} type="file" accept=".csv,.tsv,.txt,text/csv" data-testid="cfg-import" style={{ display: "none" }} onChange={async (e) => {
      const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
      try { report(await api("POST", `/api/config/${kind}/import`, { csv: await f.text(), replace })); } catch (x: any) { setMsg({ text: `Import rejected, nothing changed — ${x.message}`, error: true }); }
    }} />
    <label className="toggle" title="remove entries not in the file"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> replace all</label>
    {(kind === "sources" || kind === "dests") && state.routerType !== "atem" && <button title={`create ${kind === "sources" ? "SRC nnn → source n" : "DST nnn → destination n"} on every level for the whole router size`} onClick={async () => {
      if (!confirm(`Create 1:1 ${label} for all ${kind === "sources" ? state.size.sources : state.size.dests} ports? Existing names are kept.`)) return;
      try { report(await api("POST", `/api/config/${kind}/generate`, {})); } catch (x: any) { setMsg({ text: x.message, error: true }); }
    }}>Generate 1:1</button>}
    
  </>;
}

const BLANK_ROWS = 20;
/** Sources / Destinations columns: one Ultrix ID + the levels it is used on (room for tally ID / UMD label later). */
const IC = { id: 2001, levels: 2002 } as const;
function parseLevels(text: string, levels: string[]): number[] | null {
  const t = text.trim(); if (!t || /^all$/i.test(t)) return levels.map((_, i) => i);
  const idx = (n: string) => levels.findIndex((x) => x.toLowerCase() === n.trim().toLowerCase()); const out: number[] = [];
  for (const part of t.split(/[,;\s]+(?![–-])/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(.+?)\s*[–-]\s*(.+)$/.exec(part);
    if (m) { const a = idx(m[1]), b = idx(m[2]); if (a < 0 || b < a) return null; for (let l = a; l <= b; l++) out.push(l); }
    else { const l = idx(part); if (l < 0) return null; out.push(l); }
  }
  return out;
}

function CfgGrid({ kind, state, setMsg, errors, flash }: any) {
  const list: any[] = kind === "dests" ? state.vdests : state.vsources.filter((v: any) => (kind === "virtuals" ? v.kind === "virtual" : v.kind !== "virtual" && v.kind !== "bus"));
  const isSrc = kind !== "dests";
  const rows = useMemo(() => [...list.map((v) => ({ key: v.id, label: v.name })), ...Array.from({ length: BLANK_ROWS }, (_, i) => ({ key: -(i + 1), label: "" }))], [list]);
  const simple = kind !== "virtuals"; // one router port per Source / Destination (+ the levels it is on); mixed levels are a Virtual
  const portHd = state.routerType === "ultrix" || !state.routerType ? "Ultrix ID" : "Port";
  const cols = useMemo<GridCol[]>(() => [{ id: "name", header: kind === "sources" ? "Source" : kind === "dests" ? "Destination" : "Virtual", pinned: true, width: 170, suggest: false, placeholder: "name…" },
    ...(simple ? [{ id: IC.id, header: portHd, width: 100, suggest: false, placeholder: portHd === "Port" ? "port #" : "Ultrix #" }, { id: IC.levels, header: "Levels", width: 170, suggest: false, placeholder: "all" }]
      : state.levels.map((n: string, i: number) => ({ id: i, header: n, width: 92, suggest: true, placeholder: "source name" })))], [state.levels, kind, portHd]);
  const raw = useCallback((id: number, col: Col): string => {
    const v = list.find((x) => x.id === id); if (!v) return "";
    if (col === "name") return v.name;
    if (simple && (col === IC.id || col === IC.levels)) {
      const ent = Object.entries(v.levels).map(([l, t]: any) => [+l, kind === "dests" ? t : t.t === "p" ? t.port : undefined]).filter(([, p]) => p !== undefined) as [number, number][];
      if (!ent.length) return "";
      if (col === IC.id) return String((ent.find(([l]) => l === 0) ?? ent[0])[1] + 1);
      return ent.length === state.levels.length ? "all" : levelRanges(ent.map(([l]) => l), state.levels);
    }
    const t = v.levels[col as number]; if (t === undefined) return "";
    if (kind === "dests") return String(t + 1);
    return t.t === "p" ? String(t.port + 1) : (vsName(state, t.id) ?? "") + (t.level !== undefined ? `.${state.levels[t.level]}` : "");
  }, [list, kind, state]);
  const cell = useCallback((id: number, col: Col): CellView => {
    const text = raw(id, col);
    if (kind === "virtuals" && typeof col === "number") {
      const t = list.find((x) => x.id === id)?.levels[col];
      if (t?.t === "v") { const p = resolvePort(state, id, col); return { text: p === undefined ? "—" : `#${p + 1}`, value: text, sub: text, subKind: vsKind(state, t.id), title: `${state.levels[col]} follows ${text}${p === undefined ? " (nothing on that level)" : ` → Ultrix source ${p + 1}`}` }; }
    }
    const n = parseInt(text, 10), lv = typeof col === "number" ? col : 0;
    const hint = kind !== "virtuals" && id >= 0 && (typeof col === "number" || (col as any) === IC.id) && n >= 1 ? portHint(state, isSrc ? "src" : "dest", lv, n - 1) : "";
    return { text, muted: id < 0, title: hint ? `device: ${hint}` : undefined };
  }, [raw, kind, list, state]);
  const subCount = (id: number) => isSrc ? Object.values(state.subs).filter((v) => v === id).length : 0;

  const onEntries = async (entries: Entry[]) => {
    const errs = new Map<string, string>();
    const renames: [number, string][] = []; const touched = new Map<number, Record<string, string>>();
    const pending = new Set(entries.filter((x) => x.col === "name" && x.dest < 0).map((x) => x.text.trim().toLowerCase()).filter(Boolean));
    for (const e of entries) {
      if (e.col === "name") {
        const n = e.text.trim();
        if (e.dest >= 0) { if (!n) errs.set(ck(e.dest, e.col), "name cannot be empty (use ✕ to delete)"); else if (n !== raw(e.dest, "name")) renames.push([e.dest, n]); continue; }
      } else if (simple && e.col === IC.levels) {
        if (!parseLevels(e.text, state.levels)) { errs.set(ck(e.dest, e.col), `"${e.text}" is not a level list (e.g. all, V, A1–A4)`); continue; }
      } else if (simple && e.col === IC.id) {
        const r = parseConfigCell(kind, e.text, state); if (!r.ok) { errs.set(ck(e.dest, e.col), r.error); continue; }
      } else if (typeof e.col === "number") {
        const r = parseConfigCell(kind, e.text, state, e.dest >= 0 ? e.dest : undefined);
        if (!r.ok && !(kind === "virtuals" && pending.has(e.text.trim().toLowerCase().replace(/\.[a-z]+\d*$/, "")) || kind === "virtuals" && pending.has(e.text.trim().toLowerCase()))) { errs.set(ck(e.dest, e.col), r.error); continue; }
      }
      const cur = touched.get(e.dest) ?? {}; cur[String(e.col)] = e.text.trim(); touched.set(e.dest, cur);
    }
    const bulk: any[] = [];
    for (const [id, ch] of touched) {
      const name = ch.name ?? raw(id, "name");
      if (!name) { if (Object.values(ch).some(Boolean)) Object.keys(ch).forEach((c) => errs.set(ck(id, c === "name" ? "name" : +c), "type a name in this row first")); continue; }
      if (simple) { bulk.push({ name, ultrixId: (ch[IC.id] ?? raw(id, IC.id)).replace(/^#/, ""), levels: ch[IC.levels] || raw(id, IC.levels) || "all" }); continue; }
      const levels: Record<number, string> = {};
      state.levels.forEach((_: any, l: number) => { levels[l] = ch[String(l)] ?? raw(id, l); });
      if (kind === "virtuals") for (const l in levels) { const v = levels[l]; if (v && !/^\d+$/.test(v)) levels[l] = (parseConfigCell(kind, v, state) as any).value ?? v; }
      bulk.push({ name, levels });
    }
    if (errs.size) { flash(errs); setMsg({ text: `Nothing changed — ${[...errs.values()][0]}`, error: true }); return; }
    try {
      for (const [id, n] of renames) await api("PATCH", `/api/${isSrc ? "vsources" : "vdests"}/${id}`, { name: n });
      if (bulk.length) {
        const r = await api("POST", `/api/config/${kind}/bulk`, { rows: bulk });
        setMsg({ text: `${renames.length ? `${renames.length} renamed, ` : ""}${r.created} created, ${r.updated} updated${r.held?.length ? ` · ${r.held.length} held (locked destinations not rerouted)` : ""}${r.failures?.length ? ` · ${r.failures.join("; ")}` : ""}`, error: !!(r.held?.length || r.failures?.length) });
      } else setMsg({ text: `${renames.length} renamed` });
    } catch (x: any) { setMsg({ text: `Nothing changed — ${x.message}`, error: true }); }
  };
  return <SpreadGrid testId={`cfg-${kind}`} rows={rows} rowHeader="" hideRowHeader cols={cols} names={state} errors={errors} presets={new Map()}
    excludeSelf={(id) => (id >= 0 ? raw(id, "name") : "")} cell={cell} onEntries={onEntries}
    extraCols={[
      ...(isSrc ? [{ headerName: "Follows", colId: "subs", pinned: "left" as const, width: 58, valueGetter: (p: any) => (p.data.key < 0 ? "" : subCount(p.data.key)) }] : []),
      ...(isSrc ? [{ headerName: "UMD name", colId: "umd", width: 150, editable: (p: any) => p.data.key >= 0,
        valueGetter: (p: any) => (p.data.key < 0 ? "" : list.find((x) => x.id === p.data.key)?.umd ?? ""),
        valueSetter: (p: any) => { const t = String(p.newValue ?? "").trim(); api("PATCH", `/api/vsources/${p.data.key}`, { umd: t }).then(() => setMsg({ text: t ? `UMD name set to "${t}"` : "UMD name cleared (uses the source name)" })).catch((e: any) => setMsg({ text: e.message, error: true })); return false; },
        cellRenderer: (p: any) => { if (p.data.key < 0) return null; const v = list.find((x) => x.id === p.data.key); return v?.umd ? <span data-testid="umd-cell">{v.umd}</span> : <span className="muted" data-testid="umd-cell">{v?.name}</span>; } }] : []),
      { headerName: "", colId: "del", pinned: "left", width: 44, cellRenderer: (p: any) => p.data.key < 0 ? null : <button className="lockbtn" title="delete" onClick={() => {
        if (!confirm(`Delete ${raw(p.data.key, "name")}?`)) return;
        (isSrc ? deleteSource(p.data.key, raw(p.data.key, "name")) : api("DELETE", `/api/vdests/${p.data.key}`)).catch((e: any) => setMsg({ text: e.message, error: true }));
      }}>✕</button> },
    ]} />;
}

/** Delete a source / virtual / bus; if in use, warn and ask before forcing (followers keep their routes). */
async function deleteSource(id: number, name: string) {
  try { await api("DELETE", `/api/vsources/${id}`); }
  catch (e: any) {
    if (!/^in use/.test(e.message)) throw e;
    if (!confirm(`${name} is ${e.message}.\n\nDelete anyway? Destinations following it keep their current routes but stop following, and levels referencing it are cleared.`)) return;
    await api("DELETE", `/api/vsources/${id}?force=1`);
  }
}

// Buses page; non-level columns use ids past the level range (SpreadGrid columns are keyed by Col)
const SC = { desc: 1001, carries: 1002, routed: 1003 } as const;
function SubsGrid({ state, setMsg, errors, flash }: any) {
  const list: any[] = buses(state);
  const rows = useMemo(() => [...list.map((v) => ({ key: v.id, label: v.name })), ...Array.from({ length: BLANK_ROWS }, (_, i) => ({ key: -(i + 1), label: "" }))], [list]);
  const cols = useMemo<GridCol[]>(() => [
    { id: "name", header: "Bus", pinned: true, width: 170, suggest: false, placeholder: "name…" },
    { id: SC.desc, header: "Description", width: 240, suggest: false, placeholder: "optional" },
    { id: SC.carries, header: "Carries levels", width: 170, suggest: false, placeholder: "all" },
    { id: SC.routed, header: "Routed in", width: 340, suggest: false }], []);
  const raw = (id: number, col: Col): string => {
    const v = list.find((x) => x.id === id); if (!v) return "";
    if (col === "name") return v.name;
    if (col === SC.desc) return v.description ?? "";
    if (col === SC.carries) return v.carries.length === state.levels.length ? "all" : levelRanges(v.carries, state.levels);
    if (col === SC.routed) { const by = new Map<string, number[]>(); for (const l of v.carries) { const t = v.levels[l]; const n = t ? refName(state, t) : "—"; by.set(n, [...(by.get(n) ?? []), l]); } return [...by].map(([n, ls]) => `${n} (${levelRanges(ls, state.levels)})`).join(", "); }
    return "";
  };
  const followers = (id: number) => new Set(Object.entries(state.subs).filter(([, v]) => v === id).map(([k]) => k.split(":")[0])).size;
  const onEntries = async (entries: Entry[]) => {
    const renames: [number, string][] = []; const touched = new Map<number, Record<string, string>>(); const errs = new Map<string, string>();
    for (const e of entries) {
      if (e.col === SC.routed) { errs.set(ck(e.dest, e.col), "route into a bus from its BUS row on the Routing grid"); continue; }
      if (e.col === "name" && e.dest >= 0) { const n = e.text.trim(); if (!n) errs.set(ck(e.dest, e.col), "name cannot be empty (use ✕ to delete)"); else if (n !== raw(e.dest, "name")) renames.push([e.dest, n]); continue; }
      const cur = touched.get(e.dest) ?? {}; cur[String(e.col)] = e.text.trim(); touched.set(e.dest, cur);
    }
    const bulk: any[] = [];
    for (const [id, ch] of touched) {
      const name = renames.find(([i]) => i === id)?.[1] ?? ch.name ?? raw(id, "name");
      if (!name) { if (Object.values(ch).some(Boolean)) Object.keys(ch).forEach((c) => errs.set(ck(id, c === "name" ? "name" : +c), "type a name in this row first")); continue; }
      bulk.push({ name, description: ch[SC.desc] ?? raw(id, SC.desc), carries: ch[SC.carries] || raw(id, SC.carries) || "all" });
    }
    if (errs.size) { flash(errs); setMsg({ text: `Nothing changed — ${[...errs.values()][0]}`, error: true }); return; }
    try {
      for (const [id, n] of renames) await api("PATCH", `/api/vsources/${id}`, { name: n });
      if (bulk.length) { const r = await api("POST", "/api/config/subs/bulk", { rows: bulk }); setMsg({ text: `buses: ${renames.length ? `${renames.length} renamed, ` : ""}${r.created} created, ${r.updated} updated${r.failures?.length ? ` · ${r.failures.join("; ")}` : ""}`, error: !!r.failures?.length }); }
      else setMsg({ text: `${renames.length} renamed` });
    } catch (x: any) { setMsg({ text: `Nothing changed — ${x.message}`, error: true }); }
  };
  return <SpreadGrid testId="cfg-subs" rows={rows} rowHeader="" hideRowHeader cols={cols} names={state} errors={errors} presets={new Map()}
    cell={(id, col) => ({ text: raw(id, col), muted: id < 0 || col === SC.routed })} onEntries={onEntries}
    extraCols={[
      { headerName: "Followers", colId: "subs", pinned: "left" as const, width: 84, valueGetter: (p: any) => (p.data.key < 0 ? "" : followers(p.data.key)) },
      { headerName: "", colId: "del", pinned: "left" as const, width: 44, cellRenderer: (p: any) => p.data.key < 0 ? null : <button className="lockbtn" title="delete" data-testid="sub-del" onClick={() => {
        if (!confirm(`Delete bus ${raw(p.data.key, "name")}?`)) return;
        deleteSource(p.data.key, raw(p.data.key, "name")).catch((e) => setMsg({ text: e.message, error: true }));
      }}>✕</button> },
    ]} />;
}

function SizePage({ state, setMsg }: any) {
  const [f, setF] = useState({ sources: state.size.sources, dests: state.size.dests, matrix: state.matrix + 1 });
  const o = state.outOfRange;
  return <div>
    <div className="cfg-size">
      <label>Sources<input type="number" min={1} max={65535} value={f.sources} data-testid="size-sources" onChange={(e) => setF({ ...f, sources: +e.target.value })} /></label>
      <label>Destinations<input type="number" min={1} max={65535} value={f.dests} data-testid="size-dests" onChange={(e) => setF({ ...f, dests: +e.target.value })} /></label>
      <label>SW-P-08 matrix<input type="number" min={1} max={16} value={f.matrix} onChange={(e) => setF({ ...f, matrix: +e.target.value })} /></label>
      <button className="primary" data-testid="size-save" onClick={async () => { try { await api("PUT", "/api/config/size", { sources: f.sources, dests: f.dests, matrix: f.matrix - 1 }); setMsg({ text: `router size set to ${f.dests} × ${f.sources}, matrix ${f.matrix}; re-reading tally` }); } catch (x: any) { setMsg({ text: x.message, error: true }); } }}>Save & re-read tally</button>
      <button onClick={() => api("POST", "/api/resync").then(() => setMsg({ text: "tally dump requested" }))}>Re-read tally</button>
    </div>
    <div className="cfg-note">
      <p>The router size is set here, not discovered: SW-P-08 has no size query. Set it to the Ultrix's configured source and destination counts (or larger). Tally for ports beyond the size is ignored and counted below.</p>
      {o.dests > 0 && <p style={{ color: "#e6a23c" }} data-testid="oor">⚠ The router reported {o.dests} crosspoint(s) outside this size (highest destination {o.maxDest + 1}, highest source {o.maxSrc + 1}). Increase the size to see them.</p>}
      <p>Driver: {state.driver?.dumpFrames ?? 0} dump frames, {state.driver?.dumpEntries ?? 0} entries, levels dumped: {(state.driver?.levelsDumped ?? []).map((l: number) => state.levels[l]).join(" ") || "none"}{state.driver?.otherMatrix ? ` · ${state.driver.otherMatrix} messages for another matrix ignored` : ""}{state.driver?.unknownCmds?.length ? ` · unknown commands received: ${state.driver.unknownCmds.join(", ")}` : ""}</p>
    </div>
  </div>;
}

/** Named, revocable API tokens for Companion decks and other clients. The secret is shown once, on create. */
function TokensPage({ setMsg }: any) {
  const [list, setList] = useState<any[]>([]); const [name, setName] = useState(""); const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);
  const load = useCallback(() => api("GET", "/api/tokens").then(setList).catch((e: any) => setMsg({ text: e.message, error: true })), [setMsg]);
  useEffect(() => { load(); }, [load]);
  const when = (t: number | null) => (t ? new Date(t).toLocaleString() : "never");
  return <div className="cfg-tokens">
    <div className="cfg-size">
      <label>Token name<input data-testid="token-name" placeholder="e.g. Companion PCR1" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (document.querySelector("[data-testid=token-create]") as HTMLButtonElement)?.click()} /></label>
      <button className="primary" data-testid="token-create" disabled={!name.trim()} onClick={async () => {
        try { const t = await api("POST", "/api/tokens", { name }); setFresh(t); setName(""); load(); setMsg({ text: `token "${t.name}" created` }); } catch (x: any) { setMsg({ text: x.message, error: true }); }
      }}>Create token</button>
    </div>
    {fresh && <div className="notice" data-testid="token-fresh"><b>Copy this token now — it won't be shown again:</b> <code className="mono" data-testid="token-secret">{fresh.token}</code>{" "}
      <button onClick={() => navigator.clipboard?.writeText(fresh.token).then(() => setMsg({ text: "copied" }))}>Copy</button> <button onClick={() => setFresh(null)}>Done</button>
      <div>Paste it into the Companion connection's <i>API token</i> field.</div></div>}
    <table className="tokens" data-testid="token-list"><thead><tr><th>Name</th><th>Token</th><th>Created</th><th>Last used</th><th></th></tr></thead>
      <tbody>{list.length ? list.map((t) => <tr key={t.id}><td>{t.name}</td><td className="mono">{t.prefix}…</td><td>{when(t.created)}</td><td>{when(t.lastUsed)}</td>
        <td><button data-testid={`token-revoke-${t.name}`} onClick={async () => { if (!confirm(`Revoke "${t.name}"? Devices using it are disconnected.`)) return; try { await api("DELETE", `/api/tokens/${t.id}`); load(); setMsg({ text: `revoked "${t.name}"` }); } catch (x: any) { setMsg({ text: x.message, error: true }); } }}>Revoke</button></td></tr>)
        : <tr><td colSpan={5} className="muted">No API tokens yet.</td></tr>}</tbody></table>
    <div className="cfg-note"><p>Each token acts as <code>&lt;user&gt;:&lt;token name&gt;</code> in the log, on locks and on takes (Companion adds <code>@&lt;panel&gt;</code>). Revoking disconnects anything using it. Companion on another computer needs the server started with <code>HOST=0.0.0.0</code>.</p></div>
  </div>;
}

function ConnPage({ state, setMsg }: any) {
  const c = state.connection;
  const [f, setF] = useState({ host: c.settings.host, port: String(c.settings.port), matrixModeSwap: c.settings.matrixModeSwap, debugFrames: c.settings.debugFrames, useSimulator: c.settings.useSimulator });
  const [busy, setBusy] = useState(false);
  const when = (t: string | null) => (t ? new Date(t).toLocaleString() : "never");
  const save = async () => {
    setBusy(true);
    try { const r = await api("PUT", "/api/config/connection", { ...f, port: f.port === "" ? 8910 : +f.port }); setMsg({ text: `saved — reconnecting to ${r.target.host}:${r.target.port}` }); }
    catch (x: any) { setMsg({ text: `Not saved — ${x.message}`, error: true }); }
    setBusy(false);
  };
  return <div>
    <div className="cfg-size">
      <label className="toggle"><input type="checkbox" data-testid="conn-sim" checked={f.useSimulator} onChange={(e) => setF({ ...f, useSimulator: e.target.checked })} /> Use built-in simulator</label>
      <label>Ultrix host / IP<input data-testid="conn-host" value={f.host} disabled={f.useSimulator} placeholder="e.g. 10.0.1.50" onChange={(e) => setF({ ...f, host: e.target.value })} onKeyDown={(e) => e.key === "Enter" && save()} /></label>
      <label>SW-P-08 port<input data-testid="conn-port" type="number" min={1} max={65535} value={f.port} disabled={f.useSimulator} placeholder="8910" onChange={(e) => setF({ ...f, port: e.target.value })} /></label>
      <label className="toggle"><input type="checkbox" data-testid="conn-swap" checked={f.matrixModeSwap} onChange={(e) => setF({ ...f, matrixModeSwap: e.target.checked })} /> Matrix-mode swap</label>
      <label className="toggle"><input type="checkbox" data-testid="conn-debug" checked={f.debugFrames} onChange={(e) => setF({ ...f, debugFrames: e.target.checked })} /> Debug frame logging</label>
      <button className="primary" data-testid="conn-save" disabled={busy} onClick={save}>Save & reconnect</button>
    </div>
    <div className="cfg-note" data-testid="conn-status">
      <p><b>Status:</b> <span className={`pill ${c.connected ? "up" : "down"}`} data-testid="conn-state">{c.connected ? "connected" : "disconnected"}</span> to {c.target.host}:{c.target.port}{c.simulator ? " (built-in simulator)" : ""}</p>
      <p>Last connected: {when(c.lastConnectAt)} · Last disconnect: {when(c.lastDisconnectAt)}</p>
      <p data-testid="conn-error">Last error: {c.lastError ? <span style={{ color: "#e6a23c" }}>{c.lastError} ({when(c.lastErrorAt)})</span> : "none"}</p>
      <p>Saving applies immediately: the driver disconnects, connects to the new target and re-reads the tally. These settings are stored in the database and override <code>ROUTER_HOST</code>/<code>ROUTER_PORT</code>/<code>MATRIX_MODE_SWAP</code>/<code>SWP08_DEBUG</code>, which only seed the first start.
        Matrix-mode swap exchanges the matrix/level bytes (try it if routes land on the wrong level). Debug logging prints every frame to the server console and keeps the last frames at <code>/api/debug/frames</code>.</p>
    </div>
  </div>;
}

function Side({ state, alerts, clear }: any) {
  const div: string[] = state.diverged;
  const vdFor = (d: number, l: number) => state.vdests.find((v: any) => v.levels[l] === d)?.name ?? `dest ${d + 1}`;
  return <aside>
    <h3>Diverged routes ({div.length})</h3>
    {div.map((k) => { const [d, l] = k.split(":").map(Number); return <div key={k} className="alert">
      {vdFor(d, l)} {state.levels[l]}: now {reverseName(state, l, state.tally[l][d]).name}, wants {vsName(state, state.subs[k])}
      <div><button onClick={() => api("POST", `/api/divergence/${d}/${l}`, { action: "reassert" })}>Reassert</button> <button onClick={() => api("POST", `/api/divergence/${d}/${l}`, { action: "release" })}>Release</button></div></div>; })}
    {Object.entries(state.sysRoutes ?? {}).some(([, x]: any) => x.diverged) && <><h3>Diverged system routes</h3>
      {Object.entries(state.sysRoutes).filter(([, x]: any) => x.diverged).map(([k, x]: any) => { const [d, l] = k.split(":").map(Number); return <div key={k} className="alert" data-testid="sys-diverged">{vdFor(d, l)} {state.levels[l]}: wants {x.name} via {x.path}, now {srcName(state, l, state.tally[l][d]).name}</div>; })}</>}
    <h3>Alerts <button style={{ fontSize: 10, padding: "0 6px" }} onClick={clear}>clear</button></h3>
    {alerts.map((a: any, i: number) => <div key={i} className={`alert ${a.severity}`} data-testid="alert">{new Date(a.ts).toLocaleTimeString()} {a.message}{a.count > 1 && <b className="count" title="repeated">×{a.count}</b>}
      {a.levelNames?.length > 1 && <details><summary>{a.levelNames.length} levels</summary>{a.levelNames.join(" ")}</details>}</div>)}
    <h3>Legend</h3>
    <div className="legend"><span className="xc sub srcsub"><b className="src">SRC</b> source</span><span className="xc sub"><b className="vs">VIRT</b> virtual</span><span className="xc sub bussub"><b className="sub">BUS</b> bus<span className="under">→ source</span></span><span className="xc unmapped">#n unmapped</span><span className="xc div">diverged</span><span className="xc pend">⏳ pending</span><span className="xc preset">queued</span><span className="xc err">invalid</span></div>
    <h3>Keyboard shortcuts</h3>
    <dl className="keys"><dt>Enter</dt><dd>queue (or route, in Direct)</dd><dt>Ctrl+⏎</dt><dd>TAKE queued</dd><dt>Esc</dt><dd>cancel edit</dd><dt>Shift+click / arrows</dt><dd>select range</dd><dt>Ctrl+C / Ctrl+V</dt><dd>copy / paste (Excel TSV)</dd><dt>Ctrl+D</dt><dd>fill down</dd><dt>Del</dt><dd>clear the cell, then Enter</dd><dt>@name</dt><dd>force a name</dd></dl>
  </aside>;
}

const TSL_PORTS: Record<string, Record<string, number>> = { "3.1": { udp: 4490, tcp: 5727 }, "5.0": { udp: 4492, tcp: 5729 } };
const blankDev = () => ({ name: "", enabled: true, protocol: "5.0", transport: "udp", direction: "in", host: "", port: 4492, listenPort: 4492, screen: 0, brightness: 3, pgmBit: 1, pvwBit: 2, timeoutS: 0, refreshS: 3, txGapMs: 5, inMap: [] as any[], outMap: [] as any[], outTransport: "udp", sendTally: true, outUsesInMap: true, inFrom: "" });
const CARBONITE_RX: Record<string, number> = { "3.1": 5727, "5.0": 5728 }; // Carbonite accepts TSL names on TCP 5727 (3.1) / 5728 (5)
const ago = (t: number | null) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 1000))} s ago` : "never");
function tslPill(s: any) {
  if (!s) return null;
  const parts: any[] = [];
  if (!s.enabled) return <span className="pill down" data-testid={`tsl-status-${s.name}`}>disabled</span>;
  if (s.in) parts.push(<span key="i" className={`pill ${s.in.error ? "down" : s.in.online ? "up" : "idle"}`} title={s.in.error ?? `listening on ${s.in.port ?? "?"} · last ${ago(s.in.lastRx)}`}>IN {s.in.error ? "error" : s.in.online ? "receiving" : `listening :${s.in.port ?? "?"}`}</span>);
  if (s.out) parts.push(<span key="o" className={`pill ${s.out.error ? "down" : s.out.connected ? "up" : "idle"}`} title={s.out.error ?? `last sent ${ago(s.out.lastTx)}`}>OUT {s.out.error ? "error" : s.out.connected ? "sending" : "connecting"}</span>);
  return <span data-testid={`tsl-status-${s.name}`}>{parts}</span>;
}
function MapEditor({ label, rows, onChange, state, testId, showMe }: any) {
  const set = (i: number, k: string, v: any) => onChange(rows.map((r: any, j: number) => (j === i ? { ...r, [k]: v } : r)));
  const routers: any[] = state.routers ?? [];
  const meOn = !!showMe && state.settings?.tallySplit === "perMe";
  const meN = Math.max(2, state.atemMes ?? 0, ...rows.map((r: any) => (r.me ?? -1) + 1));
  const destsOf = (router: number) => (state.routerStates?.[router]?.vdests ?? (router === 1 ? state.vdests : [])) as any[];
  return <div className="tsl-map" data-testid={testId}>
    <h4>{label}</h4>
    <table className="tokens"><thead><tr><th>TSL address</th>{routers.length > 1 && <th>Router</th>}<th>Destination</th>{meOn && <th>M/E</th>}<th></th></tr></thead><tbody>
      {rows.map((r: any, i: number) => <tr key={i}>
        <td><input type="number" min={0} value={r.addr} data-testid={`${testId}-addr-${i}`} onChange={(e) => set(i, "addr", e.target.value === "" ? "" : +e.target.value)} /></td>
        {routers.length > 1 && <td><select value={r.router ?? 1} data-testid={`${testId}-router-${i}`} onChange={(e) => onChange(rows.map((x: any, j: number) => (j === i ? { ...x, router: +e.target.value, vdest: "" } : x)))}>{routers.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></td>}
        <td><select value={r.vdest ?? ""} data-testid={`${testId}-dest-${i}`} onChange={(e) => set(i, "vdest", +e.target.value)}><option value="">—</option>{destsOf(r.router ?? 1).map((v: any) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></td>
        {meOn && <td><select value={r.me ?? ""} data-testid={`${testId}-me-${i}`} title="Which M/E's program / preview this address carries" onChange={(e) => set(i, "me", e.target.value === "" ? null : +e.target.value)}><option value="">{state.settings?.tallyMes?.length ? "Selected M/Es" : "All M/Es"}</option>{Array.from({ length: meN }, (_, k) => <option key={k} value={k}>M/E {k + 1}</option>)}</select></td>}
        <td><button className="lockbtn" onClick={() => onChange(rows.filter((_: any, j: number) => j !== i))}>✕</button></td></tr>)}
    </tbody></table>
    <button data-testid={`${testId}-add`} onClick={() => { const last = rows[rows.length - 1]; onChange([...rows, { addr: last && last.addr !== "" ? +last.addr + 1 : 1, router: last?.router ?? 1, me: last?.me ?? null, vdest: "" }]); }}>+ Row</button>
  </div>;
}
function TslPage({ state, setMsg }: any) {
  const [list, setList] = useState<any[]>([]); const [edit, setEdit] = useState<any | null>(null); const [seen, setSeen] = useState<any[]>([]);
  const load = useCallback(() => api("GET", "/api/tsl/devices").then((r: any) => setList(r.devices)).catch((e: any) => setMsg({ text: e.message, error: true })), [setMsg]);
  useEffect(() => { load(); }, [load, state.tsl?.length]);
  useEffect(() => {
    if (!edit?.id || edit.direction === "out") { setSeen([]); return; }
    const f = () => api("GET", `/api/tsl/devices/${edit.id}/seen`).then(setSeen).catch(() => {}); f(); const t = setInterval(f, 1000); return () => clearInterval(t);
  }, [edit?.id, edit?.direction]);
  const status = (id: number) => state.tsl?.find((s: any) => s.id === id);
  const F = (k: string, v: any) => setEdit((e: any) => {
    const n = { ...e, [k]: v };
    const carb = n.name.toLowerCase().includes("carbonite");
    if ((k === "transport") && e.direction !== "both") n.outTransport = n.transport;
    if (k === "protocol" || k === "transport") { const def = TSL_PORTS[n.protocol][n.transport], old = TSL_PORTS[e.protocol][e.transport]; if (+e.listenPort === old) n.listenPort = def; }
    if (k === "direction") { n.sendTally = v !== "both"; if (v === "both") n.outUsesInMap = true; if (v === "both" && carb) n.outTransport = "tcp"; if (v !== "both") n.outTransport = n.transport; }
    const outDef = (x: any) => x.direction === "both" && x.name.toLowerCase().includes("carbonite") && x.outTransport === "tcp" ? CARBONITE_RX[x.protocol] : TSL_PORTS[x.protocol][x.outTransport];
    if (["protocol", "transport", "outTransport", "direction", "name"].includes(k) && (+e.port === outDef(e) || +e.port === TSL_PORTS[e.protocol][e.outTransport] || k === "direction")) n.port = outDef(n);
    if ((k === "protocol" || k === "name") && n.protocol === "3.1" && carb) { n.pgmBit = 2; n.pvwBit = 1; }
    return n;
  });
  const save = async () => {
    const body = { ...edit, inMap: edit.inMap.filter((m: any) => m.addr !== "" && m.vdest !== "").map((m: any) => ({ ...m, router: m.router ?? 1 })), outMap: edit.outMap.filter((m: any) => m.addr !== "" && m.vdest !== "").map((m: any) => ({ ...m, router: m.router ?? 1 })) };
    try { const d = edit.id ? await api("PUT", `/api/tsl/devices/${edit.id}`, body) : await api("POST", "/api/tsl/devices", body); setEdit(d); load(); setMsg({ text: `saved ${d.name}` }); }
    catch (x: any) { setMsg({ text: `Not saved — ${x.message}`, error: true }); }
  };
  const ins = edit && edit.direction !== "out", outs = edit && edit.direction !== "in";
  return <div className="tsl-page" data-testid="tsl-page">
    <table className="tokens" data-testid="tsl-list"><thead><tr><th>Name</th><th>Protocol</th><th>Direction</th><th>IP</th><th>Port</th><th>Status</th><th></th></tr></thead>
      <tbody>{list.length ? list.map((d) => <tr key={d.id} className={edit?.id === d.id ? "on" : ""} data-testid={`tsl-row-${d.name}`}>
        <td>{d.name}</td><td>TSL {d.protocol} {d.direction === "both" && d.outTransport !== d.transport ? `${d.transport.toUpperCase()} in / ${d.outTransport.toUpperCase()} out` : (d.direction === "out" ? d.outTransport : d.transport).toUpperCase()}</td><td>{d.direction}</td><td className="mono">{d.host || "any"}</td>
        <td className="mono">{d.direction !== "out" ? `in :${d.listenPort}` : ""}{d.direction === "both" ? " · " : ""}{d.direction !== "in" ? `out :${d.port}` : ""}</td><td>{tslPill(status(d.id))}</td>
        <td><button data-testid={`tsl-edit-${d.name}`} onClick={() => setEdit(JSON.parse(JSON.stringify(d)))}>Edit</button> <button data-testid={`tsl-del-${d.name}`} onClick={async () => { if (!confirm(`Delete ${d.name}?`)) return; await api("DELETE", `/api/tsl/devices/${d.id}`).catch((e: any) => setMsg({ text: e.message, error: true })); if (edit?.id === d.id) setEdit(null); load(); }}>✕</button></td></tr>)
        : <tr><td colSpan={7} className="muted">No TSL devices.</td></tr>}</tbody></table>
    <p><button className="primary" data-testid="tsl-add" onClick={() => setEdit(blankDev())}>Add device</button></p>
    {edit && <div className="tsl-edit" data-testid="tsl-editor">
      <div className="tsl-actions" data-testid="tsl-actions"><button className="primary" data-testid="tsl-save" onClick={save}>Save</button> <button onClick={() => setEdit(null)}>Close</button> <span className="muted">{edit.id ? `Editing ${edit.name}` : "New device"}</span></div>
      <div className="cfg-size">
        <label>Name<input data-testid="tsl-name" value={edit.name} onChange={(e) => F("name", e.target.value)} /></label>
        <label>Protocol<select data-testid="tsl-protocol" value={edit.protocol} onChange={(e) => F("protocol", e.target.value)}><option value="5.0">TSL 5.0</option><option value="3.1">TSL 3.1</option></select></label>
        <label>{edit.direction === "both" ? "Tally-in transport" : "Transport"}<select data-testid="tsl-transport" value={edit.transport} onChange={(e) => F("transport", e.target.value)}><option value="udp">UDP</option><option value="tcp">TCP</option></select></label>
        <label>Direction<select data-testid="tsl-direction" value={edit.direction} onChange={(e) => F("direction", e.target.value)}><option value="in">In (tally from device)</option><option value="out">Out (UMD + tally to device)</option><option value="both">Both</option></select></label>
        {outs && <label>{edit.direction === "both" ? "Send names to IP" : "Device IP"}<input data-testid="tsl-host" value={edit.host} placeholder="e.g. 10.0.1.60" onChange={(e) => F("host", e.target.value)} /></label>}
        {ins && <label title="Only accept tally from this source IP. Leave blank to accept from any IP — a Carbonite sends from its FRAME IP, not the panel IP.">Accept tally from IP<input data-testid="tsl-infrom" value={edit.inFrom ?? ""} placeholder="any" onChange={(e) => F("inFrom", e.target.value)} /></label>}
        {ins && <label>Listen port<input data-testid="tsl-listen" type="number" value={edit.listenPort} onChange={(e) => F("listenPort", +e.target.value)} /></label>}
        {edit.direction === "both" && <label>Out transport<select data-testid="tsl-outtransport" value={edit.outTransport} onChange={(e) => F("outTransport", e.target.value)}><option value="udp">UDP</option><option value="tcp">TCP</option></select></label>}
        {outs && <label>Device port<input data-testid="tsl-port" type="number" value={edit.port} onChange={(e) => F("port", +e.target.value)} /></label>}
        {outs && <label className="toggle"><input type="checkbox" data-testid="tsl-sendtally" checked={edit.sendTally} onChange={(e) => F("sendTally", e.target.checked)} /> Send tally out</label>}
        {edit.direction === "both" && <label className="toggle"><input type="checkbox" data-testid="tsl-samemap" checked={edit.outUsesInMap} onChange={(e) => F("outUsesInMap", e.target.checked)} /> UMD names on tally-in addresses</label>}
        <label className="toggle"><input type="checkbox" data-testid="tsl-enabled" checked={edit.enabled} onChange={(e) => F("enabled", e.target.checked)} /> Enabled</label>
      </div>
      <div className="cfg-size">
        {edit.protocol === "3.1" && <><label>Program = tally<select data-testid="tsl-pgmbit" value={edit.pgmBit} onChange={(e) => F("pgmBit", +e.target.value)}>{[1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></label>
          <label>Preview = tally<select data-testid="tsl-pvwbit" value={edit.pvwBit} onChange={(e) => F("pvwBit", +e.target.value)}>{[1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></label></>}
        {outs && edit.protocol === "5.0" && <label>Screen<input type="number" data-testid="tsl-screen" value={edit.screen} onChange={(e) => F("screen", +e.target.value)} /></label>}
        {outs && <label>Brightness<select value={edit.brightness} onChange={(e) => F("brightness", +e.target.value)}>{[0, 1, 2, 3].map((n) => <option key={n}>{n}</option>)}</select></label>}
        {outs && <label>Refresh (s)<input type="number" min={1} value={edit.refreshS} onChange={(e) => F("refreshS", +e.target.value)} /></label>}
        {outs && <label title="Pause between TSL packets. Each name is its own packet/write; raise to 10–20 ms if a display drops names.">Packet gap (ms)<input type="number" min={0} max={500} data-testid="tsl-txgap" value={edit.txGapMs ?? 5} onChange={(e) => F("txGapMs", +e.target.value)} /></label>}
        {ins && <label>Offline after (s, 0 = never)<input type="number" min={0} data-testid="tsl-timeout" value={edit.timeoutS} onChange={(e) => F("timeoutS", +e.target.value)} /></label>}
      </div>
      <div className="tsl-maps">
        {ins && <MapEditor label="Tally in: address → destination" rows={edit.inMap} onChange={(r: any) => F("inMap", r)} state={state} testId="tsl-inmap" showMe={edit.direction === "both" && edit.outUsesInMap} />}
        {outs && !(edit.direction === "both" && edit.outUsesInMap) && <MapEditor label="UMD out: address → destination" rows={edit.outMap} onChange={(r: any) => F("outMap", r)} state={state} testId="tsl-outmap" showMe />}
        {ins && edit.id && <div className="tsl-map"><h4>Received ({seen.length})</h4><div className="tsl-tablewrap" data-testid="tsl-seen-box"><table className="tokens" data-testid="tsl-seen"><thead><tr><th>Address</th><th>Tally</th><th>Text</th><th>From</th><th>Destination</th></tr></thead><tbody>
          {seen.length ? seen.map((r) => <tr key={r.addr}><td className="mono">{r.addr}</td><td>{r.pgm && <i className="tl pgm" />}{r.pvw && <i className="tl pvw" />}</td><td>{r.text}</td><td className="mono">{r.from}</td>
            <td>{r.vdest != null ? ((state.routerStates?.[r.router ?? 1]?.vdests ?? state.vdests).find((v: any) => v.id === r.vdest)?.name ?? `VD ${r.vdest}`) + ((state.routers?.length ?? 1) > 1 ? ` (${(state.routers ?? []).find((x: any) => x.id === (r.router ?? 1))?.name ?? ""})` : "") : <button onClick={() => F("inMap", [...edit.inMap, { addr: r.addr, router: 1, vdest: "" }])}>Map…</button>}</td></tr>) : <tr><td colSpan={5} className="muted">Nothing received.</td></tr>}</tbody></table></div></div>}
      </div>
      {outs && edit.id && <OutDiag id={edit.id} setMsg={setMsg} />}
    </div>}
    <PacketLog setMsg={setMsg} />
  </div>;
}
function OutDiag({ id, setMsg }: any) {
  const [o, setO] = useState<any>(null);
  useEffect(() => { let on = true; const f = () => api("GET", `/api/tsl/devices/${id}/out`).then((x) => on && setO(x)).catch(() => {}); f(); const t = setInterval(f, 1000); return () => { on = false; clearInterval(t); }; }, [id]);
  if (!o) return null;
  return <div className="tsl-map" data-testid="tsl-out-diag"><h4>Names out: {o.transport.toUpperCase()} {o.target} · <span data-testid="tsl-out-state">{o.state}</span>
    <button style={{ marginLeft: 8 }} data-testid="tsl-resend" onClick={async () => { try { setO(await api("POST", `/api/tsl/devices/${id}/resend`)); setMsg("all names resent"); } catch (x: any) { setMsg(x.message); } }}>Resend all names</button></h4>
    <div data-testid="tsl-out-reason" style={{ fontWeight: 600, color: o.ok ? "#2e7d32" : "#c62828", margin: "4px 0" }}>{o.ok ? "✓ " : "⚠ "}{o.reason}</div>
    <div className="muted">{o.packets} packets · {o.bytes} bytes · {o.reconnects} reconnects · {o.errors} errors · refresh every {o.refreshS} s · gap {o.txGapMs} ms{o.connectedAt ? ` · connected ${ago(o.connectedAt)}` : ""}{o.lastError ? ` · last error: ${o.lastError} (${ago(o.lastErrorAt)})` : ""}</div>
    <div className="tsl-tablewrap"><table className="tokens" data-testid="tsl-out-names"><thead><tr><th>Address</th><th>Name sent</th><th>Tally</th><th>Last sent</th></tr></thead><tbody>
      {o.names.length ? o.names.map((n: any) => <tr key={n.addr}><td className="mono">{n.addr}</td><td className="mono">{JSON.stringify(n.text)}</td><td>{n.tally ?? ""}</td><td>{ago(n.ts)}</td></tr>) : <tr><td colSpan={4} className="muted">Nothing sent yet.</td></tr>}
    </tbody></table></div></div>;
}
function PacketLog({ setMsg }: any) {
  const [log, setLog] = useState<any>({ entries: [], monitors: [], listening: [] }); const [mt, setMt] = useState("udp"); const [mp, setMp] = useState("");
  const f = useCallback(() => api("GET", "/api/tsl/log").then(setLog).catch(() => {}), []);
  useEffect(() => { f(); const t = setInterval(f, 1000); return () => clearInterval(t); }, [f]);
  const err = (e: any) => setMsg({ text: e.message, error: true });
  return <div className="tsl-map" data-testid="tsl-log">
    <h4>Packet log — every TSL packet received on any port, matched or not</h4>
    <p className="muted">Listening on: {[...log.listening, ...log.monitors.map((m: any) => ({ ...m, mon: true }))].map((l: any) => `${l.transport.toUpperCase()} ${l.port}${l.mon ? " (monitor)" : ""}${l.error ? ` — ${l.error}` : ""}`).join(", ") || "nothing"}</p>
    <p>Monitor an extra port: <select data-testid="tsl-mon-transport" value={mt} onChange={(e) => setMt(e.target.value)}><option value="udp">UDP</option><option value="tcp">TCP</option></select>
      <input data-testid="tsl-mon-port" type="number" placeholder="port" value={mp} onChange={(e) => setMp(e.target.value)} style={{ width: 90 }} />
      <button data-testid="tsl-mon-add" onClick={() => api("POST", "/api/tsl/monitors", { transport: mt, port: +mp }).then(f).catch(err)}>Listen</button>{" "}
      {log.monitors.map((m: any) => <button key={`${m.transport}${m.port}`} onClick={() => api("DELETE", `/api/tsl/monitors/${m.transport}/${m.port}`).then(f).catch(err)}>stop {m.transport.toUpperCase()} {m.port} ✕</button>)}
      {" "}<button data-testid="tsl-log-clear" onClick={() => api("DELETE", "/api/tsl/log").then(f).catch(err)}>Clear log</button></p>
    <div className="tsl-tablewrap" data-testid="tsl-log-box"><table className="tokens"><thead><tr><th>Time</th><th>On</th><th>From</th><th>Bytes</th><th>Protocol</th><th>Addresses</th><th>Device</th></tr></thead><tbody>
      {log.entries.length ? log.entries.slice(0, 100).map((e: any, i: number) => <tr key={i}><td className="mono">{new Date(e.ts).toLocaleTimeString()}</td><td className="mono">{e.listener}</td><td className="mono">{e.from}</td><td>{e.bytes}</td><td>{e.proto}</td><td className="mono">{e.addrs.join(", ")}</td><td>{e.matched.length ? e.matched.join(", ") : <span className="muted">unmatched</span>}</td></tr>)
        : <tr><td colSpan={7} className="muted">Nothing received yet.</td></tr>}</tbody></table></div>
  </div>;
}
function SettingsPage({ state, setMsg }: any) {
  const on = !!state.settings?.reassertSysRoutes;
  const split = state.settings?.tallySplit === "perMe", mes: number[] = state.settings?.tallyMes ?? [], n = Math.max(2, state.atemMes ?? 0);
  const put = (b: any) => api("PUT", "/api/settings", b).catch((x: any) => setMsg({ text: x.message, error: true }));
  const picked = (i: number) => !mes.length || mes.includes(i);
  const toggle = (i: number) => { const cur = Array.from({ length: n }, (_, k) => k).filter(picked); const next = cur.includes(i) ? cur.filter((k) => k !== i) : [...cur, i].sort((a, b) => a - b); if (next.length) put({ tallyMes: next.length === n ? [] : next }); };
  return <div className="tsl-page" data-testid="settings-page">
    <div className="cfg-size" data-testid="set-tally">
      <label title="Combined: any M/E's program / preview is tally. Per M/E: the M/Es ticked here drive the shared tally (Tally page, grid), and each TSL out row can pick its own M/E.">ATEM tally <select data-testid="set-tally-split" value={split ? "perMe" : "combined"} onChange={(e) => put({ tallySplit: e.target.value })}><option value="combined">Combined</option><option value="perMe">Per M/E</option></select></label>
      {split && Array.from({ length: n }, (_, i) => <label key={i} className="toggle" title={`M/E ${i + 1} drives the shared tally`}><input type="checkbox" data-testid={`set-tally-me-${i}`} checked={picked(i)} onChange={() => toggle(i)} /> M/E {i + 1}</label>)}
    </div>
    <label className="toggle" title="When a hop of a system route (a take across tie lines) is changed on the device or by another controller, send it again automatically. Limited to 3 times a minute per route, then it is flagged and left alone. Off: the route is only flagged as diverged.">
      <input type="checkbox" data-testid="set-reassert" checked={on} onChange={(e) => api("PUT", "/api/settings", { reassertSysRoutes: e.target.checked }).then(() => setMsg({ text: `Reassert system routes: ${e.target.checked ? "on" : "off"}` })).catch((x: any) => setMsg({ text: x.message, error: true }))} /> Reassert system routes changed outside Nexus Control</label>
  </div>;
}
function TallyPage({ state, setMsg }: any) {
  const [q, setQ] = useState("");
  const st = state.srcTally ?? {}, ov = state.overrides ?? {};
  const list = state.vsources.filter((v: any) => v.name.toLowerCase().includes(q.toLowerCase()));
  const set = (id: number, s: string | null) => api("PUT", `/api/tally/override/${id}`, { state: s }).catch((e: any) => setMsg({ text: e.message, error: true }));
  const n = Object.keys(ov).length;
  const perMe = state.settings?.tallySplit === "perMe", meMaps: any[] = perMe ? Array.from({ length: Math.max(2, state.atemMes ?? 0) }, (_, i) => state.srcTallyMe?.[i] ?? {}) : [], meSel: number[] = state.settings?.tallyMes ?? [];
  const dots = (t?: string) => <>{(t === "pgm" || t === "both") && <i className="tl pgm" />}{(t === "pvw" || t === "both") && <i className="tl pvw" />}</>;
  return <div className="tally-page" data-testid="tally-page">
    <div className="cfg-size"><input placeholder="filter sources" value={q} onChange={(e) => setQ(e.target.value)} />
      <button data-testid="tally-clear" disabled={!n} onClick={() => api("DELETE", "/api/tally/override").then(() => setMsg({ text: "overrides cleared" }))}>Clear overrides{n ? ` (${n})` : ""}</button>
      <span className="muted">{Object.values(st).filter((x) => x !== "pvw").length} program · {Object.values(st).filter((x) => x !== "pgm").length} preview</span></div>
    <table className="tokens tally"><thead><tr><th>Source</th><th>UMD</th><th>Tally</th>{meMaps.map((_, i) => <th key={i} className="me-col" title={!meSel.length || meSel.includes(i) ? `M/E ${i + 1}: drives the Tally column` : `M/E ${i + 1}: TSL out rows only`}>M/E {i + 1}</th>)}<th>Force</th></tr></thead><tbody>
      {list.map((v: any) => <tr key={v.id} data-testid={`tally-row-${v.name}`}>
        <td><span className={`k ${badgeKind(v)}`}>{({ src: "SRC", vs: "VIRT", sub: "BUS" } as any)[badgeKind(v)]}</span> {v.name}</td>
        <td className="muted">{v.kind === "bus" ? `→ ${underName(state, v.id, v.carries?.[0] ?? 0) ?? "—"}` : v.umd || v.name}</td>
        <td data-testid={`tally-state-${v.name}`} data-tally={st[v.id] ?? "off"}>{dots(st[v.id])}</td>
        {meMaps.map((m, i) => <td key={i} className="me-col" data-testid={`tally-me-${i}-${v.name}`} data-tally={m[v.id] ?? "off"}>{dots(m[v.id])}</td>)}
        <td className="force">{(["pgm", "pvw", "off"] as const).map((s) => <button key={s} className={ov[v.id] === s ? `on f-${s}` : ""} data-testid={`force-${s}-${v.name}`} onClick={() => set(v.id, ov[v.id] === s ? null : s)}>{s.toUpperCase()}</button>)}</td></tr>)}
    </tbody></table>
  </div>;
}
