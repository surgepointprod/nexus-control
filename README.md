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
| `SIM_CHAOS_MS` | 0 | simulator makes random "other panel" routes every N ms |

To point at a real Ultrix, run only `npm run build:web && npm run server` with `ROUTER_HOST` set.
`npm run dev` runs the app with Vite hot reload on :5173.

## Test

```bash
npm test            # vitest: codec, engine, driver↔simulator over TCP
npm run typecheck
npm run e2e         # full stack: REST/WS → engine → driver → TCP → simulator (300×300×17)
npm run screenshot  # headless Chromium → docs/screenshot-*.png
```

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
