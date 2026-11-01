import { useEffect, useMemo, useRef, useState, forwardRef } from "react";
import { AgGridReact, CustomCellEditorProps } from "ag-grid-react";
import { themeQuartz, colorSchemeDark, ColDef, GridApi } from "ag-grid-community";
import { BADGE, Col, Entry, NameState, suggest, parseClipboard, pasteEntries, fillDown, Suggestion } from "./routing";

export const theme = themeQuartz.withPart(colorSchemeDark).withParams({ fontSize: 12, rowHeight: 28, headerHeight: 30, spacing: 4, fontFamily: "var(--ui-font)" });

export interface CellView { text: string; value?: string; sub?: string; subKind?: "src" | "vs" | "sub"; under?: string; title?: string; diverged?: boolean; pending?: boolean; lock?: "lock" | "protect"; muted?: boolean; unmapped?: boolean; nolvl?: boolean; port?: string; /** TSL tally of the source shown */ tally?: "pgm" | "pvw" | "both" }
export interface GridCol { id: Col; header: string; pinned?: boolean; width?: number; editable?: boolean; suggest?: boolean; placeholder?: string }
export const ck = (row: number, col: Col) => `${row}|${col}`;

/** Type-ahead cell editor: suggestions for physical + virtuals; Enter accepts the highlighted match. */
const SourceEditor = forwardRef((p: CustomCellEditorProps & { names: NameState; exclude?: string; noSuggest?: boolean; placeholder?: string; commit: (text: string) => void }, _ref) => {
  const start = p.eventKey && p.eventKey.length === 1 ? p.eventKey : p.eventKey === "Backspace" || p.eventKey === "Delete" ? "" : String(p.initialValue ?? "");
  const [text, setText] = useState(start);
  // Only an actual edit commits; opening a cell and leaving it untouched must not re-take.
  const edited = useRef(!!(p.eventKey && p.eventKey.length === 1));
  // The editor commits itself when it closes (Enter/Tab/click-away), not via the grid's valueSetter: the grid skips the
  // setter when the typed value equals the cell's current value, which silently dropped re-takes on the All-levels column.
  const final = useRef(start), escaped = useRef(false);
  useEffect(() => () => { if (edited.current && !escaped.current) p.commit(final.current); }, []);
  const sugg = useMemo(() => (p.noSuggest ? [] : suggest(text, p.names, 8).filter((s) => s.label !== p.exclude)), [text, p.names]);
  const [hi, setHi] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const autoHi = text.trim() && !/^\d+$/.test(text.trim()) && sugg.length ? 0 : -1;
  const cur = hi >= 0 ? hi : autoHi;
  useEffect(() => { input.current?.focus(); if (!(p.eventKey && p.eventKey.length === 1)) input.current?.select(); }, []);
  useEffect(() => { final.current = cur >= 0 && sugg[cur] ? sugg[cur].label : text; p.onValueChange(final.current); }, [text, cur, sugg]);
  const pick = (s: Suggestion) => { edited.current = true; final.current = s.label; p.onValueChange(s.label); setTimeout(() => p.stopEditing(), 0); };
  return <div className="se">
    <input ref={input} value={text} spellCheck={false} placeholder={p.placeholder ?? "type source…"} onChange={(e) => { edited.current = true; setText(e.target.value); setHi(-1); }}
      onKeyDown={(e) => {
        if (e.key === "Escape") escaped.current = true;
        if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); setHi(Math.min(cur + 1, sugg.length - 1)); }
        if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); setHi(Math.max(cur - 1, -1)); }
      }} />
    {sugg.length > 0 && <ul className="se-list">{sugg.map((s, i) => <li key={s.kind + s.label} className={i === cur ? "hi" : ""} onMouseDown={(e) => { e.preventDefault(); pick(s); }}>
      <span className={`k ${s.kind}`}>{BADGE[s.kind]}</span>{s.label}</li>)}</ul>}
  </div>;
});

interface Props {
  rows: { key: number; label: string }[]; rowHeader: string; cols: GridCol[]; extraCols?: ColDef[];
  cell: (row: number, col: Col) => CellView; names: NameState; excludeSelf?: (row: number) => string;
  onEntries: (e: Entry[]) => void; hideRowHeader?: boolean; errors: Map<string, string>; presets: Map<string, string>; testId?: string;
}

