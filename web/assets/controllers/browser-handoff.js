import { createVisiblePoll } from "../ui/visible-poll.js";
import { ui } from "../ui/language.js";

export function installBrowserHandoff({ api, getSelectedTaskId, showToast }) {
  if (!window.formicandDesktop?.capabilities?.browserTabHandoff) return;
  const bar = document.createElement("div");
  bar.className = "computer-control-bar";
  bar.hidden = true;
  bar.setAttribute("aria-label", ui("浏览器标签页交接"));
  document.querySelector("#conversation").before(bar);
  let selected,
    generation = 0,
    requestId = 0,
    last = "",
    hasPages = false;
  const endpoint = (id) => "/api/tasks/" + encodeURIComponent(id) + "/browser-handoff";
  function paint(pages) {
    hasPages = pages.length > 0;
    const revision = JSON.stringify(pages);
    if (revision === last) return;
    last = revision;
    bar.hidden = !hasPages;
    bar.replaceChildren();
    for (const page of pages) {
      const row = document.createElement("div");
      row.className = "browser-handoff-controls";
      const title = document.createElement("span");
      title.textContent = (page.title || page.origin) + (page.paused ? " · " + ui("已暂停") : "");
      title.title = page.origin;
      row.append(title);
      for (const [operation, label] of [
        ["pause", ui("暂停")],
        ["end", ui("结束控制")]
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "app-button is-secondary";
        button.textContent = label;
        button.disabled = operation === "pause" && page.paused;
        const id = selected,
          version = generation;
        button.onclick = async () => {
          if (id !== getSelectedTaskId() || version !== generation) return;
          button.disabled = true;
          try {
            ++requestId;
            await api(endpoint(id), {
              method: "POST",
              body: JSON.stringify({ operation, pageId: page.pageId })
            });
            if (version === generation) await refresh();
          } catch (error) {
            if (version === generation) {
              button.disabled = false;
              showToast(error.message);
            }
          }
        };
        row.append(button);
      }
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
      if (id === selected) return;
      reset();
      selected = id;
      poll.setActive(Boolean(id));
    }
  };
}
