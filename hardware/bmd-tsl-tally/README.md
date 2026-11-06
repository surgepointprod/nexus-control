# Blackmagic TSL tally bridge (Arduino)

Firmware + setup guide for driving a **Blackmagic 3G-SDI Shield for Arduino** from **Nexus TSL 3.1 UDP** output (program/preview → MultiView SDI tally).

- **Guide:** [SETUP.md](./SETUP.md)
- **Sketch:** [firmware/BMDTslTally/](./firmware/BMDTslTally/)
- **Host parser tests:** [host-tests/](./host-tests/) (no hardware)
- **Compile stub:** [vendor/BMDSDIControl/](./vendor/BMDSDIControl/) — replace with the official Blackmagic library for hardware

**Hardware not tested in CI.** See SETUP.md for BOM, wiring, Nexus config, and limitations.
