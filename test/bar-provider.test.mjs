import assert from "node:assert/strict";
import test from "node:test";
import { barProvider } from "../lib/bar-provider.ts";

const provider = (providerId, usedPercent) => ({ providerId, status: "ok", weekly: { usedPercent } });
const providers = [provider("grok", 90), provider("claude-code", 10)];
const pick = (threadId, providerId, hidden = []) =>
  barProvider(providers, new Set(hidden), { threadId, providerId })?.providerId ?? null;

test("a new-thread composer follows its picked provider", () => {
  assert.equal(pick(null, "claude-code"), "claude-code");
  assert.equal(pick(null, "no-weekly-limit"), null);
  assert.equal(pick(null, "claude-code", ["claude-code"]), null);
});

test("falls back to the most used only while there is no pick", () => {
  assert.equal(pick(null, null), "grok");
});

test("a thread never shows another provider", () => {
  assert.equal(pick("thr_1", "claude-code"), "claude-code");
  assert.equal(pick("thr_1", null), null);
});
