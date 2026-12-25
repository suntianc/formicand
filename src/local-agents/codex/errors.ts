// Error classification adapted from T3 Code 450315e7 CodexAdapter.ts (MIT).
import { isRecord } from "../../kit/is-record.js";
import { LocalFailure, NEW_WORK, quotaMessage } from "../launch.js";
import { resetTime, type UsageWindow } from "../probe.js";

export class RpcError extends Error {
  constructor(
    readonly error: Record<string, unknown>,
    readonly method: string
  ) {
    super(typeof error.message === "string" ? error.message : "");
  }
}

export class CodexExit extends Error {
  constructor(
    stderr: string,
    readonly status: number | NodeJS.Signals | null,
    readonly method?: string
  ) {
    super(stderr);
  }
}

export const protocolError = () => new LocalFailure("Codex 返回的协议数据不完整，请更新程序并重新检测。");
export const loginError = () =>
  new LocalFailure("Codex 尚未登录或登录已失效，请在终端运行 codex login 并重新检测。");
export const unavailable = (model: string) =>
  new LocalFailure("Codex 模型 " + model + " 不可用，请在设置中重新检测并选择有权限的模型。");

function reset(value: unknown) {
  const epoch = typeof value === "string" && /^\d{10,13}$/.test(value) ? Number(value) : value;
  return resetTime(typeof epoch === "number" && epoch >= 1e12 ? epoch / 1000 : epoch);
}

// Codex 0.180 sometimes carries the reset only in the local-time suffix of
// UsageLimitReachedError, e.g. "try again at May 18th, 2033 3:33 AM".
function localRetryTime(message: string) {
  const match =
    /\btry again at (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) (AM|PM)\b/i.exec(
      message
    );
  if (!match) return;
  const [, month, day, year, hour, minute, period] = match;
  if (+hour < 1 || +hour > 12 || +minute > 59) return;
  const date = new Date();
  if (month) {
    const index = "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(month.toLowerCase()) / 3;
    date.setFullYear(Number(year), index, Number(day));
    if (date.getMonth() !== index) return;
  }
  date.setHours((+hour % 12) + (period.toUpperCase() === "PM" ? 12 : 0), +minute, 0, 0);
  if (date.getTime() > Date.now()) return date.toISOString();
}

function details(error: unknown) {
  const raw = error instanceof RpcError ? error.error : error;
  const record = isRecord(raw) ? raw : {};
  const data = isRecord(record.data) ? record.data : record;
  const info = data.codexErrorInfo ?? record.codexErrorInfo;
  const kind = typeof info === "string" ? info : isRecord(info) ? Object.keys(info)[0] : "";
  const detail = isRecord(info) && isRecord(info[kind]) ? info[kind] : undefined;
  const text = [
    record.message,
    data.message,
    data.additionalDetails,
    data.type,
    record.code,
    detail?.httpStatusCode
  ]
    .filter((v) => typeof v === "string" || typeof v === "number")
    .join(" ");
  return { raw, record, data, kind, detail, text };
}

function disconnected(kind: string, text: string) {
  return (
    /ConnectionFailed|Disconnected/.test(kind) ||
    /network|stream (?:closed|disconnected)|connection (?:reset|lost|failed|closed|refused)|fetch failed|ECONN|EPIPE|ETIMEDOUT/i.test(
      text
    )
  );
}

/** Only fixed labels go into progress. In particular additionalDetails is an
 * untrusted response body, and a retry does not exhaust the account. */
export function codexRetry(error: unknown) {
  const { kind, record, text } = details(error);
  if (kind === "serverOverloaded" || record.code === -32001 || /at capacity|overloaded/i.test(text))
    return "Codex 模型繁忙，正在重试请求。";
  if (kind === "rateLimitExceeded" || /rate[_ ]limit|too many requests|\b429\b/i.test(text))
    return "Codex 请求过于频繁，正在重试请求。";
  if (kind === "internalServerError" || /service unavailable|\b50[0234]\b/i.test(text))
    return "Codex 服务暂时不可用，正在重试请求。";
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return "Codex 请求超时，正在重试请求。";
  if (disconnected(kind, text)) return "Codex 网络连接中断，正在重试请求。";
  return "Codex 正在重试请求。";
}

const workspaceFailures = [
  "failed to load workspace requirements",
  "failed to reload workspace requirements",
  "does not set `default_permissions`"
];
const knownPhrases = [
  ...workspaceFailures,
  "invalid input parameter",
  "invalid config",
  "config.toml",
  "unknown option",
  "mcp"
];
const knownKinds = new Set([
  "other",
  "badRequest",
  "internalServerError",
  "responseTooManyFailedAttempts",
  "responseStreamDisconnected",
  "responseStreamConnectionFailed",
  "httpConnectionFailed",
  "sandboxError",
  "serverOverloaded",
  "unauthorized",
  "usageLimitExceeded",
  "modelNotFound",
  "contextWindowExceeded",
  "rateLimitExceeded"
]);

/** Only locally selected method names, OS status, standard codes and fixed
 * vocabulary may reach the log. Even a server's error-info key can be free text. */
