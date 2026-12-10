import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_API, AGENT_FEATURES } from "../dist/src/kit/link/api.js";
import { agentOffers, CLIENT_API, upgradeNeeded } from "../web/assets/controllers/personal-agent-client.js";
import {
  asksToUpgrade,
  canUpgrade,
  updateNote,
  upgradeOutcome
} from "../web/assets/controllers/personal-agent-update.js";

const update = (fields = {}) => ({
  current: "0.1.0",
  auto: true,
  automatic: true,
  state: "idle",
  ...fields
});
const latest = { version: "0.2.0", page: "https://example.invalid/releases/v0.2.0" };

test("the page and the Agent of one build speak the same version of the routes", () => {
  assert.equal(CLIENT_API, AGENT_API);
  const status = { version: "0.1.0", api: AGENT_API, features: [...AGENT_FEATURES] };
  assert.equal(upgradeNeeded(status), null);
  for (const feature of AGENT_FEATURES) assert.equal(agentOffers(status, feature), true);
  assert.equal(agentOffers({ ...status, features: ["chat"] }, "model"), false);
});

test("the side on the older version is the one asked to upgrade", () => {
  assert.equal(upgradeNeeded({ api: CLIENT_API - 1 }), "agent");
  assert.equal(upgradeNeeded({ api: CLIENT_API + 1 }), "client");
  // An Agent from before versions were reported is older still.
  assert.equal(upgradeNeeded({ version: "0.0.9" }), "agent");
});

test("the owner is asked only about a version the Agent will not put in place itself", () => {
  assert.equal(asksToUpgrade(update()), false);
  assert.equal(asksToUpgrade(update({ latest })), false);
  assert.equal(asksToUpgrade(update({ latest, auto: false })), true);
  assert.equal(asksToUpgrade(update({ latest, automatic: false, reason: "开发副本" })), true);
  assert.equal(asksToUpgrade(update({ latest, auto: false, state: "downloading" })), false);
  assert.equal(canUpgrade(update({ latest, auto: false })), true);
  assert.equal(canUpgrade(update({ latest, automatic: false })), false);
  assert.equal(canUpgrade(update({ latest, state: "installing" })), false);
});

test("the update line says where an upgrade stands", () => {
  assert.equal(updateNote(null), "");
  assert.equal(updateNote(update()), "");
  assert.equal(updateNote(update({ checkedAt: "2026-12-10T00:00:00Z" })), "已是最新版本");
  assert.equal(updateNote(update({ latest })), "有新版本 0.2.0");
  assert.equal(
    updateNote(update({ latest, state: "downloading", progress: { received: 25, total: 100 } })),
    "正在下载 0.2.0 · 25%"
  );
  assert.equal(updateNote(update({ latest, state: "ready" })), "0.2.0 已下载，空闲时换上");
  assert.equal(updateNote(update({ latest, state: "installing" })), "正在换上 0.2.0");
  assert.equal(updateNote(update({ state: "failed", error: "下载更新失败：断了" })), "下载更新失败：断了");
});

test("an upgrade ends when the Agent answers on another version, or comes back on the same one", () => {
  const upgrading = { from: "0.1.0", to: "0.2.0", lost: false };
  assert.equal(upgradeOutcome(null, { version: "0.2.0" }, null), null);
  // Still on its way: the Agent has not gone away yet.
  assert.equal(upgradeOutcome(upgrading, { version: "0.1.0" }, update({ state: "installing" })), null);
  assert.deepEqual(upgradeOutcome(upgrading, { version: "0.2.0" }, null), { done: true, version: "0.2.0" });
  assert.deepEqual(
    upgradeOutcome(
      { ...upgrading, lost: true },
      { version: "0.1.0" },
      update({ error: "上次更新到 0.2.0 没有成功" })
    ),
    { done: false, reason: "上次更新到 0.2.0 没有成功" }
  );
  assert.deepEqual(
    upgradeOutcome(upgrading, { version: "0.1.0" }, update({ state: "failed", error: "换上失败" })),
    {
      done: false,
      reason: "换上失败"
    }
  );
});
