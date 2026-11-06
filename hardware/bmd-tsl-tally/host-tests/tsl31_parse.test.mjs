/**
 * Host-side fixtures for the Arduino TSL 3.1 parser rules (mirrors tsl31.h +
 * Nexus src/tsl/codec.ts decode31 / encode31). No hardware involved.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { encode31, decode31, decode31All, V31_LEN } from "../../../src/tsl/codec.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");

function bitOn(tally, bit1to4) {
  return !!tally[bit1to4 - 1];
}

function mapPgmPvw(msg, pgmBit, pvwBit) {
  return { pgm: bitOn(msg.tally, pgmBit), pvw: bitOn(msg.tally, pvwBit) };
}

// --- program / preview / both / off with Nexus default bits (pgm=1, pvw=2) ---
{
  const pgm = encode31({ address: 1, tally: [true, false, false, false], brightness: 3, text: "CAM1" });
  const m = decode31(pgm);
  assert.equal(m.address, 1);
  assert.deepEqual(mapPgmPvw(m, 1, 2), { pgm: true, pvw: false });
}
{
  const pvw = encode31({ address: 2, tally: [false, true, false, false], brightness: 3, text: "CAM2" });
  assert.deepEqual(mapPgmPvw(decode31(pvw), 1, 2), { pgm: false, pvw: true });
}
{
  const both = encode31({ address: 3, tally: [true, true, false, false], brightness: 3, text: "CAM3" });
  assert.deepEqual(mapPgmPvw(decode31(both), 1, 2), { pgm: true, pvw: true });
}
{
  const off = encode31({ address: 4, tally: [false, false, false, false], brightness: 3, text: "CAM4" });
  assert.deepEqual(mapPgmPvw(decode31(off), 1, 2), { pgm: false, pvw: false });
}

// Carbonite-style OUT bits (pgm=2, pvw=1) — only if Nexus device configured that way
{
  const carb = encode31({ address: 1, tally: [false, true, false, false], brightness: 3, text: "PGM" });
  assert.deepEqual(mapPgmPvw(decode31(carb), 2, 1), { pgm: true, pvw: false });
}

// Multi-frame datagram (Nexus may send paced singles; still parse back-to-back)
{
  const a = encode31({ address: 1, tally: [true, false, false, false], brightness: 3, text: "A" });
  const b = encode31({ address: 2, tally: [false, true, false, false], brightness: 3, text: "B" });
  const { msgs, rest } = decode31All(Buffer.concat([a, b]));
  assert.equal(msgs.length, 2);
  assert.equal(rest.length, 0);
  assert.deepEqual(mapPgmPvw(msgs[0], 1, 2), { pgm: true, pvw: false });
  assert.deepEqual(mapPgmPvw(msgs[1], 1, 2), { pgm: false, pvw: true });
}

// Partial / truncated — ignore
{
  const full = encode31({ address: 5, tally: [true, false, false, false], brightness: 3, text: "X" });
  const { msgs } = decode31All(full.subarray(0, 10));
  assert.equal(msgs.length, 0);
}

// Malformed: bit7 set on control byte
{
  const bad = Buffer.alloc(V31_LEN, 0x20);
  bad[0] = 0x80 + 1;
  bad[1] = 0x81;
  assert.equal(decode31(bad), null);
}

// Malformed: header too low
{
  const bad = Buffer.alloc(V31_LEN, 0x20);
  bad[0] = 0x10;
  bad[1] = 0x01;
  assert.equal(decode31(bad), null);
}

// Resync after junk byte
{
  const good = encode31({ address: 7, tally: [true, true, false, false], brightness: 2, text: "SYNC" });
  const { msgs } = decode31All(Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), good]));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].address, 7);
  assert.deepEqual(mapPgmPvw(msgs[0], 1, 2), { pgm: true, pvw: true });
}

// Fixture files round-trip
for (const name of ["pgm.bin", "pvw.bin", "both.bin", "off.bin", "multi.bin"]) {
  const buf = readFileSync(join(fixtures, name));
  const { msgs } = decode31All(buf);
  assert.ok(msgs.length >= 1, name);
}

console.log("tsl31_parse.test.mjs: OK");
