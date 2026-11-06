#pragma once
/*
 * COMPILE STUB — public API surface documented in:
 *   https://documents.blackmagicdesign.com/UserManuals/ShieldForArduinoManual.pdf
 *
 * For hardware flashing, install the official Blackmagic "Control for Arduino"
 * package from https://www.blackmagicdesign.com/support (or developer camera
 * SDK page) and remove this stub from the include path / libraries folder so
 * the real BMDSDIControl is used.
 */
#include <Arduino.h>
#include <Wire.h>

class BMD_SDITallyControl_I2C {
public:
  explicit BMD_SDITallyControl_I2C(int /*address*/) {}
  void begin() { Wire.begin(); }
  void setOverride(bool /*on*/) {}
  void setCameraTally(int /*cameraNumber*/, bool /*program*/, bool /*preview*/) {}
};

class BMD_SDICameraControl_I2C {
public:
  explicit BMD_SDICameraControl_I2C(int /*address*/) {}
  void begin() { Wire.begin(); }
  void setOverride(bool /*on*/) {}
};
