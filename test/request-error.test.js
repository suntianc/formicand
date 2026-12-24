import assert from "node:assert/strict";
import { test } from "node:test";
import {
  modelErrorDiagnostic,
  requestErrorMessage,
  retryScopeErrorMessage
} from "../web/assets/request-error.js";
import { stoppedRequestFailure } from "../web/assets/controllers/conversation-failure.js";
import { turnFailure } from "../web/assets/controllers/personal-agent-view.js";

test("model errors expose known categories, status and policy code without leaking response bodies", () => {
  for (const [status, category] of [
    [400, "请求被拒绝"],
    [401, "身份认证失败"],
    [403, "访问权限不足"],
    [404, "接口或模型不存在"],
    [429, "请求限流"],
    [500, "模型服务内部错误"],
    [502, "模型网关错误"],
    [503, "模型服务暂不可用"],
    [504, "模型网关超时"]
  ]) {
    assert.equal(modelErrorDiagnostic("private body", status), `${category} · HTTP ${status}`);
  }
  assert.equal(
    modelErrorDiagnostic('formicand-glm API error (400): {"code":"cyber_policy","message":"private body"}'),
    "内容安全策略拒绝 · HTTP 400 · cyber_policy"
  );
  assert.equal(
    modelErrorDiagnostic('HTTP 403: {"error":{"code":"content_filter"}}'),
    "内容安全策略拒绝 · HTTP 403 · content_filter"
  );
  assert.equal(modelErrorDiagnostic('provider-401 https://example.invalid/503 {"code":"secret-code"}'), "");
  assert.equal(modelErrorDiagnostic('malformed {"code":'), "");
  assert.equal(modelErrorDiagnostic("unknown", 999), "");
});

test("Maestro and Queen identify a key spend limit without exposing the provider's link", () => {
  const error =
    "Your API key has reached its configured spend limit. Update your limit at https://example.invalid/private/401";
  const task = { status: "failed", activeRunId: "run", lastError: error };
  const failure = { kind: "model_request", stopReason: "error" };
  const detail = { events: [{ type: "main.run_failed", runId: "run", payload: { failure } }] };
  for (const card of [stoppedRequestFailure(task, detail), turnFailure(error)]) {
    assert.equal(card.title, "API Key 已达到消费上限");
    assert.equal(card.errorType, "消费上限");
    assert.match(card.message, /额度恢复后再重试/);
    assert.equal(card.suggestRetry, false);
    assert.doesNotMatch(card.message, /认证失败|private|https?:|401/);
  }
  assert.doesNotMatch(requestErrorMessage(new Error(error)), /private|认证失败/);
});

test("explicit spend limits take priority over rate limiting without inferring HTTP status", () => {
  const code = "api_key_spend_limit_exceeded";
  const raw = 'OpenAI API error (429): {"error":{"code":"api_key_spend_limit_exceeded","message":"private"}}';
  const task = { status: "failed", activeRunId: "run", lastError: raw };
  const failure = { kind: "model_request", httpStatus: 429 };
  const detail = { events: [{ type: "main.run_failed", runId: "run", payload: { failure } }] };
  const exchange = { messages: [], events: [{ type: "auto_retry_end", attempt: 5, success: false }] };
  const card = stoppedRequestFailure(task, detail, exchange);
  assert.equal(card.title, "API Key 已达到消费上限");
  assert.equal(card.errorType, `消费上限 · HTTP 429 · ${code}`);
  assert.equal(card.retryCount, 5);
  assert.doesNotMatch(card.message, /限流|private/);
  assert.equal(modelErrorDiagnostic(`${code}: private`), `消费上限 · ${code}`);
  assert.equal(modelErrorDiagnostic(`HTTP 429: ${code}: private`), `消费上限 · HTTP 429 · ${code}`);
  assert.equal(
    modelErrorDiagnostic("429 Your API key has reached its configured spend limit."),
    "消费上限 · HTTP 429"
  );
  assert.equal(modelErrorDiagnostic('429: {"code":"rate_limit_exceeded"}'), "请求限流 · HTTP 429");
  assert.match(requestErrorMessage("429 Too Many Requests"), /暂时限流/);
  assert.equal(modelErrorDiagnostic(`See https://example.invalid/${code}`), "");
  assert.equal(modelErrorDiagnostic('{"code":"unknown","extra":"api_key_spend_limit_exceeded"}'), "");
});

test("provider project and organization spend limits name the affected scope", () => {
  for (const [code, title] of [
    ["project_spend_limit_exceeded", "模型服务商的项目已达到消费上限"],
    ["organization_spend_limit_exceeded", "模型服务商的组织已达到消费上限"]
  ]) {
    const card = turnFailure(`Error Code ${code}: private`);
    assert.equal(card.title, title);
    assert.equal(card.errorType, `消费上限 · ${code}`);
    assert.doesNotMatch(card.message, /private/);
  }
});

test("replay ownership rejection explains recovery without exposing paths or provider bodies", () => {
  assert.match(retryScopeErrorMessage(new Error("原请求的工作目录已改变 private-path")), /恢复原目录后重试/);
  assert.match(retryScopeErrorMessage("原请求缺少执行归属记录 private-data"), /主动发送新消息/);
  assert.equal(retryScopeErrorMessage("provider rejected private-data"), undefined);
  assert.equal(retryScopeErrorMessage("原请求的工作目录已改变 private-path").includes("private-path"), false);
});
