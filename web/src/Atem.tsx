// ATEM switcher page (one ATEM router): program / preview / cut / auto per M/E, multiviewer windows, record the routing
// to a macro and the ATEM Software Control XML tool. Aux and audio routing are on the routing grid.
import { useRef, useState } from "react";
import { api } from "./api";
import { routerPill } from "./Routers";

type Msg = (m: { text: string; error?: boolean }) => void;
type AtemTab = "switcher" | "multiview" | "macro";
const inName = (a: any, id: number) => a.inputs.find((i: any) => i.id === id)?.long ?? (id === -1 ? "—" : `#${id}`);
export function saveFile(name: string, text: string) { const el = document.createElement("a"); el.href = URL.createObjectURL(new Blob([text], { type: "application/xml" })); el.download = name; el.click(); }

export function AtemPage({ state, info, setMsg }: { state: any; info: any; setMsg: Msg }) {
  const [tab, setTabRaw] = useState<AtemTab>(() => (localStorage.getItem("atem.tab") as AtemTab) || "switcher");
  const setTab = (t: AtemTab) => { setTabRaw(t); try { localStorage.setItem("atem.tab", t); } catch { /* private mode */ } };
  const a = state.atem; const rid = state.routerId;
  const act = (path: string, body: any, ok?: string) => api("POST", `/api/routers/${rid}/atem/${path}`, body).then((r) => { if (ok) setMsg({ text: ok }); return r; }).catch((e) => { setMsg({ text: e.message, error: true }); });
  const T = (id: AtemTab, l: string) => <button className={tab === id ? "on" : ""} data-testid={`atem-tab-${id}`} onClick={() => setTab(id)}>{l}</button>;
  return <div className="tsl-page atem-page" data-testid="atem-page">
    <div className="bmd-head"><b>{state.routerName}</b> {info && routerPill(info)} <span className="muted">{a ? a.model : ""}</span></div>
    <div className="bmd-tools"><span className="seg">{T("switcher", "Switcher")}{T("multiview", "Multiview")}{T("macro", "Macro & XML")}</span>
      {a && <button title="Save the switcher's current settings as its startup state (ATEM Software Control: Save Startup State)" onClick={() => confirm(`Save the current state of ${state.routerName} as its startup state?`) && act("save-startup", {}, "startup state saved")}>Save startup state</button>}</div>
    {!a ? <div className="cfg-note">{state.device?.enabled === false ? "Disabled." : state.device?.status?.error ? `Not connected: ${state.device.status.error}` : "Connecting…"}</div>
      : tab === "switcher" ? <AtemSwitcher a={a} act={act} />
      : tab === "multiview" ? <AtemMultiview a={a} act={act} />
      : <MacroXml state={state} act={act} setMsg={setMsg} />}
  </div>;
}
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
function AtemMultiview({ a, act }: any) {
  const mvSrc = a.inputs.filter((i: any) => i.mv);
  return <div className="atem-aux" data-testid="atem-mv">
    {a.multiviewers.map((mv: any) => <div key={mv.index}><h4>Multiviewer {mv.index + 1}</h4><div className="mvgrid" data-testid={`atem-mv-${mv.index + 1}`}>{mv.windows.map((w: any) => <label key={w.index}><span className="muted">{w.index + 1}</span>
      <select data-testid={`atem-mv-${mv.index + 1}-${w.index + 1}`} value={w.source} onChange={(e) => act("multiview", { mv: mv.index, window: w.index, input: +e.target.value })}>{!mvSrc.some((i: any) => i.id === w.source) && <option value={w.source}>{inName(a, w.source)}</option>}{mvSrc.map((i: any) => <option key={i.id} value={i.id}>{i.long}</option>)}</select></label>)}</div></div>)}
  </div>;
}
function MacroXml({ state, act, setMsg }: any) {
  const a = state.atem; const used = new Set(a.macros.filter((m: any) => m.used).map((m: any) => m.index));
  const [idx, setIdx] = useState(() => { for (let i = 0; i < a.macros.length; i++) if (!used.has(i)) return i; return 0; });
  const [name, setName] = useState("Routing"); const [over, setOver] = useState(false);
  const [file, setFile] = useState<{ name: string; xml: string } | null>(null);
  const inp = useRef<HTMLInputElement>(null);
  return <div className="bulk" data-testid="atem-tools">
    <div className="bulk-card macro-rec" data-testid="macro-card"><h4>Record to macro</h4>
      <span className="muted">Aux sources and every audio output pair as they are now, recorded into a macro on the switcher.</span>
      <label>Slot <select data-testid="macro-index" value={idx} onChange={(e) => setIdx(+e.target.value)}>{a.macros.map((m: any) => <option key={m.index} value={m.index}>{m.index + 1}{m.used ? ` · ${m.name}` : ""}</option>)}</select></label>
      <label>Name <input data-testid="macro-name" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="toggle"><input type="checkbox" checked={over} onChange={(e) => setOver(e.target.checked)} /> Overwrite a used slot</label>
      <button className="primary" data-testid="macro-record" disabled={!name.trim()} onClick={async () => { const r = await act("macro", { index: idx, name, overwrite: over }); if (r) setMsg({ text: `macro ${r.index + 1} "${r.name}" recorded with ${r.sent} commands` }); }}>Record</button></div>
    <div className="bulk-card" data-testid="xml-card"><h4>ATEM Software Control XML</h4>
      <span className="muted">Apply a saved file's audio routing to this router (through the routing engine, like typing it in the grid), or write the current routing into a file for a switcher that is not live.</span>
      <button data-testid="xml-open" onClick={() => inp.current?.click()}>Open XML file…</button>
      <input ref={inp} type="file" accept=".xml,application/xml,text/xml" style={{ display: "none" }} data-testid="xml-file" onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setFile({ name: f.name, xml: await f.text() }); }} />
      {file && <span className="mono muted" data-testid="xml-name">{file.name} · {(file.xml.length / 1024).toFixed(0)} KB</span>}
      <button data-testid="xml-apply" disabled={!file} onClick={async () => { try { const r = await api("POST", `/api/routers/${state.routerId}/atem/xml-to-router`, { xml: file!.xml }); setMsg({ text: `${r.routed} routed, ${r.same} unchanged${r.skipped.length ? ` · skipped ${r.skipped.length}: ${r.skipped.slice(0, 5).join(", ")}${r.skipped.length > 5 ? " …" : ""}` : ""}`, error: r.skipped.length > 0 }); } catch (x: any) { setMsg({ text: x.message, error: true }); } }}>Apply file to router</button>
      <button data-testid="xml-export" disabled={!file} title="The opened file with its audio routing replaced by the router's current routing" onClick={async () => { try { const r = await api("POST", `/api/routers/${state.routerId}/atem/xml-from-router`, { xml: file!.xml }); saveFile(file!.name.replace(/\.xml$/i, "") + "-routing.xml", r.xml); setMsg({ text: `${r.changed} routes written${r.notInFile ? ` · ${r.notInFile} outputs not in the file` : ""}` }); } catch (x: any) { setMsg({ text: x.message, error: true }); } }}>Export router routing to file</button></div>
  </div>;
}
