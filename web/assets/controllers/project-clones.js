import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";

const POLL_MS = 500;
/** A window out of sight still hears a clone finish, at a slower pace. */
const HIDDEN_POLL_MS = 3000;
const MAX_BACKOFF_MS = 10_000;
const ACTIVE = new Set(["cloning", "registering"]);

/** A ring that fills with the clone's progress, in the folder icon's place. */
function ring(progress) {
  const filled = Math.max(0, Math.min(100, Math.round(progress)));
  return `<svg class="project-clone-ring" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle class="project-clone-track" cx="8" cy="8" r="6"/><circle class="project-clone-bar" cx="8" cy="8" r="6" pathLength="100" stroke-dasharray="${filled} 100"/></svg>`;
}

/**
 * Clones running in the background, listed under the projects until each
 * becomes one.
 *
 * The add-project dialog hands a started clone over and closes. This list
 * polls while a clone runs; a finished one refreshes the catalog so its
 * project takes the row's place, and a failed one keeps its row for retry or
 * removal. Both are announced once: a notice in the window when it is in
 * front, a system notification otherwise.
 */
export function createProjectClones({
  api,
  showToast,
  notify,
  getBackendId = () => undefined,
  onChanged = () => {},
  onCompleted = async () => {}
}) {
  let clones = [];
  let markup = "";
  let timer;
  let pending;
  let again = false;
  let backend;
  let failures = 0;
  // Counts list reads begun, so an expectation knows which reads came after it.
  let reads = 0;
  // Each clone's state and its time at the last look; a finish is a change to
  // a new outcome, so it is announced once.
  let seen = new Map();
  // Clones started or retried here, by the time of the state they left: a list
  // read sent before the request still shows that state and changes nothing.
  const expected = new Map();
  function forget(backendId) {
    if (backendId === backend) return;
    // Another backend has other clones; nothing seen there is announced here.
    backend = backendId;
    seen = new Map();
    expected.clear();
  }
  function expect(clone, since) {
    forget(getBackendId());
    seen.set(clone.cloneId, { state: "cloning", updatedAt: since });
    expected.set(clone.cloneId, { since, after: reads });
  }

  function announce(clone) {
    const success = clone.state === "completed";
    const title = success ? ui`${clone.name} 已克隆完成` : ui`${clone.name} 克隆失败`;
    const detail = success ? clone.destination : clone.error || ui("未知原因");
    const toast = () =>
      showToast(title, {
        tone: success ? "success" : "danger",
        icon: success ? undefined : "circle-alert",
        detail
      });
    const backendId = getBackendId();
    if ((document.visibilityState === "visible" && document.hasFocus()) || !notify || !backendId) {
      toast();
      return;
    }
    Promise.resolve(
      notify({
        backendId,
        completionId: `clone:${clone.cloneId}:${clone.state}:${clone.updatedAt}`,
        title,
        body: detail,
        ...(success && clone.project ? { projectId: clone.project.projectId } : {})
      })
    ).then(
      (shown) => {
        if (!shown) toast();
      },
      () => toast()
    );
  }

  function row(clone) {
    const id = esc(clone.cloneId);
    const failed = clone.state === "failed";
    const retrying = !failed && clone.attempt > 0;
    const status = failed
      ? ui("克隆失败")
      : retrying
        ? ui`重试 ${clone.attempt}/2`
        : `${Math.round(clone.progress)}%`;
    const actions = failed
      ? `${clone.retryable ? `<button class="project-settings" type="button" data-clone-retry="${id}" aria-label="${esc(ui`重试克隆 ${clone.name}`)}" title="${esc(ui("重试"))}">${icon("rotate-ccw")}</button>` : ""}<button class="project-create" type="button" data-clone-remove="${id}" aria-label="${esc(ui`移除 ${clone.name}`)}" title="${esc(ui("移除"))}">${icon("close")}</button>`
      : `<button class="project-create" type="button" data-clone-cancel="${id}" aria-label="${esc(ui`取消克隆 ${clone.name}`)}" title="${esc(ui("取消克隆"))}">${icon("close")}</button>`;
    return `<section data-view-key="clone:${id}" class="project-group project-clone" data-clone="${id}" data-clone-state="${failed ? "failed" : retrying ? "retrying" : "cloning"}"><div class="project-heading"><div class="project-row" title="${esc(clone.destination)}"><span class="project-disclosure" aria-hidden="true"><span class="project-folder">${failed ? icon("circle-alert") : ring(clone.progress)}</span></span><span class="project-name">${esc(clone.name)}</span><span class="project-clone-status" role="status">${esc(status)}</span></div>${actions}</div></section>`;
  }

  /**
   * Reads again only while a clone runs. Unlike other polls (visible-poll.js)
   * this one goes on out of sight: a finish must reach the person as a system
   * notification when the window is hidden or minimised. It slows down there,
   * and backs off while the backend cannot be reached.
   */
  function schedule() {
    clearTimeout(timer);
    timer = undefined;
    if (!clones.some((clone) => ACTIVE.has(clone.state))) return;
    const base = document.hidden ? HIDDEN_POLL_MS : POLL_MS;
    timer = setTimeout(() => void refresh(), Math.min(MAX_BACKOFF_MS, base * 2 ** failures));
  }

  async function load() {
    forget(getBackendId());
    const read = ++reads;
    const asked = backend;
    const { clones: listed } = await api("/api/project-clones");
    // The page went to another backend meanwhile.
    if (getBackendId() !== asked) return;
    const previous = seen;
    seen = new Map(listed.map((clone) => [clone.cloneId, clone]));
    for (const [id, { since, after }] of expected) {
      const current = seen.get(id);
      // A read begun after the expectation that no longer lists the clone saw it cancelled.
      if (current ? ACTIVE.has(current.state) || current.updatedAt !== since : read > after)
        expected.delete(id);
      else seen.set(id, { state: "cloning", updatedAt: since });
    }
    const finished = listed.filter((clone) => {
      const before = previous.get(clone.cloneId);
      return (
        before &&
        ACTIVE.has(before.state) &&
        !ACTIVE.has(clone.state) &&
        !expected.has(clone.cloneId) &&
        clone.updatedAt !== before.updatedAt
      );
    });
    // The project is listed before its clone row goes, so the row never blinks out.
    if (finished.some((clone) => clone.state === "completed"))
      await onCompleted(
        finished.filter((clone) => clone.state === "completed").map((clone) => clone.project)
      );
    if (getBackendId() !== asked) return;
    clones = listed.filter((clone) => clone.state !== "completed");
    const next = clones.map(row).join("");
    if (next !== markup) {
      markup = next;
      onChanged();
    }
    for (const clone of finished)
      if (clone.state === "completed" || clone.state === "failed") announce(clone);
  }

  /** Reads the list again; overlapping calls share one request and one more after it. */
  function refresh() {
    if (pending) {
      again = true;
      return pending;
    }
    pending = load()
      .then(() => {
        failures = 0;
      })
      .catch((error) => {
        // One notice per outage; the reads go on, further apart.
        if (failures === 0 && clones.length) showToast(error.message, { tone: "danger" });
        failures = Math.min(failures + 1, 5);
      })
      .finally(() => {
        pending = undefined;
        if (again) {
          again = false;
          void refresh();
        } else schedule();
      });
    return pending;
  }

  async function act(path, method = "POST") {
    try {
      await api(path, { method });
    } catch (error) {
      showToast(error.message, { tone: "danger" });
    }
    await refresh();
  }
  const cancel = (id) => act(`/api/project-clones/${encodeURIComponent(id)}/cancel`);
  async function retry(id) {
    const before = clones.find((clone) => clone.cloneId === id);
    try {
      await api(`/api/project-clones/${encodeURIComponent(id)}/retry`, { method: "POST" });
      // Only an accepted retry is followed; a refused one stays failed without a second notice.
      if (before) expect(before, before.updatedAt);
    } catch (error) {
      showToast(error.message, { tone: "danger" });
    }
    await refresh();
  }
  const remove = (id) => act(`/api/project-clones/${encodeURIComponent(id)}`, "DELETE");

  let menu, menuPanel, menuCloneId;
  function openMenu(node, id, at) {
    const clone = clones.find((entry) => entry.cloneId === id);
    if (!clone) return;
    if (!menuPanel) {
      menuPanel = document.createElement("div");
      menuPanel.className = "session-menu conversation-context-menu project-menu project-clone-menu";
      menuPanel.setAttribute("role", "menu");
      menuPanel.hidden = true;
      document.body.append(menuPanel);
      menu = createMenu(node, menuPanel, { toggleOnClick: false });
      menuPanel.addEventListener("click", (event) => {
        const action = event.target.closest("[data-clone-action]")?.dataset.cloneAction;
        if (action === "cancel") void cancel(menuCloneId);
        else if (action === "retry") void retry(menuCloneId);
        else if (action === "remove") void remove(menuCloneId);
      });
    }
    menu.close();
    menuCloneId = id;
    const item = (action, iconName, label) =>
      `<button type="button" role="menuitem" data-clone-action="${action}"${action === "remove" ? ' class="is-danger"' : ""}>${icon(iconName)}<span data-menu-label>${esc(ui(label))}</span></button>`;
    menuPanel.innerHTML = `<div class="session-menu-main">${
      clone.state === "failed"
        ? `${clone.retryable ? item("retry", "rotate-ccw", "重试") : ""}${item("remove", "trash", "移除")}`
        : item("cancel", "close", "取消克隆")
    }</div>`;
    menuPanel.setAttribute("aria-label", ui`克隆操作：${clone.name}`);
    menu.setTrigger(node);
    menu.open();
    const { width, height } = menuPanel.getBoundingClientRect();
    menuPanel.style.left = `${Math.max(8, Math.min(at.x, innerWidth - width - 8))}px`;
    menuPanel.style.top = `${Math.max(8, Math.min(at.y, innerHeight - height - 8))}px`;
  }

  /** Wires the rows' buttons and menu inside the project list, once. */
  function bind(root) {
    if (!root || root.dataset.clonesBound) return;
    root.dataset.clonesBound = "1";
    root.addEventListener("click", (event) => {
      const button = event.target.closest?.("[data-clone-cancel], [data-clone-retry], [data-clone-remove]");
      if (!button || !root.contains(button)) return;
      event.stopPropagation();
      if (button.dataset.cloneCancel) void cancel(button.dataset.cloneCancel);
      else if (button.dataset.cloneRetry) void retry(button.dataset.cloneRetry);
      else void remove(button.dataset.cloneRemove);
    });
    root.addEventListener("contextmenu", (event) => {
      const heading = event.target.closest?.("[data-clone] .project-heading");
      if (!heading || !root.contains(heading)) return;
      event.preventDefault();
      openMenu(heading, heading.closest("[data-clone]").dataset.clone, {
        x: event.clientX,
        y: event.clientY
      });
    });
  }

  return {
    /** The rows, drawn after the projects. */
    markup: () => markup,
    get count() {
      return clones.length;
    },
    bind,
    refresh,
    /** The page left this backend: its clones go with its projects, and are read there again later. */
    reset() {
      menu?.close();
      clearTimeout(timer);
      timer = undefined;
      clones = [];
      markup = "";
      failures = 0;
    },
    /** A clone the dialog just started: shown at once, then followed. */
    started(clone) {
      expect(clone, clone.updatedAt);
      return refresh();
    }
  };
}
