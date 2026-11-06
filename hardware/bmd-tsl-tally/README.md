# Blackmagic TSL tally bridge (Arduino) — prototype

Nexus **TSL 3.1 UDP** → **Blackmagic 3G-SDI Shield** program/preview tally for standalone MultiView (SDI last input).

| | |
|---|---|
| Guide | [SETUP.md](./SETUP.md) |
| Library install | [LIBRARY.md](./LIBRARY.md) |
| Sketch | [firmware/BMDTslTally/](./firmware/BMDTslTally/) |
| Host tests | `npm run test:bmd-tsl` |
| CI stub (not for flash) | [ci/](./ci/) |

**Not ready-to-air.** Physical hardware untested. User archives exclude the CI stub. Flashable builds require official `BMDSDIControl` (see LIBRARY.md).
