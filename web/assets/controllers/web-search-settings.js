import { ui } from "../ui/language.js";
import { createSettingsModal } from "./settings-modal.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createSettingsBackend } from "./settings-backend.js";
import {
  bindServiceList,
  expandWaiting,
  listMatches,
  restoreKeys,
  searchSummary,
  serviceListMarkup,
  servicesHeading,
  showServices,
  typedKeys
} from "./search-services-view.js";

/** A switch saves at once; a key is saved from its own row. Unsaved keys stay with the backend they were typed for. */
export function installWebSearchSettings({ showToast, host, api, identity = () => location.origin }) {
  const transport = async (path, options) => {
    if (api) return api(path, options);
    const response = await fetch(path, options);
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || ui("搜索设置暂时不可用"));
    return value;
  };
  const settingsBackend = createSettingsBackend({ identity, api: transport });
  const request = async (method, body) => {
    const options = {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})
    };
    const value = await settingsBackend.request("/api/web-search-settings", options);
    // A host from before the service list answers without one.
    if (!Array.isArray(value.services)) throw new Error(ui("这台主机的版本较旧，请先更新它再设置联网搜索"));
    return value;
  };
  const row = document.createElement("div");
  row.className = "profile-setting";
  row.innerHTML = ui`<span class="settings-row-copy"><span class="settings-row-icon">${icon("search")}</span><span><strong>联网搜索</strong><small data-search-status></small></span></span><button type="button" class="app-button is-secondary" data-search-open aria-label="管理联网搜索">配置${icon("chevron-right")}</button>`;
  document.querySelector("#profile-settings-tools").append(row);
  const hint = ui("搜索词会同时发给开着的服务。读网页先在本机读，读不到再交给它们。");
  const panel = document.createElement("div");
  panel.className = "modal-backdrop settings-backdrop";
  panel.hidden = true;
  panel.innerHTML = ui`<section class="modal-card model-settings-card settings-card" role="dialog" aria-modal="true" aria-labelledby="web-search-title">
    <header class="settings-heading"><button class="settings-nav-button" type="button" data-settings-back autofocus aria-label="返回设置" title="返回设置">${icon("chevron-left")}</button><div class="search-settings-title"><h2 id="web-search-title">联网搜索</h2><span class="model-info" role="img" aria-label="${esc(hint)}" title="${esc(hint)}">${icon("info")}</span></div><button class="settings-nav-button" type="button" data-search-close aria-label="关闭设置" title="关闭设置">${icon("close")}</button></header>
    <form class="settings-form"><div class="settings-scroll settings-form-content">
      <p class="settings-status" data-search-state role="status"></p>
      <div class="settings-group-head search-services-head"><h3 class="settings-group-title" data-search-count>搜索服务</h3><span class="settings-group-spacer"></span><button type="button" class="ui-switch" role="switch" data-search-enabled aria-checked="false" aria-label="联网搜索"></button></div>
      <div data-search-services></div>
    </div><div class="settings-feedback"><p data-search-error role="alert"></p></div></form></section>`;
  document.body.append(panel);
  const dialog = createSettingsModal(panel, panel.querySelector("[data-search-close]"), {
    host,
    returnFocus: () => row.querySelector("[data-search-open]").focus()
  });
  const form = panel.querySelector("form");
  const list = panel.querySelector("[data-search-services]");
  const master = panel.querySelector("[data-search-enabled]");
  const errorLine = panel.querySelector("[data-search-error]");
  const stateLine = panel.querySelector("[data-search-state]");
  let busy = false,
    loading = false,
    loaded = false,
    revision = 0,
    managed = false,
    target,
    lastStatus;
  const drafts = new Map();
  const dirty = () => Object.values(typedKeys(list)).some(Boolean);
  const message = (error) =>
    String(error?.message || ui("搜索设置暂时不可用，请稍后重试")).replace(
      /^Error invoking remote method '[^']+': (?:Error: )?/,
      ""
    );
  const locked = () => busy || !loaded || managed;
  const lock = () => {
    master.disabled = locked();
    if (lastStatus) showServices(list, lastStatus, { locked: locked() });
    else for (const control of list.querySelectorAll("input, button")) control.disabled = true;
  };
  const display = (value) => {
    lastStatus = value;
    if (!listMatches(list, value.services)) {
      const keys = typedKeys(list);
      list.innerHTML = serviceListMarkup(value.services, "search");
      restoreKeys(list, keys);
    }
    row.querySelector("[data-search-status]").textContent = searchSummary(value);
    stateLine.textContent = value.enabled ? "" : ui("联网搜索已关闭");
    panel.querySelector("[data-search-count]").textContent = servicesHeading(value);
    master.setAttribute("aria-checked", String(value.enabled));
    lock();
  };
  /** One save; a failure shows on this page and the controls return to the last saved state. */
  const save = async (input, done) => {
    if (busy || !loaded || managed) return;
    busy = true;
    const current = revision;
    lock();
    errorLine.textContent = "";
    try {
      const value = await request("POST", input);
      if (current !== revision) return;
      done?.();
      drafts.delete(target);
      display(value);
    } catch (error) {
      if (current !== revision) return;
      errorLine.textContent = message(error);
      if (lastStatus) display(lastStatus);
    } finally {
      if (current === revision) {
        busy = false;
        lock();
      }
    }
  };
  bindServiceList(list, {
    save: (input, done) => void save(input, done),
    status: () => lastStatus,
    onKeySaved: (label) => showToast(ui`${label} 的密钥已保存`)
  });
  master.addEventListener("click", () => {
    const on = master.getAttribute("aria-checked") !== "true";
    master.setAttribute("aria-checked", String(on));
    void save({ enabled: on });
  });
  // Keys are saved from their own rows; Enter in a key field saves that key.
  form.addEventListener("submit", (event) => event.preventDefault());

  /** The tools page names the services search uses before its own page opens. */
  let summaryRead = 0;
  const refreshSummary = async () => {
    const from = identity();
    const read = ++summaryRead;
    const status = row.querySelector("[data-search-status]");
    try {
      const value = await transport("/api/web-search-settings", { method: "GET" });
      if (read !== summaryRead || from !== identity() || busy || loading) return;
      status.textContent = Array.isArray(value.services) ? searchSummary(value) : "";
      status.title = "";
    } catch (error) {
      // The row says so and keeps the reason at hand; the page itself explains it when opened.
      if (read !== summaryRead) return;
      status.textContent = ui("暂时读不到状态");
      status.title = message(error);
    }
  };
  host?.onSection?.("tools", () => void refreshSummary());

  row.querySelector("[data-search-open]").addEventListener("click", async () => {
    if (!dialog.open()) return;
    const next = identity();
    if (target !== next) {
      if (target && dirty()) drafts.set(target, { keys: typedKeys(list), managed, lastStatus });
      target = next;
      revision++;
      busy = false;
      loading = false;
      loaded = false;
      managed = false;
      lastStatus = undefined;
      list.innerHTML = "";
      errorLine.textContent = "";
      stateLine.textContent = "";
      row.querySelector("[data-search-status]").textContent = "";
      const draft = next && drafts.get(next);
      if (draft) {
        settingsBackend.bind();
        managed = draft.managed;
        loaded = true;
        if (draft.lastStatus) display(draft.lastStatus);
        restoreKeys(list, draft.keys);
        lock();
        return;
      }
    }
    if (busy || loading || dirty()) return;
    summaryRead++;
    const current = ++revision;
    loading = true;
    loaded = false;
    lock();
    stateLine.textContent = ui("正在读取搜索设置…");
    try {
      settingsBackend.bind();
      const value = await request("GET");
      if (current !== revision || busy || dirty()) return;
      managed = value.managedByEnvironment;
      loaded = true;
      display(value);
      expandWaiting(list, value);
      errorLine.textContent = managed ? ui("搜索设置由启动环境管理，请在启动配置中修改。") : "";
    } catch (error) {
      if (current !== revision) return;
      errorLine.textContent = message(error);
      stateLine.textContent = ui("请返回设置后重新进入，重试读取搜索设置。");
      showToast(message(error));
    } finally {
      if (current === revision) {
        loading = false;
        lock();
      }
    }
  });
}
