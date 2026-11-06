/*
 * BMDTslTally — Nexus TSL 3.1 UDP → Blackmagic 3G-SDI Shield tally
 *
 * Supported starter hardware (pinouts from published docs; stack not
 * physically verified in CI — see SETUP.md):
 *   - Arduino Uno R3
 *   - Arduino Ethernet Shield 2 (W5500) on SPI (D10–D13, D4 SD)
 *   - Blackmagic 3G-SDI Shield for Arduino on I2C (A4/A5), 12 V into BMD barrel
 *
 * Scope: TSL 3.1 UDP only (not TSL 5.0). No Nexus runtime changes required:
 * configure a Nexus TSL Out/Both device to send 3.1 UDP + tally to this board.
 */

#include <SPI.h>
#include <Ethernet.h>
#include <EthernetUdp.h>
#include <BMDSDIControl.h>
#include "config.h"
#include "tsl31.h"

#if PGM_BIT < 1 || PGM_BIT > 4 || PVW_BIT < 1 || PVW_BIT > 4
#error "PGM_BIT and PVW_BIT must be 1–4"
#endif

static byte mac[] = { 0xDE, 0xAD, 0xBE, 0xEF, 0xFE, 0x01 };
static EthernetUDP udp;
static BMD_SDITallyControl_I2C sdiTally(BMD_I2C_ADDRESS);

static const uint8_t MAX_CAM = 16;
static uint8_t camIds[MAX_CAM];
static bool camPgm[MAX_CAM];
static bool camPvw[MAX_CAM];
static bool camDirty[MAX_CAM];
static uint8_t camCount = 0;
static uint32_t lastPktMs = 0;
static bool allClear = true;

static bool srcFilterActive() {
  const byte f[] = { FILTER_SRC_IP };
  return !(f[0] == 0 && f[1] == 0 && f[2] == 0 && f[3] == 0);
}

static bool srcAllowed(IPAddress ip) {
  if (!srcFilterActive()) return true;
  const byte f[] = { FILTER_SRC_IP };
  return ip[0] == f[0] && ip[1] == f[1] && ip[2] == f[2] && ip[3] == f[3];
}

static int8_t camIndex(uint8_t cameraId) {
  for (uint8_t i = 0; i < camCount; i++) if (camIds[i] == cameraId) return (int8_t)i;
  return -1;
}

static void buildCamTable() {
  camCount = 0;
  for (uint8_t i = 0; ADDR_MAP[i].tslAddr != 255 && camCount < MAX_CAM; i++) {
    if (ADDR_MAP[i].cameraId == 0) continue;
    if (camIndex(ADDR_MAP[i].cameraId) >= 0) continue;
    camIds[camCount] = ADDR_MAP[i].cameraId;
    camPgm[camCount] = false;
    camPvw[camCount] = false;
    camDirty[camCount] = true;
    camCount++;
  }
}

static uint8_t cameraForTsl(uint8_t tslAddr) {
  uint8_t found = 0;
  for (uint8_t i = 0; ADDR_MAP[i].tslAddr != 255; i++) {
    if (ADDR_MAP[i].tslAddr == tslAddr) found = ADDR_MAP[i].cameraId;
  }
  return found;
}

static void applyShield() {
  for (uint8_t i = 0; i < camCount; i++) {
    if (!camDirty[i]) continue;
    sdiTally.setCameraTally(camIds[i], camPgm[i], camPvw[i]);
    camDirty[i] = false;
  }
}

static void clearAllTallies(const char *why) {
  for (uint8_t i = 0; i < camCount; i++) {
    if (camPgm[i] || camPvw[i]) {
      camPgm[i] = false;
      camPvw[i] = false;
      camDirty[i] = true;
    }
  }
  applyShield();
  allClear = true;
  Serial.print(F("tally cleared: "));
  Serial.println(why);
}

