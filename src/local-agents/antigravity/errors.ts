// The warning grammar is from Paseo 41b6cfdc turn-error.ts (Apache-2.0,
// Copyright (c) 2025-present Mohamed Boudra). Quota clocks and native
// failures adapted from T3 Code 450315e7 AntigravityTurnOutcome.ts (MIT).
import { isRecord } from "../../kit/is-record.js";
import { ANTIGRAVITY_MODEL_LIMIT, LocalFailure, NEW_WORK, quotaMessage } from "../launch.js";
import { resetTime } from "../probe.js";

const trailingWarning = /\r?\n⚠\ufe0f?[ \t]+([^\r\n]+)$/;
const standaloneWarning = /^(?:\r?\n)?⚠\ufe0f?[ \t]*([^\r\n]+)$/;
const legacyFooter = /⚠\ufe0f?[ \t]*\r?\n[ \t]*([^\r\n]+)$/;
const statusError = /^(?:[A-Z][A-Z0-9_]+|\d{3}) \(code \d{3}\): [^\r\n]+$/;
const executorError = /^(?:agent executor error|failed to construct executor): [^\r\n]+$/;

export function parseTurnError(text: string) {
  text = text.trimEnd();
  const trailing = trailingWarning.exec(text)?.[1];
  if (trailing && (statusError.test(trailing) || executorError.test(trailing))) return trailing;
  const standalone = standaloneWarning.exec(text)?.[1];
  if (
    standalone &&
    (statusError.test(standalone) ||
      /^(?:API error|Error:|QUOTA_EXHAUSTED|There was a network issue|quota exceeded|model .*unavailable|authentication required)/i.test(
        standalone
      ))
  )
    return standalone;
  const legacy = legacyFooter.exec(text)?.[1] ?? text.replace(/^⚠\ufe0f?\s*/, "");
  return executorError.test(legacy) ? legacy : undefined;
}