/** Spreadsheet-style grid: type to edit, Enter commits and moves down, shift-select ranges, Ctrl+V paste, Ctrl+D fill-down, Ctrl+C copy. */
export function SpreadGrid(props: Props) {
  const { rows, cols, cell, onEntries, errors, presets } = props;
  const apiRef = useRef<GridApi | undefined>(undefined);
  const sel = useRef<{ a: [number, number]; f: [number, number] } | null>(null);
  const shift = useRef(false);
  const prevSel = useRef<{ a: [number, number]; f: [number, number] } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const val = (r: number, c: Col) => { const v = cell(r, c); return v.value ?? v.text; };
  const colIds = cols.map((c) => c.id);
  const editCols = cols.filter((c) => c.editable !== false).map((c) => c.id);

  const rect = () => {
    const s = sel.current; if (!s) return null;
    const [r0, r1] = [Math.min(s.a[0], s.f[0]), Math.max(s.a[0], s.f[0])], [c0, c1] = [Math.min(s.a[1], s.f[1]), Math.max(s.a[1], s.f[1])];
    const dests: number[] = []; for (let r = r0; r <= r1; r++) { const n = apiRef.current?.getDisplayedRowAtIndex(r); if (n) dests.push(n.data.key); }
    return { dests, cols: colIds.slice(c0, c1 + 1).filter((c) => editCols.includes(c)) };
  };
  const inSel = (rowIndex: number, col: Col) => {
    const s = sel.current; if (!s) return false; const c = colIds.indexOf(col);
    return rowIndex >= Math.min(s.a[0], s.f[0]) && rowIndex <= Math.max(s.a[0], s.f[0]) && c >= Math.min(s.a[1], s.f[1]) && c <= Math.max(s.a[1], s.f[1]) && !(s.a[0] === s.f[0] && s.a[1] === s.f[1]);
  };

  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      shift.current = e.shiftKey;
      if (!wrap.current?.contains(document.activeElement) || apiRef.current?.getEditingCells().length) return;
      const r = rect(); if (!r) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") { e.preventDefault(); onEntries(fillDown(r, (d, c) => val(d, c))); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") { e.preventDefault(); navigator.clipboard?.writeText(r.dests.map((d) => r.cols.map((c) => val(d, c)).join("\t")).join("\n")).catch(() => {}); }
    };
    const ku = (e: KeyboardEvent) => { shift.current = e.shiftKey; };
    const md = (e: MouseEvent) => { shift.current = e.shiftKey; };
    const paste = (e: ClipboardEvent) => {
      if (!wrap.current?.contains(document.activeElement) || apiRef.current?.getEditingCells().length) return;
      const r = rect(); const t = e.clipboardData?.getData("text/plain"); if (!r || !t) return;
      e.preventDefault();
      const allDests: number[] = []; apiRef.current!.forEachNodeAfterFilterAndSort((n) => allDests.push(n.data.key));
      onEntries(pasteEntries(parseClipboard(t), r, allDests, editCols));
    };
    window.addEventListener("keydown", kd, true); window.addEventListener("keyup", ku, true); window.addEventListener("mousedown", md, true); document.addEventListener("paste", paste);
    return () => { window.removeEventListener("keydown", kd, true); window.removeEventListener("keyup", ku, true); window.removeEventListener("mousedown", md, true); document.removeEventListener("paste", paste); };
  });

  useEffect(() => { apiRef.current?.refreshCells({ force: true }); }, [cell, errors, presets]);

  const colDefs = useMemo<ColDef[]>(() => [
    ...(props.hideRowHeader ? [] : [{ headerName: props.rowHeader, field: "label", pinned: "left", width: 120, cellClass: "rowhdr" } as ColDef]),
    ...(props.extraCols ?? []),
    ...cols.map((c): ColDef => ({
      headerName: c.header, colId: String(c.id), pinned: c.pinned ? "left" : undefined, width: c.width ?? 112, sortable: false,
      editable: c.editable !== false, cellEditor: SourceEditor, cellEditorPopup: true, cellEditorPopupPosition: "over",
      cellEditorParams: (p: any) => ({ commit: (text: string) => onEntries([{ dest: p.data.key, col: c.id, text }]), names: props.names, exclude: props.excludeSelf?.(p.data.key), noSuggest: c.suggest === false, placeholder: c.placeholder }),
      valueGetter: (p) => val(p.data.key, c.id),
      equals: () => true,
      valueSetter: () => false, // commits happen in SourceEditor (see above)
      cellClass: (p) => {
        const v = cell(p.data.key, c.id), k = ck(p.data.key, c.id);
        return ["xc", v.sub ? (v.subKind === "src" ? "sub srcsub" : v.subKind === "sub" ? "sub bussub" : "sub") : "", v.diverged ? "div" : "", v.pending ? "pend" : "", v.lock ? "lock" : "", v.muted ? "muted" : "", v.unmapped ? "unmapped" : "", v.nolvl ? "nolvl" : "", c.id === "name" ? "namecol" : "",
          presets.has(k) ? "preset" : "", errors.has(k) ? "err" : "", inSel(p.rowIndex!, c.id) ? "sel" : "", c.id === "all" ? "allcol" : "", v.tally ? `t-${v.tally}` : ""].filter(Boolean);
      },
      tooltipValueGetter: (p) => { const k = ck(p.data.key, c.id); return errors.get(k) ?? (presets.has(k) ? `queued: ${presets.get(k)}` : cell(p.data.key, c.id).title); },
      cellRenderer: (p: any) => {
        const k = ck(p.data.key, c.id), v = cell(p.data.key, c.id), pre = presets.get(k);
        return <span className="cv" data-cell={k}>
          {pre !== undefined ? <><b className="pre">{pre}</b><s className="phys">{v.text}</s></> : v.sub ? <><b className={v.subKind ?? "vs"}>{v.sub}</b>{v.under && <span className="under">{v.under}</span>}<span className="phys">{v.text}</span></> : <><span>{v.text}</span>{v.port && <span className="phys">{v.port}</span>}</>}
          <span className="badges">{v.pending && <i title="pending">⏳</i>}{v.diverged && <i className="b-div" title="diverged">!</i>}{v.lock && <i className="b-lock" title={v.lock}>{v.lock === "lock" ? "🔒" : "P"}</i>}{v.tally && <i className={`tl ${v.tally}`} data-testid="tally" data-tally={v.tally} title={v.tally === "both" ? "program + preview" : v.tally === "pgm" ? "program" : "preview"} />}</span>
        </span>;
      },
    })),
  ], [cols, cell, presets, errors, props.extraCols, props.names]);

  return <div ref={wrap} style={{ height: "100%" }} data-testid={props.testId}>
    <AgGridReact theme={theme} rowData={rows} columnDefs={colDefs} getRowId={(p) => String(p.data.key)}
      singleClickEdit={false} stopEditingWhenCellsLoseFocus enterNavigatesVerticallyAfterEdit tooltipShowDelay={300}
      onGridReady={(e) => (apiRef.current = e.api)}
      onCellFocused={(e) => {
        const id = (e.column as any)?.getColId?.(); const c = colIds.findIndex((x) => String(x) === id);
        if (e.rowIndex == null || c < 0) return;
        if (shift.current && sel.current) { sel.current = { ...sel.current, f: [e.rowIndex, c] }; }
        else { prevSel.current = sel.current; sel.current = { a: [e.rowIndex, c], f: [e.rowIndex, c] }; }
        apiRef.current?.refreshCells({ force: true });
      }}
      onCellClicked={(e) => {
        const c = colIds.findIndex((x) => String(x) === e.column.getColId());
        if (e.rowIndex == null || c < 0 || !(e.event as MouseEvent)?.shiftKey) return;
        const anchor = sel.current && sel.current.a[0] === e.rowIndex && sel.current.a[1] === c && sel.current.f[0] === e.rowIndex && sel.current.f[1] === c ? prevSel.current : sel.current;
        if (!anchor) return;
        sel.current = { a: anchor.a, f: [e.rowIndex, c] };
        apiRef.current?.refreshCells({ force: true });
      }} />
  </div>;
}
