# Nexus → Blackmagic MultiView tally (Arduino + 3G-SDI Shield)

This guide sets up firmware that listens for **Nexus TSL 3.1 UDP** (the same packets Nexus already sends for UMD/tally out) and drives **program/preview tally** on a **Blackmagic 3G-SDI Shield for Arduino**, which embeds ATEM-compatible SDI tally for a standalone **MultiView** (last SDI input).

**Physical hardware was not tested in this workstream.** Compile/host tests only prove the sketch builds and the TSL parser matches Nexus encoding. Validate on your bench before air.

## Scope

| In | Out of scope |
|---|---|
| TSL **3.1** UDP from Nexus | TSL **5.0** (not implemented) |
| Program + preview bits → BMD camera IDs | UMD text on MultiView labels over IP (MultiView labels are Setup/Ethernet, not TSL) |
| I²C control of the BMD shield | Changing Nexus runtime code (not required) |
| Uno R3 + W5500 Ethernet + BMD shield | Claiming an untested shield stack “just works” without your verification |

## Authoritative references

- Blackmagic MultiView manual (SDI tally on last input; Ethernet protocol is routing/config, not tally inject):  
  https://documents.blackmagicdesign.com/UserManuals/BlackmagicMultiViewManual.pdf
- Blackmagic 3G-SDI Shield for Arduino manual (`setCameraTally`, I²C, 12 V power):  
  https://documents.blackmagicdesign.com/UserManuals/ShieldForArduinoManual.pdf
- Blackmagic camera / Control for Arduino downloads:  
  https://www.blackmagicdesign.com/developer/products/camera/sdk-and-software  
  https://www.blackmagicdesign.com/support
- Arduino Ethernet Shield 2 (W5500) overview:  
  https://docs.arduino.cc/hardware/ethernet-shield-rev2/
- Nexus TSL 3.1 codec used on the wire: `src/tsl/codec.ts` (`encode31` / `decode31`) in this repo

## BOM (supported starter target)

| Item | Notes |
|---|---|
| **Arduino Uno R3** (or R3-footprint clone) | AVR ATmega328P; matches BMD header layout |
| **Blackmagic 3G-SDI Shield for Arduino** | Stack on Uno; communicate over **I²C** (A4/A5) |
| **Arduino Ethernet Shield 2 (W5500)** *or* W5500 module on SPI | SPI: D11/D12/D13, SS **D10**, SD **D4**. I²C left free for BMD |
| **12 V DC supply for the BMD shield** | Required — powering the Uno USB alone is **not** enough for the BMD shield (official manual) |
| Ethernet cable | Same LAN as the Nexus host |
| SDI coax | Shield **SDI OUT** → MultiView **last input** (input **4** on MultiView 4 / 4 HD, input **16** on MultiView 16) |

### Stacking / pins (from published pinouts — verify on your boards)

Intended order (bottom → top):

1. Uno R3  
2. Ethernet Shield 2 (W5500)  
3. BMD 3G-SDI Shield (stackable headers)

| Function | Pins | Conflict with W5500? |
|---|---|---|
| BMD I²C (preferred) | A4 SDA, A5 SCL | No — Ethernet uses SPI |
| BMD Serial (alternate) | D0/D1 | Avoid — keep I²C mode |
| W5500 SPI | D11–D13, SS D10 | No overlap with I²C |
| W5500 SD | D4 | Unused by this sketch |

**Do not assert this stack until you have powered it and seen Serial + link LEDs.** If a mechanical/header conflict appears, use a **W5500 breakout** wired to the same SPI pins instead of a second full-size shield, and keep the BMD shield on the Uno.

### Power

1. Solder BMD stackable headers per the shield manual.  
2. Mount shields.  
3. Plug **12 V into the BMD shield barrel** (powers Arduino as well per BMD).  
4. Do **not** rely on USB-only power for the BMD shield.  
5. Optional USB to the Uno for Serial monitoring only after 12 V is present.

## Toolchain & flash

### 1. Install Arduino IDE or `arduino-cli`

- IDE: https://www.arduino.cc/en/software  
- CLI: https://arduino.github.io/arduino-cli/

### 2. Board support

Install **Arduino AVR Boards** (Uno).

### 3. Libraries

1. **Ethernet** (Arduino official, W5500 / Ethernet Shield 2).  
2. **Official Blackmagic Control for Arduino / BMDSDIControl** from Blackmagic support/developer downloads — **required for hardware**.  

   This repo ships `vendor/BMDSDIControl/` as a **compile stub** matching the documented API only. For a real shield:

   - Install the official library into your Arduino `libraries` folder as `BMDSDIControl`.  
   - Ensure the stub is **not** preferred on the include path (do not copy the stub into global libraries when flashing hardware).

### 4. Configure firmware

Edit `firmware/BMDTslTally/config.h`:

