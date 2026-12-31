import assert from "node:assert/strict";
import test from "node:test";
import { computePacing, toneFor, WEEK_MS } from "../lib/pacing.ts";

// Halfway through the week, so even pace is 50% used.
const at = (usedPercent) => computePacing({ usedPercent, resetsAt: new Date(WEEK_MS).toISOString(), nowMs: WEEK_MS / 2 });
const tone = (usedPercent) => toneFor(at(usedPercent));

test("is green at or below even pace, including within on pace", () => {
  for (const used of [30, 44, 50]) assert.equal(tone(used), "under");
  assert.equal(at(44).status, "on-pace");
});
test("stays neutral slightly over pace, then amber, then red", () => {
  assert.equal(tone(51), "on-pace");
  assert.equal(tone(65), "ahead");
  assert.equal(tone(72), "way-ahead");
});
test("keeps the near-limit colours", () => {
  const near = (usedPercent, deltaPercent, status) => toneFor({ usedPercent, deltaPercent, status });
  assert.equal(near(80, -5, "on-pace"), "ahead");
  assert.equal(near(80, -20, "under"), "under");
  assert.equal(near(92, -5, "on-pace"), "way-ahead");
});
test("leaves limits without pacing neutral", () => {
  assert.equal(toneFor({ usedPercent: 10, status: "on-pace" }), "on-pace");
});
