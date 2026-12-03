import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMcpAnswer } from "../dist/src/dashboard/mcp-answer.js";

const card = {
  kind: "mcp",
  name: "gh",
  config: { command: "gh-mcp", env: { TOKEN: "{{secret:TOKEN}}" } },
  secrets: ["TOKEN"],
  onTestFailure: "discard"
};
const request = (status = "pending") => ({ status, options: ["确认添加", "拒绝"], proposal: card });

function fakeService() {
  const calls = [];
  return {
    calls,
    async addTested(...args) {
      calls.push(args);
      return { saved: true, enabled: true, state: "connected", tools: [] };
    }
  };
}

test("a confirmation adds the entry the card showed with the typed secret", async () => {
  const mcp = fakeService();
  assert.deepEqual(await applyMcpAnswer(mcp, request(), " 确认添加 ", { TOKEN: "t0ken" }), {
    saved: true,
    enabled: true,
    state: "connected",
    tools: []
  });
  assert.deepEqual(mcp.calls, [
    ["gh", { command: "gh-mcp", env: { TOKEN: "t0ken" } }, "discard", { TOKEN: "t0ken" }]
  ]);
});

test("a card Main no longer waits on, or one cancelled, cannot add the server", async () => {
  const mcp = fakeService();
  for (const status of ["unanswered", "cancelled"])
    await assert.rejects(applyMcpAnswer(mcp, request(status), "确认添加", { TOKEN: "t0ken" }), {
      status: 409,
      code: "human_request_closed"
    });
  assert.equal(await applyMcpAnswer(mcp, request("answered"), "确认添加", { TOKEN: "t0ken" }), undefined);
  assert.equal(mcp.calls.length, 0);
});

test("secrets go only with a confirmation, and a confirmation needs every one", async () => {
  const mcp = fakeService();
  assert.equal(await applyMcpAnswer(mcp, request(), "拒绝", undefined), undefined);
  await assert.rejects(applyMcpAnswer(mcp, request(), "拒绝", { TOKEN: "t0ken" }), /只有确认添加/);
  await assert.rejects(applyMcpAnswer(mcp, request(), "确认添加", undefined), /请填写密钥/);
  await assert.rejects(applyMcpAnswer(mcp, request(), "确认添加", { TOKEN: "" }), /请填写 TOKEN/);
  assert.equal(mcp.calls.length, 0);
});
