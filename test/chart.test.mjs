import assert from "node:assert/strict";
import test from "node:test";
import { chartHistory, WEEK_MS } from "../lib/pacing.ts";

const ag = "acp-antigravity";
const reset = WEEK_MS + 10;
test("uses the current weekly reading without writing synthetic history", () => {
  const history = Object.freeze([]);
  assert.deepEqual(chartHistory(ag, history, reset, 123, 93),
    { start: 10, estimated: true, points: [{ at: 123, usedPercent: 93 }] });
});
test("ends the estimate at the earliest reading of this week", () => {
  const samples = [200, 50, 30, 9].map(at => ({ at, usedPercent: 1 }));
  const chart = chartHistory(ag, samples, reset, 100, 2);
  assert.deepEqual(chart.points, [samples[2], samples[1]]);
  assert.equal(chart.estimated, true);
  assert.equal(chartHistory(ag, [{ at: 10, usedPercent: 0 }], reset, 100, 1).estimated, false);
});
test("excludes expired or future weeks and preserves the other providers' two-sample rule", () => {
  for (const now of [9, reset, reset + 1]) assert.equal(chartHistory(ag, [], reset, now, 93), null);
  assert.equal(chartHistory("codex", [{at: 30, usedPercent: 2}], reset, 50, 2), null);
});