export function codexDiagnostic(error: unknown) {
  const { record, kind, text } = details(error);
  const category =
    error instanceof CodexExit
      ? ["process", error.status, error.method]
      : error instanceof RpcError
        ? [
            "rpc",
            error.method,
            typeof record.code === "number" && Number.isSafeInteger(record.code) ? record.code : undefined
          ]
        : [error instanceof Error ? "transport" : "turn/completed"];
  const lower = text.toLowerCase();
  return [
    "[formicand] Codex",
    ...category,
    knownKinds.has(kind) ? kind : "unknown",
    ...knownPhrases.filter((phrase) => lower.includes(phrase))
  ]
    .filter((part) => part != null)
    .join(" ");
}

/** CLI text can contain arbitrary server bodies, credentials or prompts. Classify it locally. */
export function codexError(error: unknown, model: string, limits: UsageWindow[] = []): LocalFailure {
  if (error instanceof LocalFailure) return error;
  const { raw, record, data, kind, detail, text } = details(error);
  if (workspaceFailures.some((phrase) => text.toLowerCase().includes(phrase)))
    return new LocalFailure("Codex 工作区配置加载失败，请检查本机配置和权限设置后重新派活。");
  if (
    kind === "unauthorized" ||
    /not (?:logged|signed) in|unauthorized|authentication (?:failed|required)|invalid.*token|log in again|codex login|\b401\b/i.test(
      text
    )
  )
    return loginError();
  if (
    kind === "modelNotFound" ||
    /model[_ ]not[_ ]found|unknown model|model.*(?:unavailable|not (?:found|available|supported)|does not exist|access)|no access to.*model/i.test(
      text
    )
  )
    return unavailable(model);
  if (
    kind === "contextWindowExceeded" ||
    /context[_ ](?:window|length)|too many input tokens|prompt.*too long/i.test(text)
  )
    return new LocalFailure("Codex 上下文过长，请精简任务书和附件。" + NEW_WORK);
  if (
    kind === "serverOverloaded" ||
    record.code === -32001 ||
    /server overloaded|service unavailable|overloaded|\b50[0234]\b/i.test(text)
  )
    return new LocalFailure("Codex 服务暂时过载，请稍后重新派活。");
  if (
    kind === "usageLimitExceeded" ||
    // stderr may contain old warnings from an otherwise unrelated process exit.
    (!kind &&
      !(raw instanceof Error) &&
      /usage[_ ]limit[_ ]exceeded|out of credits|quota (?:exceeded|exhausted)|hit your (?:usage |credit )?limit/i.test(
        [record.message, data.type, data.message].filter((v) => typeof v === "string").join(" ")
      ))
  ) {
    // Only a quota error can turn a rate-limit observation into a cached rejection.
    const pool = limits
      .filter(
        (row) =>
          row.id.startsWith("codex:") &&
          row.usedPercent >= 100 &&
          (!row.resetsAt || Date.parse(row.resetsAt) > Date.now())
      )
      .sort((a, b) => (b.resetsAt ?? "").localeCompare(a.resetsAt ?? ""))
      .at(0);
    const reported = /reset(?:s)?(?:_at| at)?[" :]+(\d{4}-\d\d-\d\dT[\d:.+-]+Z?|\d{10,13})/i.exec(text)?.[1];
    const limit = {
      id: pool?.id ?? "codex:primary",
      resetsAt:
        reset(data.resetsAt ?? data.resets_at ?? detail?.resetsAt ?? reported) ??
        pool?.resetsAt ??
        localRetryTime(text)
    };
    return new LocalFailure(quotaMessage("codex", limit), limit);
  }
  if (kind === "sandboxError") return new LocalFailure("Codex 沙箱无法执行操作，请检查工作目录和运行权限。");
  if (kind === "sessionBudgetExceeded" || /SpendLimitExceeded$/.test(kind))
    return new LocalFailure("Codex 的会话或账号支出已达上限，请检查预算和账号设置后重新派活。");
  if (kind === "rateLimitExceeded" || /rate[_ ]limit|\b429\b/i.test(text))
    return new LocalFailure("Codex 请求过于频繁，请稍后重新派活。");
  if (disconnected(kind, text)) return new LocalFailure("Codex 网络连接中断，请检查网络和代理后重新派活。");
  if (/thread.*(?:not found|missing|unknown)|no rollout found|cannot resume/i.test(text))
    return new LocalFailure("Codex 找不到原会话。" + NEW_WORK);
  if (
    record.code === -32601 ||
    /unknown option|unrecognized (?:argument|option)|unsupported method/i.test(text)
  )
    return protocolError();
  if (/mcp/i.test(text)) return new LocalFailure("Codex 工具服务连接失败，请检查 MCP 设置后重新派活。");
  if (/config\.toml|invalid config/i.test(text))
    return new LocalFailure("Codex 配置无效，请检查本机配置或关闭沿用本机配置后重新派活。");
  if (error instanceof RpcError)
    return new LocalFailure("Codex 请求失败，请检查子助手日志和本机设置后重新派活。");
  if (!(error instanceof Error))
    return new LocalFailure("Codex 本轮失败，请检查子助手日志和本机设置后重新派活。");
  return new LocalFailure("Codex 未返回有效结果就退出了，请检查程序版本和本机设置后重新派活。");
}
