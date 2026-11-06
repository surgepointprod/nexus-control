# Installing BMDSDIControl (required for any flashable build)

Official distribution: install **Control for Arduino** / Blackmagic 3G-SDI Shield software from  
https://www.blackmagicdesign.com/support  
or the developer page  
https://www.blackmagicdesign.com/developer/products/camera/sdk-and-software  
then copy the installed `BMDSDIControl` folder into your Arduino `libraries` directory  
(see Shield manual: https://documents.blackmagicdesign.com/UserManuals/ShieldForArduinoManual.pdf).

Blackmagic’s public download pages may ask you to register on their site; this project does **not** automate that signup.

## Verified public source used for compile checks in this PR

A third-party open mirror redistributes the library with Blackmagic’s copyright and redistribution license:

https://github.com/kasperskaarhoj/SKAARHOJ-Open-Engineering/tree/master/ArduinoLibs/BMDSDIControl

For CI/agent compile-against-real-code we clone that tree locally (outside the firmware archive).  
That mirror’s `I2CPhysical` headers historically expect `begin(int)` while the **official manual and TallyBlink example** use `BMD_SDITallyControl_I2C(addr)` + `begin()` + `setOverride(true)` + `setCameraTally(...)`. Our sketch follows the **manual**. A small local compatibility patch may be needed on the mirror for `arduino-cli` to accept that API; prefer the installer package from Blackmagic when flashing.

**Do not flash a build linked against `ci/stub-BMDSDIControl`.**
