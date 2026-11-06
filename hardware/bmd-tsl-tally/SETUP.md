# Nexus → Blackmagic MultiView tally (Arduino + 3G-SDI Shield)

**Status: prototype / bench bring-up — not a ready-to-air release.**  
Physical Uno + Ethernet + BMD shield + MultiView has **not** been tested here. Host parser tests and `arduino-cli` compiles only prove sketch structure and TSL parsing against Nexus’s codec. Treat first power-up as experimental.

Firmware listens for **Nexus TSL 3.1 UDP** (same 18-byte packets Nexus already sends) and drives **program/preview** on a **Blackmagic 3G-SDI Shield for Arduino** for standalone MultiView SDI tally (last input).

## Scope

| In | Out of scope |
|---|---|
| TSL **3.1** UDP from Nexus | TSL **5.0** |
| Program + preview bits → BMD camera IDs | MultiView UMD labels over IP |
| I²C control of the BMD shield | Nexus runtime code changes |
| Documented pinout-compatible parts list | Claiming a verified multi-shield stack |

## Authoritative references

- MultiView manual (SDI tally on last input; Ethernet ≠ tally inject):  
  https://documents.blackmagicdesign.com/UserManuals/BlackmagicMultiViewManual.pdf
- 3G-SDI Shield manual (`begin`, `setOverride`, `setCameraTally`, 12 V):  
  https://documents.blackmagicdesign.com/UserManuals/ShieldForArduinoManual.pdf
- Control for Arduino / support downloads:  
  https://www.blackmagicdesign.com/support  
  https://www.blackmagicdesign.com/developer/products/camera/sdk-and-software
- Arduino Ethernet Shield Rev2:  
  https://docs.arduino.cc/hardware/ethernet-shield-rev2/
- Nexus wire format: `src/tsl/codec.ts` (`encode31` / `decode31`)
- Library install notes: [LIBRARY.md](./LIBRARY.md)

## Intended hardware (pinout-checked only)

These parts are chosen so published pinouts **do not obviously collide**. That is **not** the same as a tested stack.

| Item | Role |
|---|---|
| Arduino Uno R3 | AVR host |
| Blackmagic 3G-SDI Shield | I²C A4/A5; **12 V into BMD barrel** (USB alone is insufficient per BMD) |
| Arduino Ethernet Shield 2 (W5500) *or* W5500 module on SPI | D10–D13, SD D4 |
| Ethernet + SDI coax | LAN to Nexus; shield SDI OUT → MultiView input **4** or **16** |

Suggested mechanical order if you try stacking: Uno → Ethernet Shield 2 → BMD shield (stackable headers). **Verify on your boards** before relying on it. If headers/power conflict, use a W5500 breakout on the same SPI pins instead of a second full-size shield.

## Install BMDSDIControl (required before any hardware compile/upload)

1. Download **Control for Arduino** / Shield software from Blackmagic support or the developer page (links above). Their site may require registration — do that yourself; we do not automate signup.  
2. Copy the installed `BMDSDIControl` folder into your Arduino `libraries` directory (Shield manual, “Installing Arduino Library Files”).  
3. Confirm examples such as **TallyBlink** appear under File → Examples → BMDSDIControl.

### Documented tally API (must match your installed library)

```cpp
BMD_SDITallyControl_I2C sdiTallyControl(0x6E); // I2C address from BMD Setup
sdiTallyControl.begin();                        // init bus + shield
sdiTallyControl.setOverride(true);              // enable tally override (required)
sdiTallyControl.setCameraTally(cam, program, preview);
```

This sketch uses that sequence. A CI no-op stub **cannot** be uploaded: the sketch `#error`s unless you deliberately pass `-DBMD_TSL_ALLOW_STUB_BUILD` (CI only).

## Configure firmware

Edit `firmware/BMDTslTally/config.h`:

