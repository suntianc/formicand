import { escapeHtml as esc } from "./html.js";
import { ui } from "./language.js";

/**
 * Anchor a divider to the last preceding saved message, even within one
 * exchange. It only marks where the conversation moved to a new window; what
 * the model was handed there is not the user's to read.
 */
export function contextWindowDividers(windows, exchanges) {
  const dividers = new Map();
  if (!windows.length) return dividers;
  const messages = exchanges
    .flatMap((exchange) => exchange.messages)
    .filter((message) => Number.isFinite(message.timestamp));
  for (const window of windows) {
    const anchor = messages.findLast((message) => message.timestamp <= window.timestamp);
    const markup = ui`<div class="context-window-divider" role="separator"><span>新的上下文窗口</span></div>`;
    dividers.set(anchor, (dividers.get(anchor) ?? "") + markup);
  }
  return dividers;
}

/** A change Pi turned down because there is nothing new to hand over; trying again changes nothing. */
function refusal(error) {
  if (/already compacted/i.test(error)) return ui("刚换过窗口，还没有新内容");
  if (/nothing to compact/i.test(error)) return ui("对话还很短，不用换窗口");
}

/** Why a change did not happen, short enough for the divider's line. */
function failureReason(error) {
  if (/\b(408|504|524)\b|timed?\s*out|ETIMEDOUT/i.test(error)) return ui("模型请求超时");
  if (/cancel|abort/i.test(error)) return ui("已取消");
  if (/\b401\b|authentication|invalid.*key/i.test(error)) return ui("模型连接认证失败");
  if (/\b429\b|rate.limit/i.test(error)) return ui("模型服务限流");
  return error.length > 160 ? `${error.slice(0, 160)}…` : error;
}

/**
 * The end of the conversation while it moves to a new window: the divider to
 * come, with a light running along it; if the change failed, the reason and
 * 重试; if there was nothing to hand over, a plain note.
 */
export function contextWindowPending(progress) {
  if (progress?.kind === "compacting")
    return ui`<div class="context-window-divider is-pending" role="status" aria-label="正在换窗口" data-window-pending data-loop-host><span class="context-window-line" aria-hidden="true"><i></i></span><span class="context-window-label">新的上下文窗口</span><span class="context-window-line" aria-hidden="true"><i></i></span></div>`;
  if (progress?.kind !== "failed") return "";
  const skipped = refusal(progress.error);
  if (skipped)
    return `<div class="context-window-divider is-skipped" role="status"><span class="context-window-label">${esc(skipped)}</span></div>`;
  const reason = progress.error ? failureReason(progress.error) : "";
  const label = reason ? ui`换窗口没有成功：${reason}` : ui("换窗口没有成功");
  return `<div class="context-window-divider is-failed" role="alert"><svg class="ui-icon" aria-hidden="true"><use href="#i-circle-alert" /></svg><span class="context-window-label">${esc(label)}</span><button class="context-window-retry" type="button" data-window-retry data-ui-owned="window-retry"><svg class="ui-icon" aria-hidden="true"><use href="#i-rotate-ccw" /></svg><span>${esc(ui("重试"))}</span></button></div>`;
}