- `USE_DHCP` / static IP  
- `TSL_UDP_PORT` (default **4490**, Nexus Ultrix 3.1 UDP)  
- `ADDR_MAP` — TSL address → BMD camera / MultiView input number  
- `PGM_BIT` / `PVW_BIT` — must match the Nexus **TSL output** device (Nexus defaults: program **1**, preview **2**)  
- `STALE_TIMEOUT_MS` — clear tallies if Nexus stops sending  
- `FILTER_SRC_IP` — optional lock to Nexus host IP  
- `BMD_I2C_ADDRESS` — default `0x6E` unless changed in BMD Setup

**Program / preview semantics**

- TSL 3.1 control byte: bits 0–3 = tally 1–4; Nexus OUT sets bit `(pgmBit−1)` for program and `(pvwBit−1)` for preview (`src/tsl/hub.ts`).  
- Firmware maps those bits to `setCameraTally(camera, program, preview)` on the shield.  
- Carbonite *switcher input* devices often use pgm bit 2 / pvw bit 1; that is for tally **in** from a switcher. For this bridge, set the Nexus **out** device bits to what you put in `config.h` (usually leave Nexus defaults 1/2).

### 5. Compile & upload

Arduino IDE: open `firmware/BMDTslTally/BMDTslTally.ino`, board **Arduino Uno**, upload.

`arduino-cli` example (paths adjust to your install):

```bash
arduino-cli compile --fqbn arduino:avr:uno \
  --library hardware/bmd-tsl-tally/vendor/BMDSDIControl \
  hardware/bmd-tsl-tally/firmware/BMDTslTally
arduino-cli upload -p /dev/ttyACM0 --fqbn arduino:avr:uno \
  hardware/bmd-tsl-tally/firmware/BMDTslTally
```

(Use the official BMD library path instead of `vendor/` for hardware.)

## Nexus TSL output config

No Nexus code change. Create or edit a TSL device:

| Field | Value |
|---|---|
| Direction | **Out** (or Both if you also ingest elsewhere) |
| Protocol | **3.1** |
| Out transport | **UDP** |
| Host | Arduino Ethernet IP |
| Port | same as `TSL_UDP_PORT` (4490) |
| sendTally | **on** (required — names-only will not light borders) |
| Out map | address → destination for each MultiView window / camera |
| pgmBit / pvwBit | match `config.h` (default 1 / 2) |
| refreshS | e.g. 3 (keeps tallies fresh; stale timeout clears if packets stop) |

Network: Arduino and Nexus on the same L2/L3 path; allow UDP to the listen port. Prefer static IP + `FILTER_SRC_IP` in production (**network trust**: TSL UDP is unauthenticated — anyone on the LAN who can spoof packets can change tally).

## MultiView setup

1. Enable **SDI Tally** overlay (Setup / switches — see MultiView manual).  
2. Connect shield **SDI OUT** to MultiView input **4** or **16** (model-dependent).  
3. Align MultiView input / camera numbers with `ADDR_MAP` camera IDs.  
4. MultiView 4 HD: optional tally override / camera number fields in Setup.  
5. **No SDI into the shield:** BMD shield can generate black + tally (manual). Pass-through of switcher PGM into shield IN is optional if you also need camera control passthrough — this sketch only overrides tally.

## Verification (bench)

1. Serial 115200: expect IP print and `Listening UDP 4490`.  
2. From a PC on the LAN, send a known 18-byte TSL 3.1 packet (or use Nexus Force program on a mapped source).  
3. Serial should log `TSL addr N → cam M pgm=1 pvw=0` (etc.).  
4. MultiView last-input tally borders follow.  
5. Stop sending: after `STALE_TIMEOUT_MS`, tallies clear.  
6. Host parser tests (no hardware):  
   `npx tsx hardware/bmd-tsl-tally/host-tests/tsl31_parse.test.mjs`

## Troubleshooting

| Symptom | Check |
|---|---|
| No Serial / no tally LED on shield | 12 V on BMD barrel; I²C address; `setOverride(true)` path |
| DHCP fails | Cable, switch; try static IP |
| Packets ignored | Nexus host/port; `FILTER_SRC_IP`; protocol 3.1 UDP; sendTally on |
| Wrong window tallies | `ADDR_MAP` vs MultiView input order; pgm/pvw bits |
| Tallies stick on | refresh from Nexus; reduce `STALE_TIMEOUT_MS` |
| Compile finds stub only | Expected in CI; install official BMD library for hardware |

## Firmware limitations

- TSL 3.1 only; TSL 5.0 ignored if received.  
- Max 16 distinct camera IDs in the map table.  
- Display text in TSL packets is ignored (tally bits only).  
- No TLS/auth on UDP.  
- CI compile uses API stub — **does not prove** I²C/SDI behaviour.

## Network trust

Treat the Arduino listen port like any tally GPI: restrict LAN access, filter source IP, and do not expose UDP 4490 to untrusted networks.
