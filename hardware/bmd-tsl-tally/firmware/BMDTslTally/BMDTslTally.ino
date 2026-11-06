/*
 * BMDTslTally — Nexus TSL 3.1 UDP → Blackmagic 3G-SDI Shield tally
 *
 * Status: PROTOTYPE for bench bring-up. Physical Uno/shield/MultiView stack
 * has NOT been tested. Pin compatibility is from published pinouts only.
 *
 * Required library: official BMDSDIControl (see ../LIBRARY.md / SETUP.md).
 * A CI no-op stub will fail this build unless -DBMD_TSL_ALLOW_STUB_BUILD.
 *
 * Documented BMD tally init (Shield manual / TallyBlink):
 *   BMD_SDITallyControl_I2C sdiTallyControl(0x6E);
 *   sdiTallyControl.begin();
 *   sdiTallyControl.setOverride(true);   // enable tally override on the shield
 *   sdiTallyControl.setCameraTally(cam, program, preview);
 */

#include <SPI.h>
#include <Ethernet.h>
#include <EthernetUdp.h>
#include <BMDSDIControl.h>
#include "config.h"
#include "tsl31.h"

#if defined(BMDSDIControl_IS_CI_STUB) && !defined(BMD_TSL_ALLOW_STUB_BUILD)
#error "Linked CI no-op BMDSDIControl stub. Install official BMDSDIControl for hardware (see LIBRARY.md). For CI-only compile pass -DBMD_TSL_ALLOW_STUB_BUILD — never upload that binary."
#endif

#if PGM_BIT < 1 || PGM_BIT > 4 || PVW_BIT < 1 || PVW_BIT > 4
#error "PGM_BIT and PVW_BIT must be 1–4 (Nexus TSL OUT device fields)"
#endif

static byte mac[] = { 0xDE, 0xAD, 0xBE, 0xEF, 0xFE, 0x01 };
static EthernetUDP udp;
static BMD_SDITallyControl_I2C sdiTally(BMD_I2C_ADDRESS);

static const uint8_t MAX_CAM = 16;
static uint8_t camIds[MAX_CAM];
static bool camPgm[MAX_CAM];
static bool camPvw[MAX_CAM];
static bool camDirty[MAX_CAM];
static uint32_t camLastMs[MAX_CAM];
static uint8_t camCount = 0;

static bool ethOk = false;
static uint32_t ethRetryMs = 0;
static const uint32_t ETH_RETRY_MS = 5000UL;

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
    camLastMs[camCount] = 0;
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
    sdiTally.setCameraTally((int)camIds[i], camPgm[i], camPvw[i]);
    camDirty[i] = false;
  }
}

static void clearCam(uint8_t i, const char *why) {
  if (!camPgm[i] && !camPvw[i]) { camLastMs[i] = 0; return; }
  camPgm[i] = false;
  camPvw[i] = false;
  camDirty[i] = true;
  camLastMs[i] = 0;
  Serial.print(F("clear cam "));
  Serial.print(camIds[i]);
  Serial.print(F(": "));
  Serial.println(why);
}

static void clearAllTallies(const char *why) {
  for (uint8_t i = 0; i < camCount; i++) clearCam(i, why);
  applyShield();
}

static void onTslMsg(const Tsl31Msg &m) {
  // brightness in bits 4–5 is intentionally ignored (display only; not tally)
  const uint8_t cam = cameraForTsl(m.address);
  if (!cam) return;
  const int8_t ix = camIndex(cam);
  if (ix < 0) return;
  const bool pgm = tsl31BitOn(m, PGM_BIT);
  const bool pvw = tsl31BitOn(m, PVW_BIT);
  camLastMs[ix] = millis();
  if (camPgm[ix] == pgm && camPvw[ix] == pvw) return;
  camPgm[ix] = pgm;
  camPvw[ix] = pvw;
  camDirty[ix] = true;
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
    Serial.println(F("DHCP failed — will retry"));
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
    Serial.println(F("Ethernet link down (will keep trying)"));
  }
  Serial.print(F("IP "));
  Serial.println(Ethernet.localIP());
  udp.stop();
  udp.begin(TSL_UDP_PORT);
  Serial.print(F("Listening UDP "));
  Serial.println(TSL_UDP_PORT);
  return true;
}

void setup() {
  Serial.begin(STATUS_BAUD);
  while (!Serial && millis() < 2000) {}
  Serial.println(F("BMDTslTally — Nexus TSL 3.1 → BMD SDI tally"));
  Serial.println(F("PROTOTYPE — physical stack not validated in CI"));
#if defined(BMDSDIControl_IS_CI_STUB)
  Serial.println(F("WARNING: CI stub library — tally I2C is no-op; do not use on air"));
#endif

  buildCamTable();
  Serial.print(F("Mapped cameras: "));
  Serial.println(camCount);

  // Official init: begin() then setOverride(true) so shield embeds our tally
  sdiTally.begin();
  sdiTally.setOverride(true);
  clearAllTallies("startup");

  ethOk = beginEthernet();
  ethRetryMs = millis();
}

void loop() {
#if USE_DHCP
  if (ethOk) Ethernet.maintain();
#endif

  if (!ethOk) {
    if (millis() - ethRetryMs >= ETH_RETRY_MS) {
      ethRetryMs = millis();
      ethOk = beginEthernet();
    }
  } else {
    static bool linkWasUp = true;
    const bool linkUp = Ethernet.linkStatus() != LinkOFF;
    if (linkUp && !linkWasUp) {
      Serial.println(F("Ethernet link up — rebinding UDP"));
      udp.stop();
      udp.begin(TSL_UDP_PORT);
    }
    if (!linkUp && linkWasUp) Serial.println(F("Ethernet link down"));
    linkWasUp = linkUp;
  }

  int packetSize = ethOk ? udp.parsePacket() : 0;
  while (packetSize > 0) {
    IPAddress remote = udp.remoteIP();
    if (!srcAllowed(remote)) {
      uint8_t sink[32];
      while (udp.available()) udp.read(sink, sizeof(sink));
      packetSize = udp.parsePacket();
      continue;
    }
    static uint8_t buf[256];
    const int n = udp.read(buf, sizeof(buf));
    if (n > 0) {
      tsl31ParseAll(buf, (size_t)n, onTslMsg);
      applyShield();
    }
    packetSize = udp.parsePacket();
  }

  // Per-camera stale clear (Nexus may refresh only some addresses)
  const uint32_t now = millis();
  bool any = false;
  for (uint8_t i = 0; i < camCount; i++) {
    if (camLastMs[i] == 0) continue;
    if ((now - camLastMs[i]) >= STALE_TIMEOUT_MS) {
      clearCam(i, "stale");
      any = true;
    }
  }
  if (any) applyShield();
}
