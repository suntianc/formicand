import { icon, node, t } from "./sidebar-ui.js";
import { activityLabels, toolCategory, toolLabel } from "./tool-labels.js";
import { installThinkingMarks } from "./thinking-motion.js";

export function setupProgress() {
  if (!globalThis.IntersectionObserver || !globalThis.customElements) return;
  const media = matchMedia("(prefers-reduced-motion: reduce)");
  const viewport = new IntersectionObserver((entries) => {
    for (const entry of entries) entry.target.setVisible(entry.isIntersecting);
  });
  installThinkingMarks({
    viewport,
    reducedMotion: () => media.matches,
    onMotionPreferenceChange: (callback) => media.addEventListener("change", callback),
    motionDuration: (key, fallback) =>
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue(key)) || fallback
  });
}

function mark() {
  const spinner = node("formicand-thinking", "thinking-spinner");
  spinner.setAttribute("aria-hidden", "true");
  spinner.append(node("i", "gravity-ink"), node("i", "gravity-pearl"), node("i", "gravity-orange"));
  return spinner;
}

function renderActions(rail, activity, categories, previous) {
  const language = document.documentElement.lang;
  let shown = 0;
  for (const [index, action] of activity.tools.entries()) {
    const { name, state, count = 1 } = action;
    shown += count;
    const old = previous?.[index];
    if (old?.name === name && old.state === state && old.count === action.count) continue;
    const row = node("li", "action " + state);
    const title = node("span", "action-title", toolLabel(name, language) || t("tool_other"));
    title.title = name;
    row.append(icon(categories[toolCategory(action)].icon), title);
    if (count > 1) row.append(node("small", "repeat", "× " + count));
    row.append(node("span", "action-state", t("tool_" + state)));
    const current = rail.children[index];
    if (current) current.replaceWith(row);
    else rail.append(row);
  }
  while (rail.children.length > activity.tools.length) rail.lastElementChild.remove();
  return shown;
}

function segment(live, expandable) {
  const element = node(expandable ? "details" : "div", "process-segment" + (live ? " is-live" : ""));
  const summary = node(expandable ? "summary" : "div", "process-summary");
  const categories = activityLabels(document.documentElement.lang);
  const title = node("span", "phase truncate");
  const count = node("small", "action-count");
  const failed = node("span", "action-failures");
  const rail = node("ol", "workflow-rail");
  const hint = node("div", "earlier-actions");
  const lead = live ? mark() : icon("activity");
  summary.append(lead, title, count, failed);
  element.append(summary);
  let activity, rendered;
  function toggle() {
    if (element.open) {
      const shown = renderActions(rail, activity, categories, rendered);
      rendered = activity.tools;
      hint.textContent = shown < activity.total ? t("recent_actions", shown) : "";
    } else {
      rendered = undefined;
      rail.replaceChildren();
    }
  }
  if (expandable) {
    const arrow = icon("down");
    arrow.classList.add("process-chevron");
    summary.append(arrow);
    element.append(hint, rail);
    element.addEventListener("toggle", toggle);
  }
  function update(data, phase) {
    activity = data;
    let label;
    if (live) {
      label = activity.running
        ? categories[toolCategory({ name: activity.running })].live
        : t(phase || "thinking");
    } else {
      const counts = new Map();
      for (const action of activity.tools) {
        const kind = toolCategory(action);
        counts.set(kind, (counts.get(kind) || 0) + action.count);
      }
      const kind =
        counts.size === 1 && !activity.failed && !activity.tools.some((item) => item.state === "stopped")
          ? counts.keys().next().value
          : undefined;
      label = kind
        ? categories[kind].done(activity.total)
        : t(activity.total === 1 ? "action_one" : "action_total", activity.total);
      if (kind) lead.replaceWith(icon(categories[kind].icon));
      summary.title = [...counts].map(([name, n]) => categories[name].done(n)).join(" · ");
    }
    if (title.textContent !== label) {
      title.textContent = label;
      if (live) title.title = label;
    }
    const total =
      live && activity.total ? t(activity.total === 1 ? "action_one" : "action_total", activity.total) : "";
    const errors = activity.failed ? t("action_failed", activity.failed) : "";
    if (count.textContent !== total) count.textContent = total;
    if (failed.textContent !== errors) failed.textContent = errors;
    if (element.open) toggle();
  }
  return { element, update };
}

export function pastActivity(activity, key, open) {
  const view = segment(false, true);
  view.update(activity);
  view.element.dataset.turn = key;
  view.element.open = open;
  return view.element;
}

const views = new WeakMap();
export function paintProgress(host, { activity, tools = [], phase, messages }) {
  // Desktops before the activity summary supplied individual tool states.
  activity ??= {
    total: tools.length,
    failed: tools.filter((tool) => tool.state === "failed").length,
    running: tools.findLast((tool) => tool.state === "running")?.name,
    tools
  };
  const turn = messages?.findLast((message) => message.role === "user")?.timestamp;
  const expandable = activity.total > 0;
  let view = views.get(host);
  if (
    !view ||
    view.element !== host.firstElementChild ||
    (turn && view.element.dataset.turn && view.element.dataset.turn !== String(turn)) ||
    expandable !== (view.element.localName === "details")
  ) {
    view = segment(true, expandable);
    views.set(host, view);
    host.replaceChildren(view.element);
  }
  if (turn) view.element.dataset.turn = turn;
  view.update(activity, phase);
}
