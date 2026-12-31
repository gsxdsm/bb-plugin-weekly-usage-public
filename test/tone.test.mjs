import assert from "node:assert/strict";
import test from "node:test";
import { toneFor } from "../lib/pacing.ts";

const tone = (usedPercent, status) => toneFor({ usedPercent, status });

test("keeps the pace tone below the near-limit warning", () => {
  for (const status of ["under", "on-pace", "ahead", "way-ahead", "unknown"]) {
    assert.equal(tone(74.9, status), status);
  }
});
test("warns from 75% used unless under pace", () => {
  for (const status of ["on-pace", "ahead", "way-ahead", "unknown"]) {
    assert.equal(tone(75, status), "warning");
    assert.equal(tone(89.9, status), "warning");
  }
  assert.equal(tone(89.9, "under"), "under");
});
test("is red from 90% used whatever the pace", () => {
  for (const status of ["under", "on-pace", "ahead", "way-ahead", "unknown"]) {
    assert.equal(tone(90, status), "way-ahead");
  }
});
