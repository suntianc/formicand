import { ui } from "../ui/language.js";
import { modelErrorDiagnostic, modelRejection, requestErrorMessage } from "../request-error.js";
function latestModelRetry(events) {
  const retry = events
    .map((record) => (record?.type === "runtime_event" ? record.payload : record))
    .findLast((event) => ["auto_retry_start", "auto_retry_end"].includes(event?.type));
  return retry && Number.isInteger(retry.attempt) && retry.attempt > 0 ? retry : undefined;
}

function stoppedRequestFailure(task, detail, exchange, submitting) {
  // A paused step aborts its model operation by design; that terminal error is
  // the pause boundary, not a failure the person can retry from a card.
  if (task.status === "paused") return;
  if (detail?.runtime?.active || submitting || ["completed", "cancelled"].includes(task.status)) return;
  const persisted = exchange?.messages.findLast((message) => message.role === "assistant");
  const streamed = exchange?.events
    .map((record) => (record?.type === "runtime_event" ? record.payload : record))
    .findLast(
      (event) =>
        ["message_start", "message_end", "turn_end"].includes(event?.type) &&
        event.message?.role === "assistant"
    )?.message;
  const latest =
    persisted &&
    streamed &&
    Number.isFinite(persisted.timestamp) &&
    Number.isFinite(streamed.timestamp) &&
    persisted.timestamp > streamed.timestamp
      ? persisted
      : streamed || persisted;
  if (task.status !== "failed" && latest?.stopReason !== "error") return;
  const terminal =
    task.activeRunId && Array.isArray(detail?.events)
      ? detail.events.findLast(
          (event) => event?.runId === task.activeRunId && event.type === "main.run_failed"
        )
      : undefined;
  const failureKind = terminal?.payload?.failure?.kind;
  if (failureKind === "main_process")
    return {
      title: ui("执行进程退出"),
      message: ui("本次执行进程未能正常结束。")
    };
  const raw = String((task.status === "failed" && task.lastError) || latest?.errorMessage || "");
  const httpStatus = terminal?.payload?.failure?.httpStatus;
  const errorType = modelErrorDiagnostic(raw, httpStatus);
  const retry = latestModelRetry(exchange?.events || []);
  const rejection = modelRejection(raw);
  if (rejection)
    return {
      title: rejection.title,
      retryCount: retry?.attempt ?? 0,
      errorType,
      message: rejection.message,
      suggestRetry: false
    };
  const modelStatus =
    failureKind === "model_request" && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599
      ? httpStatus
      : undefined;
  // A status in the typed terminal event is evidence. Digits inside a raw
  // provider identifier or URL are not an HTTP status by themselves.
  const diagnostic =
    failureKind === "model_request" && !modelStatus
      ? raw.replace(/\b[45]\d{2}\b/g, "")
      : modelStatus
        ? String(modelStatus)
        : raw;
  const classified =
    modelStatus === 400
      ? ui("模型服务拒绝了本次请求（HTTP 400），请检查模型及请求参数后重试。")
      : modelStatus === 403
        ? ui("模型服务拒绝访问（HTTP 403），请检查当前连接的访问权限。")
        : modelStatus === 404
          ? terminal?.payload?.failure?.providerCode === "model_not_found"
            ? ui(
                "当前 API 账号或分组无法使用此模型（HTTP 404），请确认服务商的模型权限及可用状态，或选择可用的模型后重试。"
              )
            : ui("模型接口或模型未找到（HTTP 404），请检查 API 地址、模型 ID 及服务商的模型可用状态。")
          : modelStatus && ![401, 429, 500, 502, 503, 504].includes(modelStatus)
            ? ui`模型服务返回错误（HTTP ${modelStatus}），本次请求未能完成。`
            : requestErrorMessage(diagnostic);
  const interrupted =
    /连接已中断/.test(classified) ||
    (classified === diagnostic &&
      /upstream|HTTP\/2|stream.*fail|Failed to fetch|NetworkError|fetch failed|ECONN|ETIMEDOUT|socket|connection.*(?:reset|closed|failed)/i.test(
        raw
      ));
  const exhausted = retry?.type === "auto_retry_end" && retry.success === false;
  return {
    retryCount: retry?.attempt ?? 0,
    title: interrupted
      ? ui("模型连接中断")
      : failureKind === "model_request"
        ? ui("模型请求未完成")
        : ui("任务失败"),
    errorType: errorType || (interrupted ? ui("连接中断") : ui("原因未确定")),
    // Unknown provider errors can contain URLs, headers or keys. Only known
    // classifications reach the UI; durable logs retain the original error.
    message:
      (exhausted ? ui`已自动重试 ${retry.attempt} 次，本次请求仍未完成。` : "") +
      (classified !== diagnostic
        ? classified
        : interrupted
          ? ui("本次请求未能完成。")
          : failureKind === "model_request"
            ? ui("本次模型请求未能完成，原因尚未确定。")
            : ui("本次运行未能完成，请检查模型连接后重试。"))
  };
}

export { stoppedRequestFailure };
