import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fillMcpSecrets,
  mcpSecretLabels,
  mcpSecretValues,
  withoutMcpSecrets
} from "../dist/src/runtime/mcp-secrets.js";

const config = {
  url: "https://example.test/mcp?key={{secret:KEY}}",
  headers: { Authorization: "Bearer {{secret:TOKEN}}", "X-Key": "{{secret:KEY}}" }
};

test("an entry's secret placeholders are listed once each and filled wherever they appear", () => {
  assert.deepEqual(mcpSecretLabels(config), ["KEY", "TOKEN"]);
  assert.deepEqual(fillMcpSecrets(config, { KEY: "k1", TOKEN: "t1" }), {
    url: "https://example.test/mcp?key=k1",
    headers: { Authorization: "Bearer t1", "X-Key": "k1" }
  });
  assert.deepEqual(mcpSecretLabels({ command: "x", args: ["{{secret:}}", "{secret:A}"] }), []);
});

test("typed secrets must cover every label with one single line, and nothing else", () => {
  assert.deepEqual(mcpSecretValues([], undefined), { values: {} });
  assert.deepEqual(mcpSecretValues([], {}), { values: {} });
  assert.deepEqual(mcpSecretValues(["KEY"], { KEY: "k" }), { values: { KEY: "k" } });
  assert.match(mcpSecretValues(["KEY"], undefined).error, /请填写密钥/);
  assert.match(mcpSecretValues(["KEY"], { KEY: " " }).error, /请填写 KEY/);
  assert.match(mcpSecretValues(["KEY"], { KEY: "k", OTHER: "o" }).error, /没有密钥 OTHER/);
  assert.match(mcpSecretValues(["KEY"], { KEY: "a\nb" }).error, /单行/);
  assert.match(mcpSecretValues(["KEY"], { KEY: "x".repeat(4097) }).error, /4096/);
});

test("text that echoes a secret back hides every value, encoded or not", () => {
  assert.equal(
    withoutMcpSecrets("bad key1 and tok/1 tok%2F1 dG9rLzE= and key1", { KEY: "key1", TOKEN: "tok/1" }),
    "bad *** and *** *** *** and ***"
  );
  assert.equal(withoutMcpSecrets("a b a", { SHORT: "a" }), "a b a", "a value too short to be a secret stays");
});
