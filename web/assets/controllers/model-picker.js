import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { language, ui } from "../ui/language.js";
import { createPicker } from "../../../scripts/browser-handoff/extension/model-picker.js";
export {
  bindEffortRail,
  effortRailMarkup,
  DEFAULT_LEVELS,
  LEVEL_ORDER,
  nearestLevel
} from "../../../scripts/browser-handoff/extension/model-picker.js";

// English names stay short so six or seven fit under the rail without colliding.
export const LEVEL_LABELS =
  language === "en"
    ? { off: "Off", minimal: "Min", low: "Low", medium: "Med", high: "High", xhigh: "XHigh", max: "Max" }
    : { off: "关闭", minimal: "最少", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
export function createModelPicker(options) {
  return createPicker({
    ...options,
    esc,
    icon,
    levelLabel: (level) => LEVEL_LABELS[level] || level || ui("自动"),
    labels: {
      reset: ui("恢复默认"),
      effort: ui("推理强度"),
      default: ui("默认"),
      current: (model) => ui`选择模型，当前 ${model}`,
      choose: ui("选择模型"),
      empty: ui("没有匹配的模型"),
      search: ui("搜索模型"),
      placeholder: ui("搜索模型或供应商"),
      back: ui("返回推理强度")
    }
  });
}
