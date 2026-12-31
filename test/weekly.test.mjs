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

async function setupServer(t, { hosts, usageLimits }) {
  let rpc;
  const calls = [];
  await plugin({
    settings: { define: () => ({ get: () => ({ grokEnabled: false }) }) },
    sdk: {
      hosts: { list: async () => hosts },
      system: { usageLimits: async args => { calls.push(args.hostId); return usageLimits(args.hostId); } },
    },
    storage: { kv: new Map() },
    rpc: { register: (_, handlers) => { rpc = handlers; }, experimental_invalidate() {} },
    cli: { register() {} },
    background: { service() {} },
    log: { info() {}, warn() {} },
  });
  return { rpc, calls };
}
const noDaemon = () => { throw new Error("HTTP 502: Local host daemon is not initialized"); };

test("reads connected machines when the server has none of its own", async t => {
  const ok = usedPercent => ({ status: "ok", windows: [weekly(null, usedPercent)] });
  const { rpc, calls } = await setupServer(t, {
    hosts: [
      { id: "a-cloud", kind: "cloud", status: "connected" },
      { id: "b-broken", kind: "cloud", status: "connected" },
      { id: "c-off", kind: "desktop", status: "disconnected" },
      { id: "d-desk", kind: "desktop", status: "connected" },
    ],
    usageLimits: id => id === undefined ? noDaemon() : id === "b-broken" ? Promise.reject(new Error("offline"))
      : id === "d-desk" ? { codex: ok(40), "claude-code": { status: "unauthenticated" } }
      : { codex: ok(10), "claude-code": ok(20) },
  });
  const snap = await rpc.usage_snapshot();
  assert.equal(snap.error, null);
  assert.deepEqual(Object.fromEntries(snap.providers.map(p => [p.providerId, p.weekly.usedPercent])), { codex: 40, "claude-code": 20 });
  assert.deepEqual(calls, [undefined, "d-desk", "a-cloud", "b-broken"]);
});

test("serves a failure without fetching again on every read", async t => {
  const { rpc, calls } = await setupServer(t, { hosts: [], usageLimits: noDaemon });
  for (let i = 0; i < 5; i++) assert.match((await rpc.usage_snapshot()).error, /No connected machine/);
  assert.equal(calls.length, 1);
});

test("keeps each account's graph separate while the preferred machine is away", async t => {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const hosts = [{ id: "cloud", kind: "cloud", status: "connected" }, { id: "desk", kind: "desktop", status: "connected" }];
  const used = { desk: 40, cloud: 10 };
  const { rpc } = await setupServer(t, { hosts, usageLimits: id => id === undefined ? noDaemon()
    : { codex: { status: "ok", accountEmail: id + "@example.com", windows: [weekly(null, used[id])] } } });
  const poll = async () => {
    await rpc.usage_refresh();
    time += 10 * 60000;
    return (await rpc.usage_snapshot()).providers[0].history.map(s => s.usedPercent);
  };
  assert.deepEqual(await poll(), [40]);
  hosts[1].status = "disconnected";
  assert.deepEqual(await poll(), [10]);
  hosts[1].status = "connected";
  used.desk = 42;
  assert.deepEqual(await poll(), [40, 42]);
});
