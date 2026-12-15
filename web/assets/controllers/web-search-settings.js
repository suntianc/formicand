import { language, ui } from "../ui/language.js";
import { createSettingsModal } from "./settings-modal.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createSettingsBackend } from "./settings-backend.js";

/** The services, in the backend's order; their state comes from the backend's status. */
const SERVICES = [
  { id: "exa", label: "Exa", keyUrl: "https://dashboard.exa.ai/api-keys" },
  { id: "tavily", label: "Tavily", keyUrl: "https://app.tavily.com/home" },
  { id: "firecrawl", label: "Firecrawl", keyUrl: "https://www.firecrawl.dev/app/api-keys" },
  { id: "anysearch", label: "AnySearch", keyUrl: "https://www.anysearch.com/console/api-keys" },
  { id: "deepseek", label: "DeepSeek", keyUrl: "https://platform.deepseek.com/api_keys" }
];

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
  const serviceRow = (service) => `<li class="search-service" data-service="${service.id}">
      <div class="search-service-row">
        <span class="provider-logo" data-logo="${service.id}" style="--logo-size:22px" aria-hidden="true"><img src="/assets/brand/providers/${service.id}.svg" alt=""></span>
        <span class="search-service-copy"><strong>${service.label}</strong><small data-service-state></small></span>
        <button type="button" class="settings-icon-button" data-service-expand aria-expanded="false" aria-controls="search-key-${service.id}" aria-label="${esc(ui`设置 ${service.label} 的密钥`)}" title="${esc(ui`设置 ${service.label} 的密钥`)}">${icon("key-round")}</button>
        <button type="button" class="ui-switch" role="switch" data-service-enabled aria-checked="false" aria-label="${esc(ui`启用 ${service.label}`)}"></button>
      </div>
      <div class="search-service-key" id="search-key-${service.id}" hidden>
        ${service.id === "deepseek" ? ui`<label class="settings-checkbox"><input name="deepseekReuseModelKey" type="checkbox"><span>沿用模型 DeepSeek 的密钥</span></label>` : ""}
        <span class="provider-input-row">
          <input name="${service.id}ApiKey" type="password" autocomplete="off" spellcheck="false" aria-label="${esc(ui`${service.label} API 密钥`)}">
          <button type="submit" class="app-button is-secondary" value="${service.id}" data-service-save>${ui("保存")}</button>
        </span>
        <span class="search-service-links">
          <button type="button" class="app-link" data-service-clear hidden>${ui("清除密钥")}</button>
          <a href="${service.keyUrl}" target="_blank" rel="noreferrer">${ui("获取密钥")}${icon("arrow-up-right")}</a>
        </span>
      </div>
    </li>`;
  const panel = document.createElement("div");
  panel.className = "modal-backdrop settings-backdrop";
  panel.hidden = true;
  panel.innerHTML = ui`<section class="modal-card model-settings-card settings-card" role="dialog" aria-modal="true" aria-labelledby="web-search-title">
    <header class="settings-heading"><button class="settings-nav-button" type="button" data-settings-back autofocus aria-label="返回设置" title="返回设置">${icon("chevron-left")}</button><div class="search-settings-title"><h2 id="web-search-title">联网搜索</h2><span class="model-info" role="img" aria-label="${esc(hint)}" title="${esc(hint)}">${icon("info")}</span></div><button class="settings-nav-button" type="button" data-search-close aria-label="关闭设置" title="关闭设置">${icon("close")}</button></header>
    <form class="settings-form"><div class="settings-scroll settings-form-content">
      <p class="settings-status" data-search-state role="status"></p>
      <div class="settings-group-head search-services-head"><h3 class="settings-group-title" data-search-count>搜索服务</h3><span class="settings-group-spacer"></span><button type="button" class="ui-switch" role="switch" data-search-enabled aria-checked="false" aria-label="联网搜索"></button></div>
      <ul class="search-service-list">${SERVICES.map(serviceRow).join("")}</ul>
    </div><div class="settings-feedback"><p data-search-error role="alert"></p></div></form></section>`;
  document.body.append(panel);
  const dialog = createSettingsModal(panel, panel.querySelector("[data-search-close]"), {
    host,
    returnFocus: () => row.querySelector("[data-search-open]").focus()
  });
  const form = panel.querySelector("form");
  const errorLine = panel.querySelector("[data-search-error]");
  const stateLine = panel.querySelector("[data-search-state]");
  const rowOf = (id) => panel.querySelector(`[data-service="${id}"]`);
  const keyInput = (id) => form.querySelector(`[name="${id}ApiKey"]`);
  const reuseBox = () => form.querySelector('[name="deepseekReuseModelKey"]');
  let busy = false,
    loading = false,
    loaded = false,
    revision = 0,
    managed = false,
    target,
    lastStatus;
  const drafts = new Map();
  const typedKeys = () => Object.fromEntries(SERVICES.map(({ id }) => [id, keyInput(id).value]));
  const dirty = () => Object.values(typedKeys()).some(Boolean);
  const message = (error) =>
    String(error?.message || ui("搜索设置暂时不可用，请稍后重试")).replace(
      /^Error invoking remote method '[^']+': (?:Error: )?/,
      ""
    );
  const usable = (service) =>
    service.keyless || service.hasKey || (service.reuseModelKey && service.modelKeyAvailable);
  const serviceState = (service) => {
    if (service.resting?.reason === "quota") return { text: ui("今日免费次数已用完"), warn: true };
    if (service.resting) return { text: ui("请求太频繁，稍后再试"), warn: true };
    if (service.hasKey) return { text: ui("已填密钥") };
    if (service.reuseModelKey && service.modelKeyAvailable) return { text: ui("沿用模型密钥") };
    return { text: service.keyless ? ui("免注册") : ui("需要密钥") };
  };
  const summary = (value) => {
    const names = value.services.filter((service) => service.active).map((service) => service.label);
    if (!value.enabled || !names.length) return ui("已关闭");
    const shown = names.slice(0, 2);
    if (language === "en") return `${shown.join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}`;
    return `${shown.join("、")}${names.length > 2 ? ` 等 ${names.length} 家` : ""}`;
  };
  const display = (value) => {
    lastStatus = value;
    row.querySelector("[data-search-status]").textContent = summary(value);
    stateLine.textContent = value.enabled ? "" : ui("联网搜索已关闭");
    const active = value.services.filter((service) => service.active).length;
    panel.querySelector("[data-search-count]").textContent = ui`搜索服务 · 开启 ${active} 家`;
    panel.querySelector("[data-search-enabled]").setAttribute("aria-checked", String(value.enabled));
    for (const service of value.services) {
      const item = rowOf(service.id);
      if (!item) continue;
      const state = serviceState(service);
      const line = item.querySelector("[data-service-state]");
      line.textContent = state.text;
      line.classList.toggle("is-warn", Boolean(state.warn));
      item
        .querySelector("[data-service-enabled]")
        .setAttribute("aria-checked", String(service.enabled && usable(service)));
      item.classList.toggle("is-off", !value.enabled);
      keyInput(service.id).placeholder = service.hasKey ? ui("已保存，留空保留原密钥") : ui("粘贴 API 密钥");
      item.querySelector("[data-service-clear]").hidden = !service.hasKey;
      if (service.id === "deepseek") {
        reuseBox().checked = service.reuseModelKey === true;
        reuseBox().title = service.modelKeyAvailable ? "" : ui("还没有 DeepSeek 模型连接");
      }
    }
    lock();
  };
  const expand = (id, open) => {
    const item = rowOf(id);
    item.querySelector(".search-service-key").hidden = !open;
    item.querySelector("[data-service-expand]").setAttribute("aria-expanded", String(open));
  };
  const lock = () => {
    const off = busy || !loaded || managed;
    for (const control of form.querySelectorAll("input, button")) control.disabled = off;
    if (off || !lastStatus) return;
    for (const service of lastStatus.services) {
      const item = rowOf(service.id);
      if (item) item.querySelector("[data-service-enabled]").disabled = !usable(service);
      if (service.id === "deepseek")
        reuseBox().disabled = !service.modelKeyAvailable && !service.reuseModelKey;
    }
  };
  const resetFields = () => {
    for (const { id } of SERVICES) {
      keyInput(id).value = "";
      expand(id, false);
    }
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
  /** The tools page names the services search uses before its own page opens. */
  let summaryRead = 0;
  const refreshSummary = async () => {
    const from = identity();
    const read = ++summaryRead;
    const status = row.querySelector("[data-search-status]");
    try {
      const value = await transport("/api/web-search-settings", { method: "GET" });
      if (read !== summaryRead || from !== identity() || busy || loading) return;
      status.textContent = Array.isArray(value.services) ? summary(value) : "";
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
      if (target && dirty()) drafts.set(target, { keys: typedKeys(), managed, lastStatus });
      target = next;
      revision++;
      busy = false;
      loading = false;
      loaded = false;
      managed = false;
      lastStatus = undefined;
      resetFields();
      errorLine.textContent = "";
      stateLine.textContent = "";
      row.querySelector("[data-search-status]").textContent = "";
      const draft = next && drafts.get(next);
      if (draft) {
        settingsBackend.bind();
        managed = draft.managed;
        loaded = true;
        if (draft.lastStatus) display(draft.lastStatus);
        for (const [id, value] of Object.entries(draft.keys)) {
          keyInput(id).value = value;
          if (value) expand(id, true);
        }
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
      // A service that cannot run without a key opens where the key goes.
      for (const service of value.services)
        if (!usable(service) && rowOf(service.id)) expand(service.id, true);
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
  panel.querySelector("[data-search-enabled]").addEventListener("click", (event) => {
    const on = event.currentTarget.getAttribute("aria-checked") !== "true";
    event.currentTarget.setAttribute("aria-checked", String(on));
    void save({ enabled: on });
  });
  for (const { id } of SERVICES) {
    const item = rowOf(id);
    item
      .querySelector("[data-service-expand]")
      .addEventListener("click", () => expand(id, item.querySelector(".search-service-key").hidden));
    item.querySelector("[data-service-enabled]").addEventListener("click", (event) => {
      const on = event.currentTarget.getAttribute("aria-checked") !== "true";
      event.currentTarget.setAttribute("aria-checked", String(on));
      void save({ services: { [id]: { enabled: on } } });
    });
    item.querySelector("[data-service-clear]").addEventListener("click", () =>
      save({ services: { [id]: { clearApiKey: true } } }, () => {
        keyInput(id).value = "";
      })
    );
  }
  reuseBox().addEventListener("change", (event) => {
    const reuse = event.currentTarget.checked;
    void save({ services: { deepseek: { reuseModelKey: reuse, ...(reuse ? { enabled: true } : {}) } } });
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = event.submitter?.value ?? SERVICES.find((service) => keyInput(service.id).value)?.id;
    const key = id && keyInput(id).value.trim();
    if (!key) {
      keyInput(id ?? "exa").focus();
      return;
    }
    // A key is what DeepSeek was waiting for, so saving one turns it on.
    const change = {
      apiKey: key,
      ...(lastStatus?.services.find((service) => service.id === id)?.keyless ? {} : { enabled: true })
    };
    void save({ services: { [id]: change } }, () => {
      keyInput(id).value = "";
      expand(id, false);
      showToast(ui`${SERVICES.find((service) => service.id === id).label} 的密钥已保存`);
    });
  });
}
