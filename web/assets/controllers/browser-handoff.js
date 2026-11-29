import { createVisiblePoll } from "../ui/visible-poll.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";

export function installBrowserHandoff({ api, getSelectedTaskId, isSelectedTaskRunning, showToast }) {
  if (!window.formicandDesktop?.capabilities?.browserTabHandoff) return;
  const bar = document.createElement("div");
  bar.className = "computer-control-bar browser-handoff-bar";
  bar.hidden = true;
  bar.dataset.state = "idle";
  bar.setAttribute("aria-label", ui("浏览器标签页交接"));
  document.querySelector("#conversation").before(bar);
  let selected,
    generation = 0,
    requestId = 0,
    last = "",
    hasPages = false;
  const endpoint = (id) => "/api/tasks/" + encodeURIComponent(id) + "/browser-handoff";
  function syncState() {
    bar.dataset.state = isSelectedTaskRunning?.() ? "active" : "idle";
  }
  function paint(pages) {
    hasPages = pages.length > 0;
    syncState();
    const revision = JSON.stringify(pages);
    if (revision === last) return;
    last = revision;
    bar.hidden = !hasPages;
    bar.replaceChildren();
    for (const page of pages) {
      const row = document.createElement("div");
      row.className = "browser-handoff-controls";
      const dot = document.createElement("span");
      dot.className = "browser-handoff-dot";
      dot.setAttribute("aria-hidden", "true");
      const glyph = document.createElement("span");
      glyph.className = "browser-handoff-icon";
      glyph.innerHTML = icon("globe");
      const title = document.createElement("span");
      title.className = "browser-handoff-title";
      title.textContent = page.title || page.origin;
      title.title = page.origin || title.textContent;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "browser-handoff-end";
      button.textContent = ui("结束控制");
      button.title = ui("断开连接并保留浏览器标签页");
      const id = selected,
        version = generation;
      button.onclick = async () => {
        if (id !== getSelectedTaskId() || version !== generation) return;
        button.disabled = true;
        try {
          ++requestId;
          await api(endpoint(id), {
            method: "POST",
            body: JSON.stringify({ operation: "end", pageId: page.pageId })
          });
          if (version === generation) await refresh();
        } catch (error) {
          if (version === generation) {
            button.disabled = false;
            showToast(error.message);
          }
        }
      };
      row.append(dot, glyph, title, button);
      bar.append(row);
    }
  }
  async function refresh() {
    const id = selected,
      version = generation,
      serial = ++requestId;
    if (!id || id !== getSelectedTaskId()) return;
    const { pages } = await api(endpoint(id));
    if (serial === requestId && version === generation && id === getSelectedTaskId()) paint(pages);
  }
  const poll = createVisiblePoll({ run: refresh, intervalMs: () => (hasPages ? 1500 : 5000), active: false });
  function reset() {
    ++generation;
    selected = undefined;
    paint([]);
    poll.setActive(false);
  }
  return {
    reset,
    syncTask() {
      const id = getSelectedTaskId();
      if (id === selected) {
        syncState();
        return;
      }
      reset();
      selected = id;
      syncState();
      poll.setActive(Boolean(id));
    }
  };
}
