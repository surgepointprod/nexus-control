#pragma once
/*
 * Nexus → Blackmagic 3G-SDI Shield tally bridge — compile-time config.
 *
 * Match pgmBit / pvwBit to the Nexus TSL *output* device (same fields as in
 * the Nexus UI). Nexus defaults are program bit 1, preview bit 2. Carbonite
 * switcher *input* devices often use program 2 / preview 1 — that is for
 * tally IN from a switcher, not for this bridge unless you set the OUT
 * device the same way.
 *
 * TSL 3.1 packet (Nexus encode31 in src/tsl/codec.ts):
 *   byte0 = 0x80 + address (0–126)
 *   byte1 = tally1..4 in bits 0..3; brightness in bits 4..5 (ignored here);
 *           bit7 must be 0 or the packet is rejected
 *   byte2..17 = 16 ASCII display characters (ignored for tally)
 * Nexus OUT sets bit (pgmBit-1) for program and (pvwBit-1) for preview
 * (hub.ts sendDevice). Default Nexus OUT: pgmBit=1, pvwBit=2.
 */

// ----- Network (W5500 Ethernet Shield 2 / compatible) -----
// Set USE_DHCP to 0 and fill STATIC_* for a fixed address (recommended on air).
#define USE_DHCP 1
#define STATIC_IP   192, 168, 0, 50
#define STATIC_DNS  192, 168, 0, 1
#define STATIC_GW   192, 168, 0, 1
#define STATIC_SN   255, 255, 255, 0

// UDP listen port — Nexus TSL device "port" (out) must match.
// Ultrix/Nexus default for TSL 3.1 UDP is 4490 (see src/tsl/hub.ts ULTRIX_PORTS).
#define TSL_UDP_PORT 4490

// Optional: only accept datagrams from this IPv4 (0,0,0,0 = any).
// Prefer locking to the Nexus host on a production LAN.
#define FILTER_SRC_IP 0, 0, 0, 0

// ----- Blackmagic shield (I2C) -----
// Default from Blackmagic Shield for Arduino Setup utility.
#define BMD_I2C_ADDRESS 0x6E

// ----- TSL → camera map -----
// TSL address (0–126) → Blackmagic camera / MultiView input number (1–99).
// End the list with { 255, 0 }. Duplicate TSL addresses: last wins.
struct AddrMap { uint8_t tslAddr; uint8_t cameraId; };
static const AddrMap ADDR_MAP[] = {
  { 1, 1 },
  { 2, 2 },
  { 3, 3 },
  { 4, 4 },
  { 255, 0 },
};

// Which TSL 3.1 tally bits mean program / preview (1–4), matching Nexus OUT device.
#define PGM_BIT 1
#define PVW_BIT 2

// Clear all mapped tallies if no valid TSL packet arrives for this many ms.
#define STALE_TIMEOUT_MS 3000UL

// Serial status (115200). Safe with I2C shield control (Serial pins unused by BMD).
#define STATUS_BAUD 115200
