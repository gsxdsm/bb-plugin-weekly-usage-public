import assert from "node:assert/strict";
import test from "node:test";
import { fiveHourReading, isFiveHour, mainFiveHour } from "../lib/five-hour.ts";

const now = Date.parse("2027-01-02T05:00:00Z");
const win = (label, kind = null, usedPercent = 0, model = null, resetsAt = null) => ({ label, kind, usedPercent, model, resetsAt });
const week = (model = null) => win("Weekly limit", "weekly", 40, model);

test("matches the kind, whatever the label", () => {
  assert.equal(isFiveHour(win("Gemini Models: Five Hour Limit", "five-hour")), true);
  assert.equal(isFiveHour(win("Session", "five-hour")), true);
});
test("matches 5-hour labels without a telling kind", () => {
  for (const label of ["5-hour limit", "5 hour", "5h", "5 hrs", "Limit (5h)", "five hour", "Five-Hour Limit", "Current session"]) {
    assert.equal(isFiveHour(win(label)), true, label);
    assert.equal(isFiveHour(win(label, "custom")), true, label);
  }
});
test("never matches daily, weekly, monthly or other lengths", () => {
  for (const label of ["Daily", "Weekly limit", "Monthly", "7-day", "5 day", "15-hour limit", "1.5h", "24h", "5 requests", "Weekly (current session)"]) {
    assert.equal(isFiveHour(win(label)), false, label);
  }
  for (const kind of ["daily", "weekly", "monthly"]) assert.equal(isFiveHour(win("5-hour limit", kind)), false, kind);
});

test("live shapes: Antigravity features the weekly limit's model family", () => {
  const gemini = win("Gemini Models: Five Hour Limit", "five-hour", 2.45, "Gemini");
  const claude = win("Claude and GPT models: Five Hour Limit", "five-hour", 80, "Claude and GPT");
  assert.equal(mainFiveHour({ weekly: week("Gemini"), other: [claude, gemini] }), gemini);
  assert.equal(mainFiveHour({ weekly: week("Claude and GPT"), other: [gemini, claude] }), claude);
});
test("live shapes: OpenCode's 5 hour, not its Monthly", () => {
  const five = win("5 hour", "five-hour", 54);
  assert.equal(mainFiveHour({ weekly: week(), other: [win("Monthly", "custom", 64), five] }), five);
});
test("falls back to the window with least left", () => {
  const a = win("5-hour limit", null, 30, "A");
  const b = win("5-hour limit", null, 70, "B");
  assert.equal(mainFiveHour({ weekly: week(), other: [a, b] }), b);
  assert.equal(mainFiveHour({ weekly: null, other: [b, a] }), b);
});
test("works without a weekly limit, and gives nothing when no 5-hour window is reported", () => {
  const five = win("5-hour limit");
  assert.equal(mainFiveHour({ weekly: null, other: [five] }), five);
  assert.equal(mainFiveHour({ weekly: week(), other: [] }), null);
  assert.equal(mainFiveHour({ weekly: null, other: [win("Monthly", "custom", 64)] }), null);
});

const read = (usedPercent, resetsAt = null) => fiveHourReading({ usedPercent, resetsAt }, now);
test("reads the amount left, clamped and rounded", () => {
  assert.equal(read(54).left, 46);
  assert.equal(read(2.45).left, 98);
  assert.equal(read(130).left, 0);
  assert.equal(read(-5).left, 100);
});
test("warns at 25% left and turns critical at 10%, agreeing with the number shown", () => {
  for (const [used, tone] of [[74, "on-pace"], [74.6, "ahead"], [75, "ahead"], [89, "ahead"], [90, "way-ahead"], [100, "way-ahead"]]) {
    assert.equal(read(used).tone, tone, String(used));
  }
});
test("keeps the percentage without a reset time", () => {
  for (const resetsAt of [null, "not a date"]) assert.deepEqual(read(54, resetsAt), { left: 46, tone: "on-pace", resetsAtMs: null });
});
test("gives no percentage once the reset has passed", () => {
  assert.equal(read(54, new Date(now + 60_000).toISOString()).left, 46);
  for (const at of [now, now - 60_000]) {
    assert.deepEqual(read(54, new Date(at).toISOString()), { left: null, tone: "unknown", resetsAtMs: at });
  }
});
