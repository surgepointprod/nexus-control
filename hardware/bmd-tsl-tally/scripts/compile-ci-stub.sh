#!/usr/bin/env bash
# CI-only compile against no-op stub. Output must NEVER be uploaded.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
SKETCH="$ROOT/hardware/bmd-tsl-tally/firmware/BMDTslTally"
STUB="$ROOT/hardware/bmd-tsl-tally/ci/stub-BMDSDIControl"
FQBN="${FQBN:-arduino:avr:uno}"
echo "CI stub compile (not for upload)"
arduino-cli compile --fqbn "$FQBN" \
  --build-property "compiler.cpp.extra_flags=-DBMD_TSL_ALLOW_STUB_BUILD" \
  --library "$STUB" \
  "$SKETCH"
echo "Stub build OK — do not upload this artifact."
