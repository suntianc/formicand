import { ui } from "./ui/language.js";

function providerError(raw) {
  const start = raw.indexOf("{");
  if (start < 0) return;
  try {
    const body = JSON.parse(raw.slice(start));
    return body?.error ?? body;
    // eslint-disable-next-line no-restricted-syntax -- 错误文本里的 JSON 片段可能被截断，解析失败时按普通错误继续分类
  } catch {
    // Unstructured errors continue through the normal safe classification.
  }
}

function statusPrefix(raw) {
  return (
    /^(?:HTTP(?: status(?: code)?)?\s*[:=]?\s*)?([45]\d{2})\b\s*:?\s*/i.exec(raw) ??
    /^[\w.-]+ API error \(([45]\d{2})\):\s*/i.exec(raw)
  );
}

const spendLimitTitles = new Map([
  ["api_key_spend_limit_exceeded", "API Key 已达到消费上限"],
  ["project_spend_limit_exceeded", "模型服务商的项目已达到消费上限"],
  ["organization_spend_limit_exceeded", "模型服务商的组织已达到消费上限"]
]);

/** Pi may report a stream failure as just the message or as "code: message". */
export function modelRejection(error) {
  const raw = typeof error === "string" ? error : error?.message || "";
  const body = providerError(raw);
  const code = body?.code;
  if (["cyber_policy", "content_policy_violation", "content_filter"].includes(code))
    return {
      code,
      category: "内容安全策略拒绝",
      title: ui("模型服务安全策略拒绝"),
      message:
        code === "cyber_policy"
          ? ui(
              "模型服务因网络安全内容策略拒绝了本次请求（cyber_policy）。本次请求包含历史上下文，直接重试可能仍被拒绝；如认为是误判，请联系模型服务方核查。"
            )
          : ui(
              "模型服务因内容安全策略拒绝了本次请求。本次请求包含历史上下文，直接重试可能仍被拒绝；如认为是误判，请联系模型服务方核查。"
            )
    };

  const text = typeof body?.message === "string" ? body.message : raw.slice(statusPrefix(raw)?.[0].length);
  const prefix = /^(?:Error Code )?(\w+)(?=:|$)/i.exec(text)?.[1];
  const limitCode = spendLimitTitles.has(code) ? code : spendLimitTitles.has(prefix) ? prefix : undefined;
  // A message-only Responses stream has neither an error code nor a failing HTTP status.
  const keyLimit = /^(?:unknown:\s*)?Your API key has reached its configured spend limit(?:\.|$)/i.test(text);
  const title = spendLimitTitles.get(limitCode) ?? (keyLimit ? "API Key 已达到消费上限" : undefined);
  if (title)
    return {
      code: limitCode,
      category: "消费上限",
      title: ui(title),
      message: ui("请在模型服务商的控制台检查消费限额，额度恢复后再重试。")
    };
}

/** Display only known categories, explicit HTTP statuses and allowlisted codes. */
export function modelErrorDiagnostic(error, httpStatus) {
  const raw = typeof error === "string" ? error : error?.message || "";
  const prefix = statusPrefix(raw);
  const status =
    Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599
      ? httpStatus
      : prefix
        ? Number(prefix[1])
        : undefined;
  const rejection = modelRejection(raw);
  const category =
    rejection?.category ||
    {
      400: "请求被拒绝",
      401: "身份认证失败",
      403: "访问权限不足",
      404: "接口或模型不存在",
      429: "请求限流",
      500: "模型服务内部错误",
      502: "模型网关错误",
      503: "模型服务暂不可用",
      504: "模型网关超时"
    }[status] ||
    (status ? "模型服务请求失败" : undefined);
  return [category && ui(category), status && `HTTP ${status}`, rejection?.code].filter(Boolean).join(" · ");
}

export function requestErrorMessage(error) {
  const raw = typeof error === "string" ? error : error?.message || ui("请求未能完成");
  const rejection = modelRejection(raw);
  if (rejection) return rejection.message;
  if (/\b401\b|authentication_error|认证失败|invalid.*key/i.test(raw))
    return ui("模型连接认证失败，请检查 API Key 后重试。");
  if (/\b429\b|rate.limit/i.test(raw)) return ui("模型服务暂时限流，请稍后重试。");
  if (/Failed to fetch|NetworkError|fetch failed|ECONNREFUSED/i.test(raw))
    return ui("连接已中断，草稿已保留；恢复连接后可以重试。");
  if (/API 未配置/.test(raw)) return ui("请先配置模型连接，再发送消息。");
  if (/\b(408|504|524)\b|timed?\s*out|ETIMEDOUT/i.test(raw))
    return ui("模型服务响应超时，已有内容已保留，可以重试。");
  if (/\b50[023]\b/.test(raw)) return ui("模型服务暂时不可用，请稍后重试。");
  if (/must be a string without null bytes|Received |(?:Main|Maestro) process exited/.test(raw))
    return ui("本次运行未能完成，内容已保留，可以重试。");
  return raw.length > 300 ? ui("请求未能完成，原因尚未确定。") : raw;
}

/** Known local replay rejections remain actionable without exposing request data. */
export function retryScopeErrorMessage(error) {
  const raw = typeof error === "string" ? error : error?.message || "";
  if (raw.includes("原请求的工作目录已改变"))
    return ui("工作目录已改变，请恢复原目录后重试。原请求、历史和草稿已保留。");
  if (raw.includes("原请求缺少执行归属记录"))
    return ui("原请求缺少执行归属记录，无法安全重试。历史和草稿已保留，请主动发送新消息。");
}
