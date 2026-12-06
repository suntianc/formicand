import { test } from "node:test";
import assert from "node:assert/strict";

const { createFormicandModel } = await import("../dist/src/kit/model/model-profile.js");

const compat = (baseUrl, api, model) =>
  createFormicandModel({ baseUrl, api, model, supportsReasoningEffort: false }).compat;

test("only Anthropic's own endpoint, for models Pi verified, adds tools mid-conversation", () => {
  const verified = compat("https://api.anthropic.com", "anthropic-messages", "claude-opus-5-5");
  assert.equal(verified.supportsMidConvoSystemMessages, true);
  assert.equal(verified.supportsMidConvoToolChanges, true);
  // An older model, a gateway and an OpenAI-compatible connection keep the defaults.
  for (const other of [
    compat("https://api.anthropic.com", "anthropic-messages", "claude-sonnet-4-6"),
    compat("https://gateway.example.com", "anthropic-messages", "claude-opus-5-5"),
    compat("https://api.deepseek.com", "openai-completions", "deepseek-v4-pro")
  ]) {
    assert.equal(other.supportsMidConvoSystemMessages, undefined);
    assert.equal(other.supportsMidConvoToolChanges, undefined);
  }
});