const durationUnit: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1000,
  m: 60000,
  h: 3600000
};
function recovery(text: string) {
  const stamp = /\b(?:quotaResetTimeStamp|resets?_?At)"?\s*:\s*"?([\dT:Z.+-]+)/i.exec(text)?.[1];
  const at =
    stamp && resetTime(/^\d{10,13}$/.test(stamp) ? Number(stamp) / (stamp.length === 13 ? 1000 : 1) : stamp);
  if (at) return at;
  const delay =
    /(?:\bquotaResetDelay"?\s*:\s*"?|\bresets? in )((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/i.exec(
      text
    )?.[1] ??
    /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/.exec(text)?.[1];
  if (!delay) return;
  let ms = 0;
  for (const [, amount, unit] of delay.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g))
    ms += Number(amount) * durationUnit[unit];
  if (ms > 0) return resetTime((Date.now() + ms) / 1000);
}

const failures = {
  handshake: "未确认所需的 ACP 协议和版本，请更新 agy 并重新检测。",
  protocol: "返回的协议数据不完整，请更新 agy 并重新检测。",
  version: "版本过低，请更新到 1.5.1 或更高版本。",
  login: "尚未登录或登录已失效，请在终端运行 agy acp --login 后重新检测。",
  verification: "账号需要验证，请在终端打开 agy 完成验证并重新检测。",
  session: "无法续接原会话。" + NEW_WORK,
  mode: "未确认运行模式，请更新 agy 并重新检测。",
  permission: "连续多轮因权限检查被拒绝，仍未返回结论，请调整任务范围后重新派活。",
  effort: "未采用指定的推理强度，请在设置中核对模型和强度。",
  mcp: "未接通 Formicand 工具，请检查 MCP 设置和程序版本后重新检测。",
  commands: "未收到初始化命令列表，请更新 agy 并重新检测。",
  timeout: "等待程序响应超时，请检查网络、代理和本机工具后重新派活。",
  context: "上下文过长，请精简任务书和附件。" + NEW_WORK,
  busy: "模型繁忙，请稍后重新派活。",
  rate: "请求过于频繁，请稍后重新派活。",
  network: "网络连接中断，请检查网络和代理后重新派活。",
  service: "服务暂时不可用，请稍后重新派活。",
  storage: "磁盘空间不足，无法保存会话，请清理磁盘后重新派活。",
  cancelled: "本轮意外中断，请检查会话后重新派活。",
  exit: "程序意外退出，请检查版本和本机设置后重新派活。",
  empty: "未返回任务结果，请检查会话后重新派活。",
  length: "本轮已达到输出或请求上限，请缩小任务范围后重新派活。",
  unknown: "本轮失败，请检查子助手日志和本机设置后重新派活。"
};

export class AgyFailure extends LocalFailure {
  constructor(
    readonly kind: keyof typeof failures | "model" | "quota",
    value?: string,
    model?: string
  ) {
    const limit =
      kind === "quota"
        ? {
            id: model ? ANTIGRAVITY_MODEL_LIMIT + model : "antigravity:usage",
            resetsAt: recovery(value ?? "")
          }
        : undefined;
    super(
      kind === "quota"
        ? quotaMessage("antigravity", limit!)
        : kind === "model"
          ? "Antigravity 模型 " + value + " 不可用，请在设置中重新检测并选择可用模型。"
          : "Antigravity " + failures[kind],
      limit
    );
  }
}

export function transient(message: string) {
  if (/overload|at capacity|model_capacity|server busy|model busy|high demand|no capacity/i.test(message))
    return "busy";
  if (/rate[_ ]limit|too many requests|\b429\b|resource_exhausted/i.test(message)) return "rate";
  if (/timed? ?out|deadline[_ ]exceeded/i.test(message)) return "timeout";
  if (
    /network|connection (?:reset|failed|refused|lost|closed)|unexpected EOF|: EOF(?![a-z_])|broken pipe|no such host|stream reading error|ECONN|EPIPE|fetch failed/i.test(
      message
    )
  )
    return "network";
  if (/service unavailable|internal_server_error|\b50[0234]\b/i.test(message)) return "service";
}

export function agyError(
  error: unknown,
  model: string,
  fallback: "unknown" | "exit" | "session" = "unknown"
): LocalFailure {
  if (error instanceof LocalFailure) return error;
  const record = isRecord(error) ? error : {};
  const data = isRecord(record.data) ? record.data : {};
  // Never promote a quota sample, a retry or an old log line into a cached
  // rejection. Read reset metadata only after classifying this exact failure.
  const details = Array.isArray(data.details) ? data.details.filter(isRecord) : [];
  const text = [
    typeof error === "string" ? error : record.message,
    record.reason,
    record.status,
    ...details.filter((d) => d["@type"] === "type.googleapis.com/google.rpc.ErrorInfo").map((d) => d.reason),
    data.reason,
    data.message,
    data.status,
    record.code
  ]
    .filter((x) => typeof x === "string" || typeof x === "number")
    .join(" ");
  if (/no space left on device|database or disk is full|ENOSPC/i.test(text)) return new AgyFailure("storage");
  if (
    record.code === -32000 ||
    /unauthenticated|not (?:logged|signed) in|auth(?:entication)? required|invalid_grant|please (?:log|sign) in|\b401\b/i.test(
      text
    )
  )
    return new AgyFailure("login");
  if (/VALIDATION_REQUIRED|verify your account/i.test(text)) return new AgyFailure("verification");
  if (
    /session.*(?:missing|not found|unavailable)|cannot resume|trajectory not found|thinking\.signature: Field required|Invalid .signature. in .thinking. block|INVALID_MEDIA/i.test(
      text
    )
  )
    return new AgyFailure("session");
  if (
    /context[_ ](?:length|window)|too many input tokens|prompt too long|inline media budget exceeded/i.test(
      text
    )
  )
    return new AgyFailure("context");
  if (
    /model[_ ]not[_ ]found|unknown model|model.{0,100}(?:unavailable|not (?:found|available|supported|allowed)|does not exist)|no access to.*model|NOT_FOUND \(code 404\)/i.test(
      text
    )
  )
    return new AgyFailure(fallback === "session" ? "session" : "model", model);
  if (
    fallback !== "exit" &&
    /\b(?:QUOTA_EXHAUSTED|quota[ _](?:exhausted|exceeded|depleted)|out of credits|reached (?:your |the )?(?:usage limit|quota)|usage limit exceeded)\b/i.test(
      text
    )
  )
    return new AgyFailure("quota", text + " " + JSON.stringify(data), model);
  if (
    record.code === -32601 ||
    record.code === -32602 ||
    /unknown (?:flag|option|command)|unsupported method/i.test(text)
  )
    return new AgyFailure("protocol");
  return new AgyFailure(transient(text) ?? fallback);
}

/** Only local operation names, known categories and numeric codes or OS signals. */
export function diagnostic(operation: string, error: unknown, code?: number | NodeJS.Signals | null) {
  const category = error instanceof AgyFailure ? error.kind : "setup";
  console.error(
    "[formicand] Antigravity",
    operation,
    category,
    typeof code === "string" || Number.isSafeInteger(code) ? code : ""
  );
}
