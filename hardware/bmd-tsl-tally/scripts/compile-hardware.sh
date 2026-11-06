#!/usr/bin/env bash
# Compile flashable firmware against real BMDSDIControl. Never uses CI stub.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
SKETCH="$ROOT/hardware/bmd-tsl-tally/firmware/BMDTslTally"
FQBN="${FQBN:-arduino:avr:uno}"

if [[ -z "${BMDSDICONTROL_PATH:-}" ]]; then
  echo "Set BMDSDICONTROL_PATH to your installed BMDSDIControl directory" >&2
  echo "  (from Blackmagic support installer, or a local copy — see LIBRARY.md)" >&2
  echo "Example: BMDSDICONTROL_PATH=\$HOME/Documents/Arduino/libraries/BMDSDIControl $0" >&2
  exit 2
fi
if [[ "$BMDSDICONTROL_PATH" == *stub-BMDSDIControl* ]] || [[ "$BMDSDICONTROL_PATH" == */ci/stub* ]]; then
  echo "Refusing: stub library is not allowed for hardware compile." >&2
  exit 2
fi
if [[ ! -f "$BMDSDICONTROL_PATH/BMDSDIControl.h" ]]; then
  echo "No BMDSDIControl.h at BMDSDICONTROL_PATH=$BMDSDICONTROL_PATH" >&2
  exit 2
fi
if grep -q 'BMDSDIControl_IS_CI_STUB' "$BMDSDICONTROL_PATH/BMDSDIControl.h" 2>/dev/null; then
  echo "Refusing: BMDSDIControl.h looks like the CI stub." >&2
  exit 2
fi

echo "Compiling $SKETCH against $BMDSDICONTROL_PATH"
arduino-cli compile --fqbn "$FQBN" --library "$BMDSDICONTROL_PATH" "$SKETCH" "$@"
echo "OK — flash only this binary. Physical hardware remains untested in this repo's CI."
