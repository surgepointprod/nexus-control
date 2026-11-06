#pragma once
/*
 * CI-ONLY no-op stub. Defines BMDSDIControl_IS_CI_STUB.
 * Firmware refuses to build against this unless -DBMD_TSL_ALLOW_STUB_BUILD is set.
 * Never use for upload / hardware. Not included in the user firmware archive.
 */
#define BMDSDIControl_IS_CI_STUB 1
#include <Arduino.h>
#include <Wire.h>

class BMD_SDITallyControl_I2C {
public:
  explicit BMD_SDITallyControl_I2C(int /*address*/) {}
  void begin() { Wire.begin(); }
  void setOverride(bool /*on*/) {}
  void setCameraTally(int /*cameraNumber*/, bool /*program*/, bool /*preview*/) {}
};
