# Surge Router — MVP

Magnum-style control system for a Ross Ultrix over SW-P-08. This repo covers design-doc milestone M1 and the core of M2:
SW-P-08 TCP driver, Ultrix simulator, routing engine (virtual sources, subscriptions, locks), REST + WebSocket API and an Excel-like React grid.

## Run it

```bash
npm install
npx playwright install chromium      # only needed for the screenshot script
npm start                            # builds the UI, starts simulator (:8910) + server (:8787)
```

Open http://127.0.0.1:8787 and sign in as **admin / surge**. Set `SURGE_PASSWORD` on first start to choose a different password; it is stored scrypt-hashed in `data/surge.db`.

| Env | Default | |
|---|---|---|
| `ROUTER_HOST` / `ROUTER_PORT` | 127.0.0.1 / 8910 | Ultrix (or simulator) SW-P-08 TCP endpoint |
| `SIM_SOURCES` / `SIM_DESTS` | 64 / 64 | matrix size (simulator and server) |
| `LEVELS` | 17 | V + A1–A16 (Ultrix 1+16) |
| `PORT` | 8787 | HTTP/WS port |
| `DB_FILE` | data/surge.db | SQLite file |
| `MATRIX_MODE_SWAP` | 0 | swap the matrix/level bytes (Ultrix "matrix mode" quirk) |
| `SWP08_DEBUG` | 0 | `1` logs every SW-P-08 frame as hex (`[swp08] TX/RX …`) and keeps the last 500 at `GET /api/debug/frames` |
| `SIM_CHAOS_MS` | 0 | simulator makes random "other panel" routes every N ms |

To point at a real Ultrix, run only `npm run build:web && npm run server` with `ROUTER_HOST` set.
`npm run dev` runs the app with Vite hot reload on :5173.

## Test

```bash
npm test            # vitest: codec, engine, driver↔simulator over TCP
npm run typecheck
npm run e2e         # full stack: REST/WS → engine → driver → TCP → simulator (300×300×17)
npm run e2e:ui      # headless Chromium drives the grid: type-ahead, All-levels VS, invalid name, fill-down, paste, preset+TAKE, locks, VS editor
npm run screenshot  # headless Chromium → docs/screenshot-*.png
```

## Using the grid (Magnum-style)

![grid](docs/screenshot-grid.png)

- **Rows are destinations, columns are levels**: `All levels / VS`, `V`, `A1` … `A16`. Each cell shows the source currently routed. A subscribed cell shows the virtual source in **blue** with the physical source in grey.
- **To route, type a name into the cell.** Type-ahead lists matching virtual and physical sources. Matching ignores case and spaces, a plain number is the 1-based source port, and `@NAME` forces a virtual source. Enter takes it and moves down. Esc cancels.
- **All levels / VS column:** typing a virtual source there routes it on every level it has mapped and subscribes those levels.
- **Invalid names:** an unknown source, an unmapped level (e.g. a VS with no A2), or an out-of-range number shows a red message and flags the cell. When a pasted or filled batch contains any invalid entry, **nothing** in that batch is routed.
- **Preset mode** (checkbox): entries become dashed-yellow presets. Then press **TAKE** or Ctrl+Enter to fire them all. Esc or "Clear presets" discards them.
- **Selections:** Shift+click or Shift+arrows select a range. Ctrl+D fills down from the top row of the range, Ctrl+C copies it as TSV, and Ctrl+V pastes a TSV block (e.g. from Excel), starting at the focused cell.
- **Indicators:** orange edge with `!` = diverged from the subscription. ⏳ = pending. 🔒 / P = locked or protected; a route attempted on a locked destination is reported as *held*.
- The **Virtual sources** tab uses the same grid: rows are VSs and columns are levels. Type a physical source or another VS per level, and clear a cell to unmap that level. A change re-routes subscribed destinations.

![virtual sources](docs/screenshot-vsources.png)

## Hardware test checklist (real Ultrix)

The SW-P-08 extended-command byte layout `[cmd, matrix, level, destHi, destLo, srcHi, srcLo]` (cmds 129–132, 149, 151) matches the simulator, but **it has not been verified on hardware yet**. Do the first test with a single spare destination.

1. **Enable SW-P-08 on the Ultrix.** In DashBoard, open the Ultrix → *Configuration → Third-party / Protocols*. Add a **SW-P-08** (Probel/General Switcher) session on **TCP port 8910**, matrix 1 (index 0), and ensure the levels map to V + A1–A16. Note whether the session is in "matrix mode" (it affects byte order; see step 5).
2. Make sure the Surge Router host can reach it: `nc -vz <ultrix-ip> 8910`.
3. Set the size to match the router and start the server only (not the simulator):
   ```bash
   npm run build:web
   ROUTER_HOST=<ultrix-ip> ROUTER_PORT=8910 SIM_SOURCES=<n> SIM_DESTS=<n> SWP08_DEBUG=1 npm run server
   ```
