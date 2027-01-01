import assert from "node:assert/strict";
import test from "node:test";
import { accountProviderId, NO_ACCOUNT } from "../lib/account.ts";

test("a harness is billed to the route of its model", () => {
  for (const harness of ["pi", "bb-harness", "bb--bots", "acp-opencode"]) {
    assert.equal(accountProviderId(harness, "anthropic/claude-opus-5-6"), "claude-code");
    assert.equal(accountProviderId(harness, "openai-codex/gpt-6.2-sol"), "codex");
    assert.equal(accountProviderId(harness, "google-ai-ultra/gemini-4-neon"), "acp-antigravity");
    assert.equal(accountProviderId(harness, "opencode-go/glm-5.4"), "acp-opencode");
  }
});

test("openai means ChatGPT only under OpenCode", () => {
  assert.equal(accountProviderId("acp-opencode", "openai/gpt-5.4"), "codex");
  assert.equal(accountProviderId("pi", "openai/gpt-5.4"), NO_ACCOUNT);
});

test("routes without a subscription borrow no one's usage", () => {
  for (const model of ["openrouter/anthropic/claude", "ollama/qwen3.5", "omniroute/opencode-go/x", "toString/x"]) {
    assert.equal(accountProviderId("acp-opencode", model), NO_ACCOUNT);
  }
});

test("other providers, and harnesses with no model yet, stay themselves", () => {
  assert.equal(accountProviderId("claude-code", "claude-sonnet-5-6"), "claude-code");
  assert.equal(accountProviderId("acp-opencode", null), "acp-opencode");
  assert.equal(accountProviderId("pi", "default"), "pi");
});
