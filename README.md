# Nexus Control

**Nexus Control by [Surge Point Productions](https://www.surgepointproductions.com)** — formerly "Surge Router".

Magnum-style control system for Ross Ultrix (SW-P-08), Blackmagic Videohub and Blackmagic ATEM routers, any number of each, with tie lines between them. This repo covers design-doc milestone M1 and the core of M2:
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
npm test            # vitest: codec, engine, driver↔simulator over TCP, multi-router storage + migration, ATEM / Videohub mapping, tie-line path finding
npm run typecheck
npm run e2e         # full stack: REST/WS → engine → driver → TCP → simulator (300×300×17)
npm run e2e:ui      # headless Chromium: routing grid (skipped levels, unmapped tally, fill-down, paste, pending, locks), config grids (Excel paste, CSV import/export), router size
npm run e2e:bmd     # headless Chromium: Videohub (TCP protocol simulator) + ATEM (simulator) routers on the routing grid, ATEM audio levels, switcher page, tie line + system route, signal flow, record to macro, XML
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

## Multiple routers: Ultrix, Videohub, ATEM (v0.12, ports by number v0.12.1, ATEM tally v0.13)

![ATEM router grid](docs/screenshot-atem-grid.png)

Every router works like the Ultrix: its own **Sources / Destinations / Virtuals / Buses** lists, the same Excel-like routing grid (type-ahead, fill-down, paste, queued + TAKE or Direct routing, locks, tally, external change policy, diverged routes), CSV import / export and a size / connection page. Pick the router in the sidebar (**Router**); the grid, configuration lists and Side panel follow it.

![routers](docs/screenshot-routers.png)

Add routers under **System → Routers** by type, any number of each (e.g. 2 Ultrix, 3 Videohubs, 2 ATEMs):
- **Ross Ultrix (SW-P-08):** host / port (or the built-in simulator), size and levels (1–17).
- **Blackmagic Videohub:** IP (TCP 9990) or the built-in 40×40 simulator.
- **Blackmagic ATEM:** IP (UDP 9910) or the built-in 2 M/E Constellation HD-like simulator.

The first router (id 1, "Ultrix") is the existing database: its tables, names, routes and connection settings are used as they are, so upgrading from v0.11 changes nothing for it. Blackmagic devices added in v0.11 become routers (once, on first start). The default router cannot be removed; rename it or point it at another Ultrix.

**Ports are numbers only, exactly like the Ultrix.** Nothing is named from the Videohub's labels or the ATEM's source names: you add the Sources, Destinations and Virtuals you want, name them however you like, and give each its router port number (and levels). A port with no Source shows as `#n` (unmapped), as on the Ultrix. The device's own label for a port appears only as a hint (a tooltip on the grid and configuration cells, and next to the number in the tie-line pickers). The router size follows the device. *Generate 1:1* (`SRC 001…`) works for Ultrix and Videohub routers; an ATEM has none because its video and audio ports differ.

Upgrading a v0.12.0 Videohub / ATEM router: the Sources, Destinations and Virtuals that v0.12.0 created from device names are removed once on first start (ATEM port numbering was reordered too, below); anything you add afterwards stays.

### Videohub router

![videohub grid](docs/screenshot-videohub-grid.png)

- One level, **V**. Source *n* = input *n*, destination *n* = output *n*.
- A lock / protect in Nexus Control locks that Videohub output (protocol `O`). An output locked by another client (`L`) refuses routes from Nexus Control.
- **Router connection → Pull labels from Videohub** renames the Sources / Destinations you mapped to ports from the Videohub's labels (it never creates any); **Push names to Videohub** writes your names as labels. Both only run when you click.
- Protocol: Blackmagic *Videohub Ethernet Protocol* v2.3. The cache is built only from the Videohub's own status updates; `PING:` every 10 s and reconnect with backoff.

### ATEM router

![atem sources](docs/screenshot-atem-sources.png)

Levels **V, A1–A8**:
- **V** = the video source of an aux (SDI) output.
- **A1–A8** = embedded pairs 1/2 … 15/16 of each aux output, on Constellation / TVS HD8 class switchers with audio routing. MADI outputs are destinations on their pairs (pair 1/2 = A1).

**Port numbers** (1-based, as you type them on **Sources / Destinations**; the ATEM's own label is only a hint):
- video sources: SDI input *n* = port *n* (1–20 on a Constellation), then colour bars, colours, media players, M/E program / preview, black,
- audio sources: `Input 1 1/2` = 1, `Input 1 3/4` = 2 … `Input 1 15/16` = 8, `Input 2 1/2` = 9 and so on, then microphone, TRS, MADI 1…, media players, talkback, program, mix-minus, *No Audio* last,
- destinations: Aux *n* = port *n*, then MADI outputs.

Add them like Ultrix sources: a **Source** has one port and the levels it is used on, so a video source is port 5 on `V`, and an audio pair is audio port 10 on `A1-A8` (the destination column picks the output pair, so a source `MADI 5` typed in the A2 column of `AUX3` routes it to Aux 3 ch 3/4). Combine them in a **Virtual**, for example `CAM1` = V ← `CAM1 V`, A1 ← `CAM1 1/2`, A2 ← `CAM1 3/4` …, so typing **CAM1** in the All levels column routes picture and sound in one take. The audio pairs of an SDI input *n* are audio ports *8n−7 … 8n*.

Port numbers are given once per switcher id and stored, so a firmware update or a new MADI card adds ports at the end instead of moving existing ones (**Router size** lists them).

![atem virtuals](docs/screenshot-atem-virtuals.png)

**Switcher** (ATEM routers only): Program / Preview per M/E, **CUT**, **AUTO**, multiviewer windows and **Save startup state**. Aux and audio routing are on the grid.

![atem switcher](docs/screenshot-atem.png)

**Macro & XML:**
- **Record to macro:** records the aux sources and every audio output pair as they are now into a macro slot on the switcher (start recording, one command per route, stop). Running that macro later restores the routing without Nexus Control.
- **ATEM Software Control XML:** **Apply file to router** routes the file's audio mapping through the routing engine (as if typed in the grid; locks apply and skipped pairs are listed). **Export router routing to file** writes the current routing into the opened file (only `sourceId` values change) for a switcher that is not live.

![atem macro and xml](docs/screenshot-atem-macro-xml.png)

Control uses [`atem-connection`](https://github.com/Sofie-Automation/sofie-atem-connection) (Sofie / NRK, MIT licence). Audio routing uses its `AROC` support (since v3.3.0), the same commands the Bitfocus Companion ATEM module uses.

### ATEM tally (v0.13)

![atem tally option](docs/screenshot-atem-tally-option.png)

An ATEM router can be a **tally source**: its program bus is red, its preview bus green. Every Source and Virtual mapped to that video port (the `V` level) lights up, in the TSL out map, on the **Tally** page and as the badges in the routing grids. It is on by default for new and existing ATEM routers; **Routers → Edit → Tally source** turns it off.
- **Keyers and DSKs** (sub-option, default on): sources feeding upstream keyers (fill, and the cut of a luma key) and downstream keyers that are on air count as program. A downstream keyer in transition counts as program and preview. DSKs belong to M/E 1 (the main program output).
- **Transition in progress** shows both the outgoing and the incoming source as program and as preview, as the multiviewer does.
- Tally follows tie lines back to the origin like any other tally, is OR-ed with TSL-in tally and other routers, and **forced states (Tally page overrides) still win**.
- Only video ports that are mapped to a Source or Virtual get tally; inputs such as colour bars with no mapping are ignored. M/E program feeding another M/E as a source (cascades) is not followed.

**Per M/E.** The ATEM has one program and one preview per M/E and no per-M/E tally of its own, so Nexus Control offers a choice (**System settings → ATEM tally**):
- **Combined** (default): any M/E's program or preview counts. The TSL out M/E picker is not shown.
- **Per M/E**: tick the M/Es that drive the shared tally (Tally page *Tally* column, grid badges, `srcTally`, Companion). Each **TSL out map row** then gets an **M/E** picker: *All M/Es* (the M/Es ticked in settings, or all when none is restricted) or *M/E n*, which carries only that M/E's ATEM tally. Two multiviewer windows can therefore show different M/E tally for the same source (for example addresses 1 and 2 both on Aux 1, M/E 1 and M/E 2). TSL-in tally and forced overrides apply to every row. The Tally page shows an M/E column per M/E.
- The M/E number applies to every ATEM router in the system.

![tsl out m/e picker](docs/screenshot-tsl-out-me.png)

![settings: atem tally](docs/screenshot-settings-tally.png)

![tally per m/e](docs/screenshot-tally-per-me.png)

Decimator-style display: TSL 3.1 out sets bit 0 (program) and bit 1 (preview) of each address; the unit tests check these bits for each M/E row.

### Tie lines and system routes

![tie lines](docs/screenshot-tie-lines.png)

**System → Tie lines** lists the cables between routers: a destination of one router to a source of another, on the levels it carries. Levels are matched by name, so `V, A1-A8` connects an ATEM's aux (video + 8 pairs) to an Ultrix source on V and A1–A8. Examples: Videohub out 12 → ATEM in 5 on V; ATEM Aux 6 on V, A1–A8 → Ultrix source 40. The **Carrying** column shows what is on each tie now.

A source lives where it physically enters the system. Any routing grid offers the sources of routers that can reach it through tie lines (type-ahead; a name used on more than one router is offered as `Router/Name`). Routing one of them:
- finds a path per level: fewest hops first, then a tie already carrying that source before a free one,
- never breaks a tie that is in use (its far-end source is on a Destination, or feeds another tie, with a different signal),
- skips ties whose sending destination is locked / protected,
- routes every hop on TAKE (or at once in Direct routing). Levels with no usable path are skipped with the reason.

![system route](docs/screenshot-grid-system-route.png)

The cell shows the name where the signal enters (e.g. `Input 3` on an ATEM aux fed by a Videohub), and the tooltip shows the tie and the whole path. If any hop changes outside Nexus Control the route is listed under **Diverged system routes** in the Side panel. A take made directly on that destination ends the system route.

**Reassert** (**System → System settings → Reassert system routes changed outside Nexus Control**, default **off**): when on, a hop that was changed on the device or by another controller is sent again automatically (only the hop that differs). At most 3 times a minute per route; after that the route stays flagged, with one alert, so two controllers never fight. Locked destinations are left alone. When off, the route is only flagged as above.

![system settings](docs/screenshot-settings.png)

**System → Signal flow** draws the routers as boxes and the tie lines between them (read-only; blue = in use).

![signal flow](docs/screenshot-signal-flow.png)

### Tally on every router

All routers feed tally. A TSL device map row picks a **router** and then a destination of that router, so a multiviewer can follow an Ultrix output, a Videohub output or an ATEM aux. Tally follows the signal back to where it enters the system: if an ATEM aux is fed by a Videohub through a tie line, the Videohub source on air gets tally (and so does the source mapped to the tie's input on the ATEM). The UMD text for such a destination is the name of the source where the signal enters. The **Tally** page works on whichever router is selected (force program / preview / off per source), and the routing grids show tally badges on every router.

![tally](docs/screenshot-tally-videohub.png)

![tsl map with routers](docs/screenshot-tsl-router-map.png)

### API

Every routing / configuration endpoint works on the default router as before (`/api/take`, `/api/vsources…`, `/api/vdests…`, `/api/config/…`, `/api/locks/:dest`, `/api/policy`, `/api/divergence…`, `/api/follows…`, `/api/resync`, `/api/log`), and on any router as `/api/routers/:rid/…` (e.g. `POST /api/routers/3/take {vdest, vsource, levels?}`). Companion keeps working unchanged against the default router.
- Routers: `GET|POST /api/routers {type:'ultrix'|'videohub'|'atem', name, host, port?, simulator?, enabled?, sources?, dests?, levels?}` · `PUT|DELETE /api/routers/:id` · `POST /api/routers/:id/reconnect` · `GET /api/routers/:id/state`.
- Tie lines: `GET|POST /api/ties {name?, fromRouter, fromDest, toRouter, toSrc, levels?:'V, A1-A8'}` (ports 0-based) · `PUT|DELETE /api/ties/:id`.
- System take: `POST /api/routers/:rid/take {vdest, vsource, srcRouter, levels?}` (`vsource` is a source of `srcRouter`); the result lists `routed`, `held`, `skipped` and the `paths`.
- Settings: `GET|PUT /api/settings {reassertSysRoutes?: boolean (default false), tallySplit?: 'combined'|'perMe' (default combined), tallyMes?: number[] (0-based M/Es driving the shared tally, empty = all)}`. ATEM router `tally` / `tallyKeyers` (both default true) via `POST|PUT /api/routers`. TSL out rows may carry `me` (0-based or null). The state adds `settings`, `atemMes` and per router `srcTallyMe` ({me: {sourceId: 'pgm'|'pvw'|'both'}}, only in Per M/E mode). `GET /api/state` `features` includes `atemTally` and `tallyPerMe`. Tally: TSL `inMap` / `outMap` rows are `{addr, router?, vdest}` (`router` defaults to 1); `PUT /api/routers/:rid/tally/override/:id {state}`; the state has `srcTally` / `destTally` / `overrides` per router under `routerStates`, and the default router's at the top level as before.
- Videohub: `POST /api/routers/:rid/videohub/pull-labels` · `POST /api/routers/:rid/videohub/push-labels`.
- ATEM: `POST /api/routers/:rid/atem/{program|preview} {me, input}` · `…/{cut|auto} {me}` · `…/multiview {mv, window, input}` · `…/save-startup` · `…/macro {index, name, overwrite?}` · `…/xml-to-router {xml}` · `…/xml-from-router {xml}`. Stateless XML helpers: `POST /api/bmd/atem-xml/{parse|apply|routes|extract}`.
- `GET /api/state` / the WebSocket snapshot: top level = the default router (v0.11 shape), plus `routers`, `routerStates` (every router's snapshot incl. `tieIn` and `sysRoutes`), `ties` and `systemSources`.

### Limits

- A TSL map row follows a destination; mapping a source directly (not through a destination) is not offered.
- An ATEM router always has 9 levels, also on models without audio routing (A1–A8 then have no ports).
- Reassert is off by default and rate limited (3 per minute per route). Ties are not released automatically when the last destination using them changes.
- The v0.11 Videohub list / XY matrix pages, the ATEM audio crosspoint / bulk views and the audio presets are replaced by the router grid; Record to macro and the XML tool remain.

### Not tested on real hardware

- **Videohub:** tested against the built-in protocol simulator only.
- **ATEM tally:** tested against the in-process fake and TSL 3.1 display simulators; key and DSK state names come from atem-connection's type declarations. Not tried with a real ATEM, Decimator or network-to-serial adapter.
- **ATEM:** tested against an in-process fake. Audio routing (`AROC`) has been tested by atem-connection's author on a TVS HD8; routing a MADI input pair to an aux pair live is untested on hardware. Do the first test on a spare aux.
- **Record to macro:** that the switcher records audio routing commands into a macro comes from MixEffect's docs and BMD forum posts.
- **XML:** the structure comes from a third-party published Constellation 8K sample. Restore an edited file to a switcher that is not on air first.

### Constellation test checklist (spare aux, not on air)

1. Add the ATEM under **Routers**, open it, and check **Router size**: aux outputs, MADI outputs, video sources and audio pairs should match the model.
2. In the grid, type an SDI input pair (e.g. `Input 9 1/2`) in the A1 column of a spare aux. Confirm on a meter.
3. Type `MADI 5` in that aux's A2 column. If the cell is flagged diverged or snaps back, MADI to aux is not live on that firmware; use **Macro & XML → Export router routing to file** and restore the file instead.
4. Type the virtual (e.g. `CAM9`) in the All levels column: the aux picture and all 8 pairs should follow.
5. **Record to macro** into an empty slot, change a route by hand, run the macro from ATEM Software Control: the routing should come back.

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
- `src/routers/`: router types (Ultrix, Videohub, ATEM) as engines with their own prefixed tables, the router manager (CRUD, v0.11 migration, tie lines, system takes) and tie-line path finding (`paths.ts`)
- `web/src/Routers.tsx` / `Atem.tsx`: routers, tie lines, signal flow, Blackmagic connection pages; ATEM switcher, macro and XML; `test/fixtures/atem-mapping.ts`: synthetic Constellation-shaped XML generator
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
`POST /api/config/{sources|dests}/import {csv, replace}` · `POST /api/config/{kind}/bulk {rows:[{name, levels}]}` · `POST /api/config/{sources|dests}/generate {count?, prefix?}` (Ultrix, Videohub) ·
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