| Setting | Notes |
|---|---|
| `USE_DHCP` / static IP | Prefer static on air |
| `TSL_UDP_PORT` | Default **4490** (Nexus Ultrix 3.1 UDP) |
| `ADDR_MAP` | TSL address → BMD camera / MultiView input (1–99) |
| `PGM_BIT` / `PVW_BIT` | Must match Nexus **TSL OUT** device (defaults **1** / **2**) |
| `STALE_TIMEOUT_MS` | Per-camera clear if that address goes quiet |
| `FILTER_SRC_IP` | Optional lock to Nexus host |
| `BMD_I2C_ADDRESS` | Default `0x6E` |

**Bits:** TSL 3.1 byte1 bits 0–3 = tally 1–4; bits 4–5 = brightness (ignored); Nexus OUT sets `(pgmBit−1)` / `(pvwBit−1)` (`hub.ts`). Display text is ignored.

## Compile & upload (official library only)

**Never** pass `--library …/ci/stub-BMDSDIControl` for a flashable build.

### Arduino IDE

1. Install official `BMDSDIControl` as above.  
2. Open `firmware/BMDTslTally/BMDTslTally.ino`.  
3. Board: **Arduino Uno**.  
4. **Verify**, then **Upload** only if Verify succeeded against the official library.

### arduino-cli (hardware)

```bash
# After BMDSDIControl is in your Arduino libraries path, e.g.:
#   ~/Documents/Arduino/libraries/BMDSDIControl
arduino-cli compile --fqbn arduino:avr:uno \
  hardware/bmd-tsl-tally/firmware/BMDTslTally

arduino-cli upload -p /dev/ttyACM0 --fqbn arduino:avr:uno \
  hardware/bmd-tsl-tally/firmware/BMDTslTally
```

Helper (fails if stub would be used): `hardware/bmd-tsl-tally/scripts/compile-hardware.sh`

### CI-only stub compile (not for upload)

```bash
arduino-cli compile --fqbn arduino:avr:uno \
  --build-property "compiler.cpp.extra_flags=-DBMD_TSL_ALLOW_STUB_BUILD" \
  --library hardware/bmd-tsl-tally/ci/stub-BMDSDIControl \
  hardware/bmd-tsl-tally/firmware/BMDTslTally
```

Without `-DBMD_TSL_ALLOW_STUB_BUILD`, linking the stub **fails at compile time**.

## Nexus TSL output

No Nexus code change. TSL device:

| Field | Value |
|---|---|
| Direction | Out (or Both) |
| Protocol | **3.1** |
| Out transport | **UDP** |
| Host / Port | Arduino IP / `TSL_UDP_PORT` |
| sendTally | **on** |
| Out map | address → destination |
| pgmBit / pvwBit | match `config.h` |
| refreshS | e.g. 3 |

**Trust:** TSL UDP is unauthenticated — filter source IP and keep the port off untrusted networks.

## MultiView

1. Enable SDI Tally overlay.  
2. Shield **SDI OUT** → last input (4 or 16).  
3. Align camera numbers with `ADDR_MAP`.  
4. No SDI into the shield is OK (shield can generate black + tally per BMD).

## Verification

1. Serial 115200: IP + `Listening UDP`.  
2. Force program on a mapped Nexus source; Serial shows `pgm=1`.  
3. Borders on MultiView (bench).  
4. Stop updates for one address → that camera clears after `STALE_TIMEOUT_MS`.  
5. Host tests (no hardware): `npm run test:bmd-tsl`

## Troubleshooting

| Symptom | Check |
|---|---|
| Compile mentions CI stub / `#error` | Install official library; do not use `ci/stub` for upload |
| No tally on Multiview | 12 V on BMD; `setOverride(true)` path; SDI last input; sendTally |
| DHCP loops | Cable; try static IP |
| Wrong window | `ADDR_MAP` / pgm·pvw bits |

## Limitations

- Prototype: physical stack unproven in this repo’s CI.  
- TSL 3.1 only; ≤16 camera IDs; no auth.  
- User firmware archive excludes the CI stub on purpose.
