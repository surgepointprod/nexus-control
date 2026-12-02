# Nexus Control

**Nexus Control by [Surge Point Productions](https://www.surgepointproductions.com)** — formerly "Surge Router".

Magnum-style control system for a Ross Ultrix over SW-P-08. This repo covers design-doc milestone M1 and the core of M2:
SW-P-08 TCP driver, Ultrix simulator, routing engine (sources, virtuals, buses, follows, locks), REST + WebSocket API and an Excel-like React grid.

## Run it

```bash
npm ci                               # installs exactly what package-lock.json says, never rewrites it
npx playwright install chromium      # only needed for the screenshot script
npm start                            # builds the UI and starts the server (:8787)
```

### Updating

```bash
npm run update     # = git checkout -- package-lock.json && git pull --ff-only && npm ci && npm start
```

Use `npm ci`, not `npm install`, after pulling. `npm install` can rewrite `package-lock.json` (different npm versions write slightly different lockfiles), and then `git pull` refuses to run. If that already happened: `git checkout -- package-lock.json`, then `git pull`. After updating, hard-refresh the browser (Cmd+Shift+R) and check the version in the sidebar footer.

Open http://127.0.0.1:8787, then go to **Configuration → Router connection** and enter the Ultrix IP (see below). Sign in as **admin / surge**. Set `SURGE_PASSWORD` on first start to choose a different password; it is stored scrypt-hashed in `data/surge.db`.

**Env vars only seed the first start** of a new database. After that, the settings saved in the UI (connection, size, policy) win.

| Env | Default | |
|---|---|---|
| `ROUTER_HOST` / `ROUTER_PORT` | 127.0.0.1 / 8910 | first-start Ultrix SW-P-08 TCP endpoint |
| `USE_SIMULATOR` | `1` if `ROUTER_HOST` unset, else `0` | first-start value of *Use built-in simulator* |
| `SIM_PORT` | 8910 | port of the built-in simulator (a free port is used if it is taken) |
| `SIM_SOURCES` / `SIM_DESTS` | 64 / 64 | simulator size, and the *initial* router size of a fresh database. Set the real size on **Configuration → Router size** |
| `MATRIX_MODE_SWAP` | 0 | first-start value of *Matrix-mode swap* (swap the matrix/level bytes) |
| `SWP08_DEBUG` | 0 | first-start value of *Debug frame logging* (every SW-P-08 frame as hex in the console, last frames at `GET /api/debug/frames`) |
| `LEVELS` | 17 | V + A1–A16 (Ultrix 1+16) |
| `PORT` | 8787 | HTTP/WS port |
| `DB_FILE` | data/surge.db | SQLite file |
| `SIM_CHAOS_MS` | 0 | standalone simulator (`npm run sim`) makes random "other panel" routes every N ms |

### Router connection page

![router connection](docs/screenshot-connection.png)

**Configuration → Router connection** has these fields:
- **Ultrix host / IP**
- **SW-P-08 port** (default 8910)
- **Matrix-mode swap**
- **Debug frame logging**
- **Use built-in simulator**

**Save & reconnect** stores the settings in the database and applies them immediately: the driver disconnects, connects to the new target and re-reads the tally. The page shows live status: connected or disconnected, the target, the last connect and disconnect times, and the last error (e.g. `ECONNREFUSED`, `connect timeout`).

The simulator runs **inside the server** only while *Use built-in simulator* is ticked; the host and port fields are then ignored. On a fresh database it is ticked when `ROUTER_HOST` is unset. So a plain `npm start` is a demo, and `ROUTER_HOST=10.0.1.50 npm start` (or unticking it in the UI) talks to the real router without a simulator. `npm run sim` still starts a standalone simulator if you want one in a separate process.
`npm run dev` runs the server with Vite hot reload on :5173.

## Test

```bash
npm test            # vitest: codec, engine, driver↔simulator over TCP
npm run typecheck
npm run e2e         # full stack: REST/WS → engine → driver → TCP → simulator (300×300×17)
npm run e2e:ui      # headless Chromium: routing grid (skipped levels, unmapped tally, fill-down, paste, pending, locks), config grids (Excel paste, CSV import/export), router size
npm run e2e:bmd     # headless Chromium: Videohub (TCP protocol simulator) + ATEM (simulator) pages, audio routing (grid / crosspoint / bulk), presets, record to macro, XML audio mapping editor
npm run screenshot  # headless Chromium → docs/screenshot-*.png
```

## Sources, destinations and virtuals (v0.4)

Everything the operator routes is by **name**. There are three configuration lists:

- **Sources**: logical sources. Each one is a name, **one Ultrix ID** (source number) and the **levels** it is used on (default all), e.g. `CAM1 = 21 on all levels`, `MIC3 = 31 on A1–A2`. A source whose levels come from different Ultrix numbers is a Virtual (v0.8).
- **Destinations**: the same for Ultrix destinations, e.g. `MON 1 = 5 on V, A1`.
- **Virtuals**: combination sources built from other sources **by name**, with no Ultrix numbers. Each level names a source (or another virtual), and that source's same level is used: `PGM: V = CAM1, A1 = MIC3`. Write `NAME.LEVEL` to take a different level, e.g. `A2 = MIC3.A1`.

Names are unique across Sources and Virtuals. Nothing is taken from discovery except the current crosspoints (tally).

### Routing grid

![grid](docs/screenshot-grid.png)

- **Rows are destinations, columns are levels**: `All levels`, `V`, `A1` … `A16`. Hatched cells are levels the destination doesn't have.
- **To route, type a source or virtual name.** Type-ahead tags each match `SRC` (green), `VIRT` (blue) or `BUS` (purple). Matching ignores case and spaces. Ultrix numbers are not accepted here; map them under Sources.
- A take maps every level through both sides. Any level missing on either side is skipped and reported (e.g. `skipped: DST 005 has no A2 destination`). When *nothing* can be routed, the take is rejected with the reason.
- **Tally shows names.** A level subscribed to a virtual shows the virtual's name (blue). Otherwise it shows the logical source mapped to that Ultrix number (green when subscribed by name). A number with no source shows `#n` in orange, marked **unmapped**.
- **Repointing reroutes.** Change a source's number, or which source a virtual uses on a level, and every destination subscribed to it, directly or through nested virtuals, is rerouted.
- Pending mode with TAKE / Ctrl+Enter, Shift-select, Ctrl+D fill down, Ctrl+C / Ctrl+V (TSV from Excel), the diverged / confirming / lock indicators, and "nothing routes if any entry is invalid" all work as before.

### Configuration: Sources / Destinations / Virtuals

![sources](docs/screenshot-sources.png)
![destinations](docs/screenshot-dests.png)
![virtuals](docs/screenshot-virtuals.png)

- Sources and Destinations grids have columns `name, Ultrix ID, Levels` (room for tally ID / UMD label columns later). Virtuals keep `name, V, A1…A16`. Type in any cell, paste a block from Excel (including the name column), or use Ctrl+D. **Blank rows at the bottom create new entries**, and editing the name cell renames. ✕ deletes. A source can't be deleted while virtuals use it or destinations are subscribed.
- **Ultrix ID** takes a 1-based number; **Levels** takes `all` (or blank) or level names / ranges like `V, A1–A4`. Levels outside the list are unmapped. Virtuals level cells take a source name with type-ahead, optionally `NAME.LEVEL`, and show the Ultrix number it resolves to in grey. Cycles are rejected. Clear a cell to unmap that level. Invalid values are flagged and nothing in that batch is saved.
- **Export CSV / Import CSV** on each toolbar. Import merges by name unless "replace all" is ticked. Format:
  ```csv
  name,ultrix_id,levels       (Sources and Destinations)
  CAM1,21,all
  MIC3,31,A1–A2
  name,V,A1,A2,...,A16        (Virtuals)
  PGM,CAM1,MIC3,MIC3.A1
  ```
  Numbers are 1-based. The old per-level layout (`name,V,A1,…`) is still accepted for Sources/Destinations if each row uses one number; rows with different numbers per level are rejected (use a Virtual, or separate destinations). Names may refer to rows further down the file. Comma, semicolon and tab separators are all accepted (Excel in many locales saves `;`).
- **Generate 1:1** (Sources and Destinations) creates `SRC 001…` / `DST 001…` entries, each mapping number *n* on every level, for any names that don't exist yet.

### Configuration: router size

![router size](docs/screenshot-size.png)

The matrix size (sources × destinations, plus the SW-P-08 matrix number) is **configured here, not discovered**: SW-P-08 has no "how big are you" query. Saving re-reads the tally. The page also shows driver stats: the levels that answered the dump, the dump mode used, unknown commands, and a count of **tally entries outside the configured size**. A non-zero count means the size is set too small.

### Migration

**v0.7 → v0.8 (schema 5): one Ultrix ID per Source / Destination.** On first start:
- per-level IDs that are all equal simply collapse to one ID (levels kept);
- a **Source** with different IDs keeps its V ID (or its first level's) on all its levels, and a new Virtual `<name> MIX` reproduces the old mapping (each other level points at a Source with that ID, created as `<name> <level>` if none exists). Follows and virtual references move to `<name> MIX`, so routing is unchanged;
- a **Destination** with different IDs keeps its V ID, and each differing level becomes its own Destination `<name> <level>` (lock copied).

Every change is listed in a banner at the top of the UI (until dismissed), in the server console (`[migrate v5] …`) and in the route log (`migrate.v5`). The low-level API (`POST /api/vsources`, `PUT …/levels/:l`) still accepts per-level numbers; the grids and CSV enforce one ID.

**v0.3 → v0.4:** old "virtuals" whose levels are all Ultrix numbers become **Sources**. Ones that reference other virtuals become **Virtuals**. In a mixed one, each Ultrix-number level is pointed at the Source that already has that number on that level, or at a new Source named `<name> <level>`. Ids, subscriptions and locks are kept.

An existing v1 database is migrated on start. Every physical destination that appears in subscriptions, locks or pending routes gets a `DST nnn` virtual destination mapping it on all levels. Physical sources that were taken directly get `SRC nnn` virtuals. Subscriptions and locks carry across, and existing virtuals keep their ids.

## Routing mode and alerts (v0.5)

- **Pending mode is the default.** Typing in the grid queues queued routes (yellow cells). **TAKE** (or Ctrl+Enter) fires them.
- **Direct routing** is a toggle in the sidebar and is off by default. When it is on, Enter routes immediately and a red **● DIRECT ROUTING ENABLED ●** badge stays visible. The choice is saved per browser in `localStorage.routingMode`.
- **Alerts are grouped.** The server coalesces alerts for about 600 ms (`alertWindowMs`), so you get one alert per destination per event, with level ranges. For example: `DST 005 diverged on 17 levels (V, A1–A16) — changed outside Nexus Control …` or `DST 005: route not confirmed on V, A1–A16`. When the same alert repeats it gets a ×n count badge. Expand **n levels** to see each level.
- TAKE summaries group held and skipped levels by reason, as ranges.
- **Rename:** the product is now Nexus Control (package `nexus-control`). The database path (`data/surge.db`) and the saved login key are unchanged, so existing data and sessions carry over.

## Buses (v0.6; formerly "Subscriptions")

![buses](docs/screenshot-buses.png)

A **Bus** is a named logical bus (like a Magnum subscription). Create, rename and delete them under **Configuration → Buses**: each has a name, an optional description and the levels it carries (default `all` 17; or e.g. `V, A1–A4`). Typing, Excel paste and CSV import/export (`name,description,carries`) all work; `replace all` removes buses not in the file.

- Every bus appears in the **Routing** grid twice: as a type-ahead source with a purple **BUS** badge, and as a `BUS <name>` row at the bottom of the grid that shows what is routed into it.
- **Route a destination to a bus** (type its name in the destination's row) and that destination *follows* it, even while it is still empty.
- **Route a source into a bus** (type in its BUS row) and every following destination is rerouted on each level the bus carries. Nesting works (bus → bus, virtual → bus) and cycles are rejected before anything changes.
- Locked or protected followers are held and reported in **one grouped alert** (e.g. `DST 005 held on V, A1–A16 (locked by bob) — not following PGM → CAM2`).
- A direct take on a following destination breaks its follow on the levels taken.
- Tally on a follower shows the bus name, with the underlying source in grey.
- Buses can be used as level references in **Virtuals** (`PGM` or `PGM.A1`).
- Deleting a bus (or any source) that is in use warns first ("in use: followed by …"); confirming releases the followers, which keep their current routes.

Badges: `SRC` source (green), `VIRT` virtual (blue), `BUS` bus (purple). The `@` force-name prefix still works.

**Naming.** Internally a bus is a virtual source with `kind: "bus"`. The per-destination "follows" map is still stored as `subs` / table `subscription` for compatibility, and the API keeps `/api/subscriptions/:dest/:level` with a new alias `/api/follows/:dest/:level`. In the UI, a destination **follows** something, and a **Bus** is always a bus (`kind:"bus"`; the tab id stays `subs`). Routing into a bus: `POST /api/take {bus, vsource, levels?}`. Creating one: `POST /api/vsources {name, kind:"bus", description?, carries?}`. Usage: `GET /api/vsources/:id/usage`. Forced delete: `DELETE /api/vsources/:id?force=1`.

**Schema v4.** On start, existing databases are migrated in place: `virtual_source` gets `description` and `carries` columns. Nothing else changes.

**UI wording.** "Virtual Sources" is now **Virtuals**. Queued, untaken routes (yellow cells, TAKE fires them) are **pending**. Routes waiting for router confirmation are **confirming** (⏳).

## TSL tally and UMD names (v0.10, M4)

Every Source and Virtual has a **UMD name** (Configuration → Sources / Virtuals, column "UMD name"; blank = use the name). It round-trips in CSV as `umd_name`. A Bus shows the UMD name of whatever is routed into it.

**Configuration → TSL devices** lists any number of TSL devices: name, IP, port, protocol TSL 3.1 / 5.0 (default 5.0), UDP / TCP, direction in / out / both, enabled.

- **In (tally from a switcher):** map TSL address → destination. Program is red, preview green; tally follows the route back to every Source / Virtual / Bus feeding that destination, OR'd across devices. The "Received" table shows the addresses actually arriving. 3.1 has selectable program/preview tally bits.
- **Out (UMD + tally to a multiviewer):** map TSL index → destination. Nexus sends the routed source's UMD name and tally on every change plus a periodic refresh. 5.0 on TCP is DLE/STX wrapped.
- **Tally** page: live tally per source, plus force program / preview / off for testing, and "clear all overrides".
- API: `GET/POST /api/tsl/devices`, `PUT/DELETE /api/tsl/devices/:id`, `GET /api/tsl/devices/:id/seen`, `GET /api/tally`, `PUT /api/tally/override/:id {state}`, `DELETE /api/tally/override`; `srcTally`/`destTally` are in `/api/state` and WS snapshots, with `srctally` / `tsl` events. Device faults appear in Alerts.
- Simulators: `npm run tsl:sim -- switcher|display ...`; tests `npm test`, `npm run e2e:tsl`.

### Ross Carbonite (tally in + UMD names out, one device)
One Nexus device with Direction **Both** does both jobs: the Carbonite sends tally to Nexus, and Nexus sends the UMD name of whatever is routed into each Carbonite input back to the Carbonite, on the same TSL addresses (same address → destination map). Tally is not sent back to the Carbonite ("Send tally out" is off by default for Both), so nothing loops.

Nexus (Configuration → TSL devices → Add device):
1. Name `Carbonite`, protocol TSL 3.1 (or 5.0), Direction Both. IP = the Carbonite frame's IP.
2. Tally-in transport UDP, Listen port 4490 (3.1) / 4492 (5.0): this is where the Carbonite sends tally. Program = tally 2, Preview = tally 1 for 3.1 (set automatically for a "Carbonite").
3. Out transport TCP, Device port **5727** for 3.1 / **5728** for TSL 5 (set automatically): the Carbonite accepts incoming TSL names on TCP only.
4. Leave "Send tally out" off and "UMD names on tally-in addresses" on. Map each Carbonite TSL address to the Nexus destination feeding that Carbonite input. Save.

Carbonite (DashBoard):
1. Tally to Nexus: Configuration → Devices → Add device, Type TSL UMD (TSL 3.1 or TSL 5 driver), IP = Nexus server, Port = the Nexus listen port, Transport UDP, Screen 0, header off, offset 0.
2. Names from Nexus: Configuration → Inputs → Source (External on Ultrix Carbonite), for each input: TSL protocol 3.1 or 5 (match Nexus), TSL Address = the address in the Nexus map, TSL Tally mode **Name Only** (Carbonite ignores incoming tally; keeps its own).
3. MultiViewer: Configuration → MultiViewers → MV → box → Label on, Display **Router** (TSL name only) or **Switcher and Router**.
4. Check the Nexus "Received" table shows the Carbonite's addresses; mnemonics/MV labels should show the Nexus UMD names. Note: a Carbonite input with a TSL ID shows a blank name until a TSL name arrives, and passes the TSL name on to its own downstream TSL devices (so the tally it sends Nexus will carry Nexus names; harmless).

Older Carbonite / Carbonite MultiMedia / Ultra panel menus (no "TSL" setting on the Network page — tally out is not on by default, it is an outgoing *device*): MENU → SYSTEM → NEXT → NEXT → **Device Config** → Add → Slot = a free ethernet slot → Type **SerialTally** (newer software: **TSL UMD**) → SubType **TSLUMD_1.0** (TSL 3.1) → IP = the Nexus server → Port = the Nexus listen port, Transport UDP. Don't use the input's "TSL" assignment for this; that is for receiving names. The address table differs per model (Carbonite / MultiMedia: 1–24 = inputs, 110 = Program, 111 = Preview; Black: 1–36 inputs), see Ross's "TSL UMD Protocol Setup" page.

**Which IP does the tally come from?** The frame, not the control panel (they have separate IPs; defaults are frame 192.168.0.123, panel 192.168.0.129). "Accept tally from IP" on the Nexus device is blank (= any) by default for Both, and separate from the IP names are sent to. Set it only if you need to lock it down.

**Packet log** (bottom of the TSL page): every TSL packet arriving on any Nexus listen port, with time, port, sender IP:port, protocol guess (3.1 / 5.0), addresses, and the matching device, or "unmatched" if no device accepts it. "Monitor an extra port" opens a listen-only UDP/TCP port to find out what a device is actually sending, and where. The Received table also shows each address's sender IP:port.

### Ultrix multiviewer (UMD + tally out)
1. Nexus: add a device, Direction **Out**, IP = Ultrix, protocol 5.0, port 4492 UDP / 5729 TCP (3.1: 4490 / 5727). Map index → destination for each PiP.
2. Ultrix DashBoard: enable the TSL input and set each PiP's TSL ID to the mapped index; in UltriScape enable UMD text and tally on the PiPs.

Not hardware tested yet; Carbonite name ports (5727 / 5728) are from Ross's manuals; Carbonite address offset (0- vs 1-based) should be checked with the Received table. Tally is not on Companion buttons by design.

## Blackmagic Videohub and ATEM (v0.11)

![blackmagic devices](docs/screenshot-bmd-devices.png)

Add devices under **Configuration → Blackmagic devices**: **Add Videohub** or **Add ATEM**, then enter a name and the IP address. The port defaults to the protocol port (Videohub TCP 9990, ATEM UDP 9910). *Enabled* connects; *Use built-in simulator* runs a 40×40 Videohub or a 2 M/E Constellation HD-like ATEM inside Nexus Control instead. The status pill shows connected / connecting / offline, with the last error in its tooltip. Each Blackmagic device is its own router with its own page; the Ultrix SW-P-08 routing grid, virtuals and buses are unchanged and do not include Videohub or ATEM ports (yet).

### Videohub

![videohub](docs/screenshot-videohub.png) ![videohub matrix](docs/screenshot-videohub-matrix.png)

**Videohub** in the sidebar (a device picker appears when there is more than one).
- **List:** one row per output with a source dropdown and a lock button. **Matrix:** XY crosspoints (outputs × inputs). **Labels:** edit input and output labels on the Videohub (Enter or leaving the field saves).
- Routing follows the sidebar **Direct routing** toggle: off (default) queues changes (yellow) until **TAKE**, which sends them in one Videohub block; on routes immediately.
- Locks: `–` unlocked, **Locked** = locked by Nexus Control (protocol `O`), **Locked (other)** = locked by another client (`L`); clicking that one asks before forcing the unlock (`F`).
- Routes, labels and locks made by other panels show up live. The cache is built only from the Videohub's own status updates, as the protocol requires. Nexus Control sends `PING:` every 10 s and reconnects (1 → 10 s backoff) if the Videohub stops answering.
- Protocol: Blackmagic *Videohub Ethernet Protocol* v2.3 ([developer PDF](https://documents.blackmagicdesign.com/DeveloperManuals/VideohubEthernetProtocol.pdf)). Monitoring outputs, serial ports, processing units and frame buffers are read where reported but not shown.

### ATEM

![atem](docs/screenshot-atem.png)

**ATEM** in the sidebar:
- **Switcher:** Program / Preview buttons per M/E, **CUT** and **AUTO**.
- **Aux & multiview:** source of every aux output and every multiviewer window.
- **Audio routing:** see below.
- **XML file:** the ATEM Software Control XML editor (works without a connected ATEM).
- **Save startup state** saves the switcher's current state as its startup state, like ATEM Software Control.

Control uses [`atem-connection`](https://github.com/Sofie-Automation/sofie-atem-connection) (Sofie / NRK, MIT licence) over the ATEM UDP protocol, which is reverse-engineered rather than published by Blackmagic.

#### Audio routing on Constellation (live)

![atem audio routing](docs/screenshot-atem-audio.png)

Constellation HD / 4K / 8K and Television Studio HD8 / 4K8 class switchers have an internal audio router: every output channel pair (each aux SDI output carries 8 embedded pairs, 1/2 … 15/16; MADI outputs on the models that have MADI) takes any audio source pair (SDI input pairs, MADI, mic / TRS, media players, talkback, program, mix-minus …). ATEM Software Control has no screen for it, which is why people edit the XML. **It can be set live over the ATEM protocol**: the switcher announces its routable sources and outputs (`ARSP` / `AROP`) and accepts route and name changes (`AROC` / `ARSC`). atem-connection has implemented this since v3.3.0 (PR [#146](https://github.com/Sofie-Automation/sofie-atem-connection/pull/146), tested by its author on a TVS HD8), and the Bitfocus Companion ATEM module uses the same commands for its Constellation audio routing actions. So **no XML is needed for live routing**.
- **Grid:** one row per audio output, one column per channel pair. Pick a source per cell, then **TAKE** (or route immediately with Direct routing). The source and output lists come from the switcher, so the grid matches the model. **All / Aux / MADI** filters the outputs by type.
- **Crosspoint:** pick one output. Sources run down the side and its channel pairs run across, so you click a dot to route a source to a pair.
- **Bulk:** put one source on every pair of an output, on one pair across every listed output, or on every pair of every listed output. **Embed a source's pairs 1:1** routes e.g. Input 9 ch 1/2 … 15/16 onto Aux 9 ch 1/2 … 15/16 in one go.
- **Changes:** everything waiting for TAKE, as old → new.
- **Presets:** **Store preset** saves the current routing of every output in Nexus Control. Clicking a preset recalls it and sends only the routes that differ.
- **Record to macro…:** pick a macro slot and a name, then choose the current routing or a stored preset. Nexus Control starts macro recording on the switcher, sends one route command per channel pair (all of them, including ones already in place), then stops recording. Running that macro later (from the ATEM panel, ATEM Software Control or Companion) restores the routing without Nexus Control. MixEffect recommends the same approach. A used slot needs **replace** ticked.
- Models that don't report audio routing (older ATEMs, older firmware) show a message instead of the grid.
- Users report that routing a different *video* source to an aux can put that aux's audio back to its default routing. Recall a preset or run the macro afterwards if that happens.

**MADI and per-SDI-output routing.** Each aux (SDI) output has its own 8 embedded pairs, and each pair can take any source the switcher lists, including MADI input pairs (ids 1501+). That covers "different MADI per SDI output". Over the protocol, MADI is just another source id and no special command is involved. A published Constellation 8K audio-mapping XML ([tools.byjeppesen.dk/atemaudio](https://tools.byjeppesen.dk/atemaudio)) uses exactly the same ids as the protocol. Its output list is `MADI1 1…32` (1000+n) plus `Aux1…24 × 8 pairs` (2001+), and its source list includes `MADI 1…32` (1501+), so the file and the live router describe the same table. Whether a real switcher accepts a MADI source on an aux pair live has **not been tested on hardware** (see the checklist below). If it refuses, the XML tab can still set it.

#### ATEM XML file (offline)

![atem xml audio mapping](docs/screenshot-atem-xml-mapping.png)

**File → Save As** in ATEM Software Control writes the switcher setup as XML, and **File → Restore** loads one back.

When the file has an audio mapping (elements carrying `id` + `sourceId`, as in `Profile/AudioMapping/AudioOutputs/Output`, with `AudioSources/Source` next to them), the XML tab shows it with the same **Grid / Crosspoint / Bulk / Changes** views as the live tab.
- **XML only:** when an ATEM is connected, any output or source pair it does not list over the protocol is outlined and counted as *XML only*. Everything else can also be routed live.
- **Copy live routing in** copies the switcher's current routing into the file. **Send to (switcher)** routes the switcher live to match the file and skips XML-only pairs.
- **Presets:** **Store preset** saves the file's routing as a library preset. Any preset (library or switcher) can be loaded into a file. Live and XML presets share ids, so a preset made from a file can be recorded into a macro, and the reverse also works.
- **Download edited XML:** the whole file with only the changed `sourceId` values rewritten. Every other byte stays the same.
- **Download audio mapping only:** just the mapping inside its `Profile` wrapper, e.g. to restore while recording a macro (Blackmagic forum advice; untested by us).
- **Raw elements** switches to the generic editor (any attribute of any element, or a section picked by element path) for files without that structure.

**Limit:** the element names come from a third-party published Constellation 8K sample, not from Blackmagic documentation. Detection uses the attribute shape (`id` + `sourceId`), not the names. Restore an edited file to a switcher that isn't on air first.

### API

Ports, M/Es, aux and windows are 0-based. Audio ids are atem-connection's full ids (`source or output id × 65536 + channel pair`).
`GET|POST /api/bmd/devices {kind:'videohub'|'atem', name, host, port?, enabled?, simulator?}` · `PUT|DELETE /api/bmd/devices/:id` · `POST /api/bmd/devices/:id/reconnect` ·
`POST /api/bmd/videohub/:id/route {output, input}` or `{routes:[…]}` · `PUT /api/bmd/videohub/:id/label {kind:'input'|'output', index, label}` · `PUT /api/bmd/videohub/:id/lock {output, mode:'lock'|'unlock'|'force'}` ·
`POST /api/bmd/atem/:id/{program|preview} {me, input}` · `POST /api/bmd/atem/:id/{cut|auto} {me}` · `POST /api/bmd/atem/:id/aux {aux, input}` · `POST /api/bmd/atem/:id/multiview {mv, window, input}` ·
`POST /api/bmd/atem/:id/audio-route {output, source}` or `{routes:[…]}` · `POST /api/bmd/atem/:id/audio-output-name {output, name}` · `POST /api/bmd/atem/:id/save-startup` ·
`POST /api/bmd/atem/:id/audio-presets {name, routes?}` · `POST /api/bmd/audio-presets {name, routes}` (library) · `GET /api/bmd/audio-presets/:id` · `POST /api/bmd/audio-presets/:id/recall` · `DELETE /api/bmd/audio-presets/:id` ·
`POST /api/bmd/atem/:id/audio-macro {index, name, preset?, overwrite?}` (record routing into macro `index`, 0-based) ·
`POST /api/bmd/atem-xml/parse {xml, path?}` (includes `mapping`) · `POST /api/bmd/atem-xml/routes {xml, routes:{outputId: sourceId}}` · `POST /api/bmd/atem-xml/apply {xml, edits:[{el, attr, value, tag?}]}` · `POST /api/bmd/atem-xml/extract {xml, elements:[el]}`.
Live device state is in `GET /api/state` / the WebSocket snapshot under `bmd`.

### Not tested on real hardware

- **Videohub:** tested only against the built-in protocol simulator, which follows the v2.3 document. Not yet run against a real Videohub.
- **ATEM:** program / preview / aux / multiview use long-standing atem-connection calls. Constellation audio routing uses atem-connection's AROC support, which has only been tested by its author on a TVS HD8. Nexus Control has been tested against an in-process fake, not a real switcher. Do the first audio routing test on a spare aux.
- **MADI → aux pair live:** routing a MADI input pair to an aux SDI output pair over the protocol is untested on hardware. The ids are listed by the switcher, and Companion users report live aux routing on Constellation HD 2 M/E and 4K 4 M/E (aux 12 ch 15/16 ← talkback, [companion-module-bmd-atem#343](https://github.com/bitfocus/companion-module-bmd-atem/issues/343)).
- **Record to macro:** that the switcher records audio routing commands into a macro comes from MixEffect's docs ("Set All Settings" while recording) and BMD forum posts. It is not tested by us.
- **XML:** the structure comes from a third-party published sample, not a file of yours. Restore an edited file to a switcher that isn't on air first.

### Constellation test checklist (spare aux, not on air)

1. Add the ATEM by IP and open **ATEM → Audio routing**. Check that the output list (Aux 1…n × 8 pairs, MADI outs) and the source list (inputs × pairs, MADI 1…32, mic, talkback, program …) match the model.
2. Set Aux *n* ch 1/2 ← an SDI input pair, then TAKE. Confirm it on a monitor or meter.
3. Set Aux *n* ch 3/4 ← **MADI 5**, then TAKE. If the cell snaps back or the switcher ignores it, MADI → aux is not live on that firmware. Note it, and use the XML tab for it.
4. **Bulk → Embed a source's pairs 1:1** (Input *n* → Aux *n*), then TAKE. All 8 pairs should follow.
5. **Record to macro…** into an empty slot, change a route by hand, then run the macro from ATEM Software Control. The routing should come back.
6. **File → Save As** in ATEM Software Control, then open the file in the XML tab. Check the grid, the XML-only count and that **Changes** is empty. Change one MADI pair, then **Download edited XML** and **File → Restore** it. Check the switcher.

## Hardware test checklist (real Ultrix)

The SW-P-08 extended-command byte layout `[cmd, matrix, level, destHi, destLo, srcHi, srcLo]` (cmds 129–132, 149, 151) matches the simulator, but **it has not been verified on hardware yet**. Do the first test with a single spare destination.

1. **Enable SW-P-08 on the Ultrix.** In DashBoard, open the Ultrix → *Configuration → Third-party / Protocols*. Add a **SW-P-08** (Probel/General Switcher) session on **TCP port 8910**, matrix 1 (index 0), and ensure the levels map to V + A1–A16. Note whether the session is in "matrix mode" (it affects byte order; see step 5).
2. Make sure the Nexus Control host can reach it: `nc -vz <ultrix-ip> 8910`.
3. Run `npm start`, open **Configuration → Router connection**, untick *Use built-in simulator*, enter the Ultrix IP and port 8910, tick *Debug frame logging*, and click **Save & reconnect**. The status should show *connected*. If it doesn't, the last error says why (refused / timeout).
   On **Configuration → Router size**, enter the Ultrix's real source and destination counts and save. Then build the virtuals and destinations: type them in, paste from Excel, import a CSV, or start with *Generate 1:1* and rename.
4. **Tally dump:** the header badge should go green ("Ultrix connected"). On the Router size page, check the driver stats. *Levels dumped* should list all 17 levels, and *outside configured size* should be 0. The log shows TX cmd 149 (extended dump). If a level gets no reply, the driver falls back to standard cmd 21 for that level, and if a level is still silent it interrogates each destination on it. Spot-check 3–4 cells against DashBoard. A cell showing `#n unmapped` means the physical source has no virtual yet.
5. **Verify the extended layout.** On the test destination, type a known source into **V**. In the log (or `curl -H "authorization: Bearer <token>" :8787/api/debug/frames`) the TX frame should be `10 02 82 00 00 DH DL SH SL <btc> <chk> 10 03`: `82` = cmd 130 extended connect, matrix 0, level 0, 0-based dest/src, big-endian. Check that the Ultrix answers with RX `84 …` (connected) carrying the same values and that the route appears in DashBoard on the right level.
   - If the route lands on the wrong level or matrix, tick *Matrix-mode swap* on the Router connection page, save, and repeat.
   - If the dest and source are off by one or byte-swapped, save the hex lines and report them; the fix belongs in `src/swp08/messages.ts`.
6. Repeat step 5 on **A1** and **A16** (level bytes `01` and `10`; `10` is DLE-stuffed as `10 10`), then use the **All levels** column with a test virtual.
7. **Outside change:** route the test destination from a hardware panel or DashBoard. The cell should update within a second; a subscribed cell should show as diverged and raise an alert.
8. **Lock:** lock the test destination in Surge and try to route it. It should be reported as *held* and nothing should be sent.
9. **Reconnect:** pull the network cable or disable the protocol session for about 10 s, then restore it. The badge should go red, then green, followed by a fresh tally dump.
10. Untick *Debug frame logging* for normal operation.

## Layout

- `src/swp08/codec.ts`: framing (DLE STX … BTC CHK DLE ETX), DLE stuffing, checksum, ACK/NAK, streaming parser
- `src/swp08/messages.ts`: standard (01–04, 21–23) and extended (129–132, 149, 151) messages
- `src/swp08/driver.ts`: TCP client with an ACK-gated send queue, NAK/timeout retry, reconnect with backoff, and tally-dump resync on every connect
- `src/sim/`: Ultrix simulator (any size, 17 levels; ACK/NAK, Connected broadcast, interrogate, extended tally dump; test hooks `externalRoute`, `kick`, `nakNext`)
- `src/engine/`: routing engine and SQLite store (sql.js/WASM, debounced atomic file writes)
- `src/videohub/`: Videohub Ethernet Protocol parser, TCP driver (ACK/NAK, PING, reconnect) and protocol simulator
- `src/atem/`: ATEM driver on atem-connection (switcher, aux, multiview, Fairlight audio routing, record to macro), in-process fake ATEM, offset-preserving ATEM XML editor with the audio-mapping model
- `web/src/BmdAudio.tsx`: audio routing grid / crosspoint / bulk / changes views shared by the live and XML tabs; `test/fixtures/atem-mapping.ts`: synthetic Constellation-shaped XML generator
- `src/bmd/`: Blackmagic device list, connections, audio routing presets
- `src/server/`: Fastify REST, `ws` WebSocket, single-account token auth
- `web/`: React + AG Grid UI

## Engine rules (as in design v0.2)

- Sources map each level to an Ultrix number. Virtuals map each level to another source, on the same level or an override level. Chains are at most 8 deep, and a DFS on every edit rejects cycles.
- Taking a **virtual** source subscribes the taken levels. Taking a **physical** source breaks the subscription on the taken levels only (answer 5).
- A repoint reroutes every subscribed destination, including through nested virtuals, and sends only the crosspoints that change. Locked or protected destinations are skipped and reported as `held`.
- Routes go confirming → confirmed when the matching Connected arrives. If none arrives within 2 s, an alert is raised.
- External changes (Connected messages or a dump mismatch) follow the policy (answer 4). `flag` (the default) marks the subscription diverged and alerts, and the operator chooses Reassert or Release. `follow` and `reassert` are also implemented.
- Locks block everyone. A protect blocks everyone except its owner.

## API (Bearer token from `POST /api/login`)

`GET /api/state` · `GET /api/log` · `POST /api/take {vdest, vsource, levels?}` → `{routed, skipped[], held[]}` ·
`POST /api/vsources {name, levels?}` · `PATCH|DELETE /api/vsources/:id` · `PUT /api/vsources/:id/levels/:level {target|null}` ·
`POST /api/vdests {name, levels?:{level:dest}}` · `PATCH|DELETE /api/vdests/:id` · `PUT /api/vdests/:id/levels/:level {dest|null}` ·
`GET|PUT /api/config/connection {host, port, matrixModeSwap, debugFrames, useSimulator}` (PUT reconnects; GET returns settings + status) · `GET|PUT /api/config/size {sources, dests, matrix}` · `POST /api/resync` · `GET /api/config/{sources|dests}/csv` ·
`POST /api/config/{sources|dests}/import {csv, replace}` · `POST /api/config/{kind}/bulk {rows:[{name, levels}]}` · `POST /api/config/{kind}/generate {count?, prefix?}` ·
`DELETE /api/subscriptions/:dest/:level` · `POST /api/divergence/:dest/:level {action}` ·
`PUT /api/locks/:vdest {mode:'lock'|'protect'|null}` · `PUT /api/policy {policy}` · `WS /ws?token=` (snapshot plus events).
All ports and levels are 0-based in the API; the UI shows them 1-based.

## Companion / control-surface API (v0.9)

For the Bitfocus Companion module ([companion-module-surgepoint-nexuscontrol](https://github.com/surgepointprod/companion-module-surgepoint-nexuscontrol)) and other clients:

- **Run it reachable from the Companion machine:** `HOST=0.0.0.0 SURGE_PASSWORD=<something> npm start` (port 8787, or `PORT=`). With the default `HOST=localhost` only the same computer can connect.
- **API tokens:** *Configuration → API tokens*. Name one per device (e.g. "Companion PCR1") and create it. The secret (`nxc_…`) is shown once. Tokens don't expire. Revoking one rejects it immediately and drops its WebSocket (close code 4001). The list shows the prefix, created and last-used times. API: `GET /api/tokens`, `POST /api/tokens {name}`, `DELETE /api/tokens/:id`.
- **Actor names:** a token acts as `admin:<token name>`. Takes and lock changes may pass `panel` (Companion sends the deck/panel name), so the log and lock owner read `admin:Companion PCR1@PCR1`. Protect lets only that exact owner route.
- **`GET /api/version`** (no auth): `{name, version, api: 1, schema, features}`.
- **Resolved routes:** the state/snapshot has `routes[vdestId] = {vs, mixed, levels: {level: {port, vs}}}`. `vs` is the source the destination shows on all its levels, or `null` if the levels are mixed or unmapped.
- **Keep-alive:** the server pings WebSocket clients every 15 s and drops dead ones. Clients may also send `{"type":"ping"}` and get `{"type":"pong","ts":…}` back.

## Not done / stubbed

- **The extended-command byte layout is UNVERIFIED.** The code assumes `[cmd, matrix, level, destHi, destLo, srcHi, srcLo]` and a 151 dump of `[cmd, m, l, count, firstHi, firstLo, words…]`. Check both against the Probel SW-P-08 spec or a real Ultrix before going on-air. Framing, checksum and standard addressing match the cited sources.
- Names come only from the Configuration pages. Reading Ultrix names (SW-P-08 100/102/106/107, extended 228/229/234) is not wired up.
- Not built yet (later milestones): TSL tally, salvos, the Companion module, name sets and the route-log UI. Route-log rows are already written.
- WebSocket pushes a full snapshot (throttled to 50 ms) after changes. That is fine for MVP sizes, but large matrices need deltas.
- Only one Ultrix connection; no redundant router or controller. Videohubs and ATEMs are separate routers with their own pages and are not part of the Ultrix grid, virtuals or buses.
- The driver emits `resynced` when the dump requests are ACKed. The last level's dump frames can arrive slightly after that.

### UMD names not reliably updating on a multiviewer (v0.10.5)

- Each name goes out as **its own packet**: one TCP write or one UDP datagram, spaced by *Packet gap (ms)* (default 5). Older versions sent every name in one write, and some displays (Carbonite) drop or mis-read packets that arrive coalesced.
- Every name is resent every *Refresh (s)* (default 3 for new devices), and all of them are resent right after a TCP (re)connect, so a missed update fixes itself.
- TCP uses keepalive (3 s), a 5 s connect timeout and a 1–5 s reconnect backoff. If the display stops reading, the connection is dropped and re-opened.
- The device editor shows **Names out**: connection state, packets/bytes, reconnects, errors, and the last name sent per address with its time. It also has a **Resend all names** button. API: `GET /api/tsl/devices/:id/out`, `POST /api/tsl/devices/:id/resend`.
- Names the Carbonite echoes back in its tally packets are ignored.
- What to try: raise *Packet gap* to 10–20 ms. Set *Refresh* to 2–3 s. Switch *Out transport* between TCP (5727 for 3.1) and UDP (4490) to see which one your Carbonite version accepts. Check that the addresses in **Names out** match the addresses in **Received**.

## Troubleshooting: page stuck on "Connecting…" / 404

- **Open http://localhost:8787 (or http://127.0.0.1:8787).** By default the server binds `HOST=localhost`, which covers IPv4 and IPv6 loopback (macOS resolves `localhost` to `::1`).
- **To reach it from other machines:** `HOST=0.0.0.0 SURGE_PASSWORD=<something> npm start`, then browse to `http://<this-machine-ip>:8787`. Set a real password first, because the default is admin/surge.
- **404 / "web UI not built":** run `npm start` inside the nexus-control folder (formerly surge-router). It builds the UI. Paths now resolve from the repo, so the working directory no longer matters.
- **"Connecting…" forever (older versions):** this was caused by a saved login token from a different database. The UI now checks the token over HTTP and drops you back to sign-in. If the server itself is down, a red "can't reach the Surge Router server" banner appears and the UI keeps retrying. On an old build, hard-reload or clear the site's storage.

## UI (v0.7)

- **Left sidebar** replaces the top bar: navigation (Routing; Configuration → Sources, Destinations, Virtuals, Buses, Router size, Router connection), router status, the Direct routing toggle and the external-change policy at the top; diverged routes, alerts, the legend and a **keyboard shortcuts** list scroll underneath. `«` collapses it (remembered per browser).
- **Queued vs pending:** routes you type are **queued** (yellow) until you press **TAKE** (Ctrl+⏎) or **Clear**; a route sent to the router and awaiting confirmation is **pending** (⏳). Turn on Direct routing (sidebar toggle) to skip the queue; the red **● DIRECT ROUTING ENABLED ●** badge then replaces TAKE in the routing toolbar.
- **Fonts:** IBM Plex Sans (UI) and IBM Plex Mono (port numbers, ids, code), self-hosted via `@fontsource` so the app works with no internet. Change them in one place: `--ui-font` / `--mono-font` at the top of `web/src/style.css`.
- **Icon:** `web/public/favicon.svg` (crosspoint grid with a lit node) plus PNG fallbacks; regenerate them with `npx tsx scripts/render-icon.ts`.

![icon](docs/icon.png)
