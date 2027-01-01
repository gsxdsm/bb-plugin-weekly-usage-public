import assert from "node:assert/strict";
import test from "node:test";
import { computePacing, toneFor, WEEK_MS } from "../lib/pacing.ts";

// Halfway through the week, so even pace is 50% used.
const at = (usedPercent) => computePacing({ usedPercent, resetsAt: new Date(WEEK_MS).toISOString(), nowMs: WEEK_MS / 2 });
const tone = (usedPercent) => toneFor(at(usedPercent));

test("is under or on pace (both green) up to 7 points over", () => {
  assert.equal(tone(30), "under");
  for (const used of [44, 50, 57]) assert.equal(tone(used), "on-pace");
});
test("turns amber, then red, further over pace", () => {
  assert.equal(tone(65), "ahead");
  assert.equal(tone(72), "way-ahead");
});
test("keeps the near-limit colours", () => {
  const near = (usedPercent, status) => toneFor({ usedPercent, status });
  assert.equal(near(80, "on-pace"), "ahead");
  assert.equal(near(80, "under"), "under");
  assert.equal(near(92, "on-pace"), "way-ahead");
});
test("shows limits without pacing as on pace", () => {
  assert.equal(toneFor({ usedPercent: 10, status: "on-pace" }), "on-pace");
});
