#pragma once
#include <Arduino.h>

/** TSL UMD protocol 3.1 — one display message is exactly 18 bytes. */
static const uint8_t TSL31_LEN = 18;
static const uint8_t TSL31_ADDR_BASE = 0x80;
static const uint8_t TSL31_ADDR_MAX = 126;

struct Tsl31Msg {
  uint8_t address;     // 0–126
  bool tally[4];       // bits 1–4
  uint8_t brightness;  // 0–3
};

/**
 * Parse one 18-byte TSL 3.1 packet at data[0..17].
 * Rejects short buffers, address out of range, and control byte with bit7 set
 * (same rules as Nexus decode31 in src/tsl/codec.ts).
 */
inline bool tsl31ParseOne(const uint8_t *data, size_t len, Tsl31Msg *out) {
  if (!data || !out || len < TSL31_LEN) return false;
  const uint8_t h = data[0];
  const uint8_t c = data[1];
  if (h < TSL31_ADDR_BASE || h > 0xFE) return false;
  if (c & 0x80) return false;
  const uint8_t addr = (uint8_t)(h - TSL31_ADDR_BASE);
  if (addr > TSL31_ADDR_MAX) return false;
  out->address = addr;
  out->tally[0] = (c & 0x01) != 0;
  out->tally[1] = (c & 0x02) != 0;
  out->tally[2] = (c & 0x04) != 0;
  out->tally[3] = (c & 0x08) != 0;
  out->brightness = (c >> 4) & 0x03;
  return true;
}

/**
 * Scan a UDP payload for back-to-back (or resynced) 3.1 packets.
 * Calls onMsg for each valid packet. Ignores leftover trailing bytes.
 * Returns number of messages accepted.
 */
template <typename Fn>
inline uint16_t tsl31ParseAll(const uint8_t *data, size_t len, Fn onMsg) {
  uint16_t n = 0;
  size_t i = 0;
  while (len - i >= TSL31_LEN) {
    Tsl31Msg m;
    if (tsl31ParseOne(data + i, len - i, &m)) {
      onMsg(m);
      n++;
      i += TSL31_LEN;
    } else {
      i++; // resync on next candidate header byte
    }
  }
  return n;
}

inline bool tsl31BitOn(const Tsl31Msg &m, uint8_t bit1to4) {
  if (bit1to4 < 1 || bit1to4 > 4) return false;
  return m.tally[bit1to4 - 1];
}