static void onTslMsg(const Tsl31Msg &m) {
  const uint8_t cam = cameraForTsl(m.address);
  if (!cam) return;
  const int8_t ix = camIndex(cam);
  if (ix < 0) return;
  const bool pgm = tsl31BitOn(m, PGM_BIT);
  const bool pvw = tsl31BitOn(m, PVW_BIT);
  if (camPgm[ix] == pgm && camPvw[ix] == pvw) return;
  camPgm[ix] = pgm;
  camPvw[ix] = pvw;
  camDirty[ix] = true;
  allClear = false;
  Serial.print(F("TSL addr "));
  Serial.print(m.address);
  Serial.print(F(" → cam "));
  Serial.print(cam);
  Serial.print(F(" pgm="));
  Serial.print(pgm ? 1 : 0);
  Serial.print(F(" pvw="));
  Serial.println(pvw ? 1 : 0);
}

static bool beginEthernet() {
#if USE_DHCP
  Serial.println(F("Ethernet: DHCP…"));
  if (Ethernet.begin(mac) == 0) {
    Serial.println(F("DHCP failed"));
    return false;
  }
#else
  IPAddress ip(STATIC_IP), dns(STATIC_DNS), gw(STATIC_GW), sn(STATIC_SN);
  Serial.println(F("Ethernet: static"));
  Ethernet.begin(mac, ip, dns, gw, sn);
#endif
  delay(200);
  if (Ethernet.hardwareStatus() == EthernetNoHardware) {
    Serial.println(F("No W5500 Ethernet hardware"));
    return false;
  }
  if (Ethernet.linkStatus() == LinkOFF) {
    Serial.println(F("Ethernet cable not connected (will keep trying)"));
  }
  Serial.print(F("IP "));
  Serial.println(Ethernet.localIP());
  return true;
}

void setup() {
  Serial.begin(STATUS_BAUD);
  while (!Serial && millis() < 2000) { /* Uno native USB N/A; timeout ok */ }
  Serial.println(F("BMDTslTally — Nexus TSL 3.1 → BMD SDI tally"));
  Serial.println(F("Hardware test: not claimed by CI; see SETUP.md"));

  buildCamTable();
  Serial.print(F("Mapped cameras: "));
  Serial.println(camCount);

  sdiTally.begin();
  sdiTally.setOverride(true);
  clearAllTallies("startup");

  if (!beginEthernet()) {
    Serial.println(F("Ethernet init failed — retrying in loop"));
  }
  udp.begin(TSL_UDP_PORT);
  Serial.print(F("Listening UDP "));
  Serial.println(TSL_UDP_PORT);
  lastPktMs = millis();
}

void loop() {
  // Maintain DHCP lease when used
#if USE_DHCP
  Ethernet.maintain();
#endif

  // Soft-reconnect: if link was down and came back, re-begin UDP
  static bool linkWasUp = true;
  const bool linkUp = Ethernet.linkStatus() != LinkOFF;
  if (linkUp && !linkWasUp) {
    Serial.println(F("Ethernet link up — rebinding UDP"));
    udp.stop();
    udp.begin(TSL_UDP_PORT);
  }
  linkWasUp = linkUp;

  int packetSize = udp.parsePacket();
  while (packetSize > 0) {
    IPAddress remote = udp.remoteIP();
    if (!srcAllowed(remote)) {
      // Drain and ignore
      uint8_t sink[32];
      while (udp.available()) udp.read(sink, sizeof(sink));
      packetSize = udp.parsePacket();
      continue;
    }

    // Bound read — TSL 3.1 bursts are small; cap protects the Uno stack
    static uint8_t buf[256];
    const int n = udp.read(buf, sizeof(buf));
    if (n > 0) {
      const uint16_t got = tsl31ParseAll(buf, (size_t)n, onTslMsg);
      if (got) {
        lastPktMs = millis();
        applyShield();
      }
      // Malformed / unsupported frames: ignored safely (no crash)
    }
    packetSize = udp.parsePacket();
  }

  if (!allClear && (millis() - lastPktMs) >= STALE_TIMEOUT_MS) {
    clearAllTallies("stale timeout");
  }
}
