// Build with bb plugin build . before running node --test test/weekly.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/server.js";

const now = Date.parse("2026-12-31T06:00:00Z");
const reset = "2026-12-31T20:18:52Z";
const weekly = (model, usedPercent, resetsAt = reset) => ({
  label: model ? model + " Models: Weekly Limit" : "Weekly limit",
  model, usedPercent, resetsAt, kind: "weekly",
});
const session = { ...weekly("Gemini", 0.23), kind: "five-hour", label: "Five Hour Limit" };

async function setup(t, providerId = "acp-antigravity") {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const kv = new Map();
  let rpc, cli, windows;
  await plugin({
    settings: { define: () => ({ get: () => ({ grokEnabled: false }) }) },
    sdk: { system: { usageLimits: () => ({ [providerId]: { status: "ok", windows } }) } },
    storage: { kv },
    rpc: { register: (_, handlers) => { rpc = handlers; }, experimental_invalidate() {} },
    cli: { register: (handler) => { cli = handler; } },
    background: { service() {} },
    log: { info() {}, warn: assert.fail },
  });
  return {
    async read(input, minutes = 0) {
      time += minutes * 60000;
      windows = input;
      assert.equal((await rpc.usage_refresh()).ok, true);
      return (await rpc.usage_snapshot()).providers[0];
    },
    show: () => cli.run(["show"]),
  };
}

test("uses the active model week, retains the other allowances and samples each family", async t => {
  const { read, show } = await setup(t);
  const gemini = weekly("Gemini", 92.65);
  const claude = weekly("Claude and GPT", 0, null);
  const first = await read([session, claude, gemini]);
  assert.deepEqual(first.weekly, gemini);
  assert.deepEqual(first.scopedWeekly, [claude]);
  assert.deepEqual(first.other, [session]);
  assert.match((await show()).stdout, /acp-antigravity \(Gemini\): 93% of weekly limit used/);
  const next = await read([weekly("Gemini", 93), weekly("Claude and GPT", 95)], 10);
  assert.equal(next.weekly.model, "Claude and GPT");
  assert.deepEqual(next.history.map(s => s.usedPercent), [0, 95]);
  const back = await read([weekly("Claude and GPT", 95), weekly("Gemini", 96)], 10);
  assert.deepEqual(back.history.map(s => s.usedPercent), [92.65, 93, 96]);
});

test("prefers a future reset for pacing and falls back to a week without a reset", async t => {
  const { read } = await setup(t);
  const inactive = weekly("Claude and GPT", 98, null);
  assert.equal((await read([inactive, weekly("Gemini", 35)])).weekly.model, "Gemini");
  assert.deepEqual((await read([inactive])).weekly, inactive);
  assert.equal((await read([session])).weekly, null);
});

test("preserves account-wide precedence and isolates its history", async t => {
  const { read } = await setup(t);
  await read([weekly("Gemini", 45)]);
  const account = weekly(null, 50);
  const result = await read([weekly("Gemini", 60), account], 10);
  assert.deepEqual(result.weekly, account);
  assert.deepEqual(result.history.map(s => s.usedPercent), [50]);
});

test("leaves model-only allowances on unrelated providers scoped", async t => {
  const { read } = await setup(t, "claude-code");
  const model = weekly("Fable", 10);
  const result = await read([model]);
  assert.equal(result.weekly, null);
  assert.deepEqual(result.scopedWeekly, [model]);
});

test("starts a fresh graph after reset even when usage barely changes", async t => {
  const { read } = await setup(t);
  await read([weekly("Gemini", 3, new Date(now + 60000).toISOString())]);
  const next = await read([weekly("Gemini", 2, new Date(now + 60000 + 7 * 86400000).toISOString())], 10);
  assert.deepEqual(next.history.map(s => s.usedPercent), [2]);
});
