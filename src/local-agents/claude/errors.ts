import { isRecord } from "../../kit/is-record.js";
import { LocalFailure, NEW_WORK, quotaMessage, type ExhaustedLimit } from "../launch.js";
import { resetTime } from "../probe.js";

/** Different CLI versions send a rate_limit_event, an api_retry or a terminal assistant error. */
export function usageLimit(value: unknown): ExhaustedLimit {
  const info = isRecord(value) ? value : {};
  const type = info.rateLimitType ?? info.rate_limit_type;
  const id =
    typeof type === "string" && /^(five_hour|seven_day(?:_opus|_sonnet)?)$/.test(type) ? type : "usage";
  const valueAt = info.resetsAt ?? info.resets_at ?? info.reset_time ?? info.overageResetsAt;
  const epoch = typeof valueAt === "string" && /^\d{10,13}$/.test(valueAt) ? Number(valueAt) : valueAt;
  const resetsAt = resetTime(typeof epoch === "number" && epoch >= 1e12 ? epoch / 1000 : epoch);
  return { id, resetsAt };
}

export function exhausted(limit: ExhaustedLimit) {
  return new LocalFailure(quotaMessage("claude", limit), limit);
}

export function claudeError(detail: string, model: string, limit?: ExhaustedLimit) {
  if (
    /authentication_failed|oauth_org_not_allowed|verification_required|cloud_credential_error|not (logged|signed) in|unauthorized|please (log|sign) in|invalid api key|invalid (?:auth|access|oauth|session|refresh)?[ _-]?token|\b401\b|\/login\b/i.test(
      detail
    )
  )
    return new LocalFailure("Claude 尚未登录或登录已失效，请在终端运行 claude 并登录，再重新派活。");
  if (
    /model_not_found|unknown model|invalid model|model.*(?:not (?:available|found|supported)|unavailable|does not exist|access|unsupported)|no access to.*model/i.test(
      detail
    )
  )
    return new LocalFailure("Claude 模型 " + model + " 不可用，请在设置中重新检测并选择有权限的模型。");
  if (
    /context[_ ](?:length|window|limit)|prompt (?:is )?too long|too many (?:input )?tokens|input (?:is )?too long|maximum.*tokens|request too large/i.test(
      detail
    )
  )
    return new LocalFailure("Claude 上下文过长，请精简任务书和附件。" + NEW_WORK);
  if (
    limit ||
    /rate[_ -]?limit|usage[_ -]?limit|hit your .*limit|out of credits|quota|billing_error|\b429\b/i.test(
      detail
    )
  ) {
    const reset = /reset(?:s)?(?:_at| at)?[" :]+(\d{4}-\d\d-\d\dT[\d:.+-]+Z?|\d{10,13})/i.exec(detail)?.[1];
    return exhausted({
      id: limit?.id ?? "usage",
      resetsAt: limit?.resetsAt ?? usageLimit({ resets_at: reset }).resetsAt
    });
  }
  if (
    /network|connect(?:ion)? (?:failed|error|closed|lost|refused|reset)|fetch failed|request timed out|E(?:CONN|HOST|PIPE|AI_AGAIN|TIMEDOUT|NOTFOUND)|socket|stream.*(?:closed|disconnect|interrupt)/i.test(
      detail
    )
  )
    return new LocalFailure("Claude 网络连接中断，请检查网络和代理设置后重新派活。");
  if (/model overloaded|overloaded|server_error|\b5\d\d\b/i.test(detail))
    return new LocalFailure("Claude 服务暂时不可用，请稍后重新派活。");
  if (/max_output_tokens|max_tokens|error_max_turns/i.test(detail))
    return new LocalFailure("Claude 已达到本轮输出上限，请缩小任务范围后重新派活。");
  if (/session.*(?:not found|missing)|no conversation found|cannot resume/i.test(detail))
    return new LocalFailure("Claude 找不到原会话。" + NEW_WORK);
  if (
    /mcp_servers_applied|mcpServersDelivery|unknown option|unrecognized (?:argument|option)|does not support/i.test(
      detail
    )
  )
    return new LocalFailure("本机 Claude 版本不支持所需的工具或参数，请更新 Claude 后重新检测。");
  return new LocalFailure("Claude 未返回有效结果就退出了，请检查程序路径和版本，在设置中重新检测后派活。");
}