4. **Tally dump:** the header badge should go green ("Ultrix connected"). The log should show TX `… 15 …` / `… 97 …` (cmd 21 / 149 tally dump request) followed by RX frames, and the grid should populate with the routes currently on the Ultrix. Spot-check 3–4 cells against DashBoard.
5. **Verify the extended layout.** On the test destination, type a known source into **V**. In the log (or `curl -H "authorization: Bearer <token>" :8787/api/debug/frames`) the TX frame should be `10 02 82 00 00 DH DL SH SL <btc> <chk> 10 03`: `82` = cmd 130 extended connect, matrix 0, level 0, 0-based dest/src, big-endian. Check that the Ultrix answers with RX `84 …` (connected) carrying the same values and that the route appears in DashBoard on the right level.
   - If the route lands on the wrong level or matrix, restart with `MATRIX_MODE_SWAP=1` and repeat.
   - If the dest and source are off by one or byte-swapped, save the hex lines and report them; the fix belongs in `src/swp08/messages.ts`.
6. Repeat step 5 on **A1** and **A16** (level bytes `01` and `10`; `10` is DLE-stuffed as `10 10`), then use the **All levels** column with a test VS.
7. **Outside change:** route the test destination from a hardware panel or DashBoard. The cell should update within a second; a subscribed cell should show as diverged and raise an alert.
8. **Lock:** lock the test destination in Surge and try to route it. It should be reported as *held* and nothing should be sent.
9. **Reconnect:** pull the network cable or disable the protocol session for about 10 s, then restore it. The badge should go red, then green, followed by a fresh tally dump.
10. Turn off `SWP08_DEBUG` for normal operation.

## Layout

- `src/swp08/codec.ts`: framing (DLE STX … BTC CHK DLE ETX), DLE stuffing, checksum, ACK/NAK, streaming parser
- `src/swp08/messages.ts`: standard (01–04, 21–23) and extended (129–132, 149, 151) messages
- `src/swp08/driver.ts`: TCP client with an ACK-gated send queue, NAK/timeout retry, reconnect with backoff, and tally-dump resync on every connect
- `src/sim/`: Ultrix simulator (any size, 17 levels; ACK/NAK, Connected broadcast, interrogate, extended tally dump; test hooks `externalRoute`, `kick`, `nakNext`)
- `src/engine/`: routing engine and SQLite store (sql.js/WASM, debounced atomic file writes)
- `src/server/`: Fastify REST, `ws` WebSocket, single-account token auth
- `web/`: React + AG Grid UI

## Engine rules (as in design v0.2)

- Virtual sources map each level to a physical source or another virtual source on the same level. Chains are at most 8 deep, and a DFS on every edit rejects cycles.
- Taking a **virtual** source subscribes the taken levels. Taking a **physical** source breaks the subscription on the taken levels only (answer 5).
- A repoint reroutes every subscribed destination, including through nested virtual sources, and sends only the crosspoints that change. Locked or protected destinations are skipped and reported as `held`.
- Routes go pending → confirmed when the matching Connected arrives. If none arrives within 2 s, an alert is raised.
- External changes (Connected messages or a dump mismatch) follow the policy (answer 4). `flag` (the default) marks the subscription diverged and alerts, and the operator chooses Reassert or Release. `follow` and `reassert` are also implemented.
- Locks block everyone. A protect blocks everyone except its owner.

## API (Bearer token from `POST /api/login`)

`GET /api/state` · `GET /api/log` · `POST /api/take {dest, source:{t:'p',port}|{t:'v',id}, levels?}` ·
`POST /api/vsources {name, levels?}` · `PATCH|DELETE /api/vsources/:id` · `PUT /api/vsources/:id/levels/:level {target|null}` ·
`DELETE /api/subscriptions/:dest/:level` · `POST /api/divergence/:dest/:level {action:'reassert'|'release'}` ·
`PUT /api/locks/:dest {mode:'lock'|'protect'|null}` · `PUT /api/policy {policy}` · `WS /ws?token=` (snapshot plus events).
All ports and levels are 0-based in the API; the UI shows them 1-based.

## Not done / stubbed

- **The extended-command byte layout is UNVERIFIED.** The code assumes `[cmd, matrix, level, destHi, destLo, srcHi, srcLo]` and a 151 dump of `[cmd, m, l, count, firstHi, firstLo, words…]`. Check both against the Probel SW-P-08 spec or a real Ultrix before going on-air. Framing, checksum and standard addressing match the cited sources.
- Names: UMD/source names (100/102/106/107, extended 228/229/234, 117) are not wired up. The names are generated (`SRC 001`, `DST 001`).
- Not built yet (later milestones): TSL tally, virtual destinations, salvos, the Companion module, name sets and the route-log UI. Route-log rows are already written.
- WebSocket pushes a full snapshot (throttled to 50 ms) after changes. That is fine for MVP sizes, but large matrices need deltas.
- Only one router connection; no redundant router or controller.
- The driver emits `resynced` when the dump requests are ACKed. The last level's dump frames can arrive slightly after that.
