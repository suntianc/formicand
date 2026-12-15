import { language, ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";

/**
 * The list of search services that Formicand's search settings and Queen's
 * search page both show: a row per service with its logo, state and switch,
 * and under it, on request, its key. Rows come from the status the app
 * returns (`services`, see src/kit/web/search-settings.ts); every control asks
 * the page to save one change.
 */

/** A service can run when it needs no key, has one, or borrows the DeepSeek model connection's. */
export const usable = (service) =>
  service.keyless || service.hasKey || Boolean(service.reuseModelKey && service.modelKeyAvailable);

export function serviceState(service) {
  // With a key it is the owner's account that ran out, tried again within the hour; without one, the day's free use.
  if (service.resting?.reason === "quota")
    return {
      text: service.hasKey || !service.keyless ? ui("账户额度已用完") : ui("今日免费次数已用完"),
      warn: true
    };
  if (service.resting) return { text: ui("请求太频繁，稍后再试"), warn: true };
  if (service.hasKey) return { text: ui("已填密钥") };
  if (service.reuseModelKey && service.modelKeyAvailable) return { text: ui("沿用模型密钥") };
  return { text: service.keyless ? ui("免注册") : ui("需要密钥") };
}

/** One line for a search entry: the first services search uses, or that it is off. */
export function searchSummary(status) {
  const names = status.services.filter((service) => service.active).map((service) => service.label);
  if (!status.enabled || !names.length) return ui("已关闭");
  const shown = names.slice(0, 2);
  if (language === "en") return `${shown.join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}`;
  return `${shown.join("、")}${names.length > 2 ? ` 等 ${names.length} 家` : ""}`;
}

/** The heading over the list, with how many services are on. */
export const servicesHeading = (status) =>
  ui`搜索服务 · 开启 ${status.services.filter((service) => service.active).length} 家`;

function serviceRow(service, prefix) {
  const keyArea = `${prefix}-key-${service.id}`;
  const setKey = esc(ui`设置 ${service.label} 的密钥`);
  return `<li class="search-service" data-service="${esc(service.id)}">
      <div class="search-service-row">
        <span class="provider-logo" style="--logo-size:22px" aria-hidden="true"><img src="/assets/brand/providers/${esc(service.id)}.svg" alt=""></span>
        <span class="search-service-copy"><strong>${esc(service.label)}</strong><small data-service-state></small></span>
        <button type="button" class="settings-icon-button" data-service-expand aria-expanded="false" aria-controls="${keyArea}" aria-label="${setKey}" title="${setKey}">${icon("key-round")}</button>
        <button type="button" class="ui-switch" role="switch" data-service-enabled aria-checked="false" aria-label="${esc(ui`启用 ${service.label}`)}"></button>
      </div>
      <div class="search-service-key" id="${keyArea}" hidden>
        ${service.id === "deepseek" ? ui`<label class="settings-checkbox"><input data-service-reuse type="checkbox"><span>沿用模型 DeepSeek 的密钥</span></label>` : ""}
        <span class="provider-input-row">
          <input name="${esc(service.id)}ApiKey" data-service-key type="password" autocomplete="off" spellcheck="false" aria-label="${esc(ui`${service.label} API 密钥`)}">
          <button type="button" class="app-button is-secondary" data-service-save>${ui("保存")}</button>
        </span>
        <span class="search-service-links">
          <button type="button" data-service-clear hidden>${ui("清除密钥")}</button>
          <a href="${esc(service.keyUrl)}" target="_blank" rel="noreferrer">${ui("获取密钥")}${icon("arrow-up-right")}</a>
        </span>
      </div>
    </li>`;
}

/** The rows for these services; `prefix` keeps element ids apart when two lists exist. */
export function serviceListMarkup(services, prefix) {
  return `<ul class="search-service-list" data-service-list>${services.map((service) => serviceRow(service, prefix)).join("")}</ul>`;
}

/** Whether the list already has a row for each of these services, in this order. */
export function listMatches(list, services) {
  const ids = [...list.querySelectorAll("[data-service]")].map((item) => item.dataset.service);
  return ids.join() === services.map((service) => service.id).join();
}

const rowOf = (list, id) =>
  [...list.querySelectorAll("[data-service]")].find((item) => item.dataset.service === id);

/** Open or close one service's key area. */
export function expandService(list, id, open) {
  const item = rowOf(list, id);
  if (!item) return;
  item.querySelector(".search-service-key").hidden = !open;
  item.querySelector("[data-service-expand]").setAttribute("aria-expanded", String(open));
}

/**
 * Show each service as saved: state, switch, key hint and clear button. Typed
 * keys stay. `locked` turns every control off, as while a save is on its way.
 */
export function showServices(list, status, { locked = false } = {}) {
  for (const service of status.services) {
    const item = rowOf(list, service.id);
    if (!item) continue;
    const state = serviceState(service);
    const line = item.querySelector("[data-service-state]");
    line.textContent = state.text;
    line.classList.toggle("is-warn", Boolean(state.warn));
    const toggle = item.querySelector("[data-service-enabled]");
    toggle.setAttribute("aria-checked", String(service.enabled && usable(service)));
    toggle.disabled = locked || !usable(service);
    item.classList.toggle("is-off", !status.enabled);
    const key = item.querySelector("[data-service-key]");
    key.placeholder = service.hasKey ? ui("已保存，留空保留原密钥") : ui("粘贴 API 密钥");
    item.querySelector("[data-service-clear]").hidden = !service.hasKey;
    for (const control of item.querySelectorAll(
      "[data-service-key], [data-service-save], [data-service-clear]"
    ))
      control.disabled = locked;
    const reuse = item.querySelector("[data-service-reuse]");
    if (reuse) {
      reuse.checked = service.reuseModelKey === true;
      reuse.disabled = locked || (!service.modelKeyAvailable && !service.reuseModelKey);
      reuse.title = service.modelKeyAvailable ? "" : ui("还没有 DeepSeek 模型连接");
    }
  }
}

/** A service that cannot run without a key opens where the key goes. */
export function expandWaiting(list, status) {
  for (const service of status.services) if (!usable(service)) expandService(list, service.id, true);
}

/** The keys typed and not yet saved, by service. */
export function typedKeys(list) {
  return Object.fromEntries(
    [...list.querySelectorAll("[data-service]")].map((item) => [
      item.dataset.service,
      item.querySelector("[data-service-key]").value
    ])
  );
}

/** Put typed keys back after the list was drawn again, opening the rows that have one. */
export function restoreKeys(list, keys) {
  for (const [id, value] of Object.entries(keys)) {
    const input = rowOf(list, id)?.querySelector("[data-service-key]");
    if (!input || !value) continue;
    input.value = value;
    expandService(list, id, true);
  }
}

/**
 * Wire a list: each control turns into one change for `save(input, onSaved)`.
 * `status()` is the last status shown; `onKeySaved(label)` follows a saved key.
 */
export function bindServiceList(root, { save, status, onKeySaved = () => {} }) {
  const item = (event) => event.target.closest("[data-service]");
  const saveKey = (row) => {
    const id = row.dataset.service;
    const input = row.querySelector("[data-service-key]");
    const key = input.value.trim();
    if (!key) {
      input.focus();
      return;
    }
    const service = status()?.services.find((entry) => entry.id === id);
    // A key is what a service that needs one was waiting for, so saving one turns it on.
    const change = { apiKey: key, ...(service?.keyless ? {} : { enabled: true }) };
    save({ services: { [id]: change } }, () => {
      input.value = "";
      expandService(root, id, false);
      onKeySaved(service?.label ?? id);
    });
  };
  root.addEventListener("click", (event) => {
    const row = item(event);
    if (!row) return;
    const id = row.dataset.service;
    if (event.target.closest("[data-service-expand]"))
      expandService(root, id, row.querySelector(".search-service-key").hidden);
    else if (event.target.closest("[data-service-enabled]")) {
      const toggle = event.target.closest("[data-service-enabled]");
      const on = toggle.getAttribute("aria-checked") !== "true";
      toggle.setAttribute("aria-checked", String(on));
      save({ services: { [id]: { enabled: on } } });
    } else if (event.target.closest("[data-service-clear]"))
      save({ services: { [id]: { clearApiKey: true } } }, () => {
        row.querySelector("[data-service-key]").value = "";
      });
    else if (event.target.closest("[data-service-save]")) saveKey(row);
  });
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !event.target.matches("[data-service-key]")) return;
    event.preventDefault();
    saveKey(item(event));
  });
  root.addEventListener("change", (event) => {
    if (!event.target.matches("[data-service-reuse]")) return;
    const reuse = event.target.checked;
    save({ services: { deepseek: { reuseModelKey: reuse, ...(reuse ? { enabled: true } : {}) } } });
  });
}
