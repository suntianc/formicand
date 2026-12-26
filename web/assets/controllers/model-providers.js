import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createModelDefaults } from "./model-defaults.js";
import { createModelPrograms } from "./model-program-settings.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { createModal } from "../ui/modal.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { PRESET_REGIONS, PROVIDER_PRESETS, presetById } from "../model-provider-presets.js";
import {
  API_LABELS,
  keyPlaceholder,
  movesServer,
  providerLogo,
  requestPreview
} from "./model-provider-display.js";
import { emptyRow, modelMatches, searchField } from "../ui/list-view.js";
import {
  capabilityTags,
  emptyProviderMarkup,
  configuredModelRow,
  filterModelRows,
  noConfiguredModels,
  providerDetailMarkup,
  providerState
} from "./model-provider-view.js";

export { modelFamily, providerLogo, requestPreview } from "./model-provider-display.js";

const LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];

/**
 * Model providers.
 *
 * Providers hold an address, a wire format and a key, and offer models. Which
 * model a role defaults to is shared with the Agent page. Keys are
 * submitted once and never read back.
 */
export function installModelProviders({
  panel,
  programs,
  recent,
  manageAgents,
  request,
  status,
  showToast,
  onSaved,
  errorMessage,
  identity = () => ""
}) {
  let snapshot;
  let selectedId = "";
  let programId = "";
  let backend;
  let visit;
  let reading = 0;
  let query = "";
  let availability = "all";
  let configured = { query: "", provider: null };
  let busy;
  let navigation = 0;
  /** Unsaved account fields per provider id, kept per backend so a switch never mixes them. */
  const backendDrafts = new Map();
  const drafts = () => {
    const key = identity() ?? "";
    if (!backendDrafts.has(key)) backendDrafts.set(key, new Map());
    return backendDrafts.get(key);
  };

  panel.innerHTML = `
    <div class="model-settings-head"><h1 class="settings-page-title">${ui("模型")}</h1></div>
    <p class="model-settings-notice" data-model-notice role="alert" hidden></p>
    <div class="model-loading" role="status"><formicand-spinner class="ui-spinner"></formicand-spinner></div>
    <div class="provider-layout" data-model-view="providers" hidden>
      <aside class="provider-list">
        <button type="button" class="provider-item model-defaults-link" data-model-defaults>${icon("cpu")}${ui("默认模型")}</button>
        <h2 class="model-list-heading">${ui("本机程序")}</h2>
        <div data-program-list></div>
        <h2 class="model-list-heading">${ui("API 供应商")}
          <button type="button" data-provider-add>${icon("plus")}${ui("添加")}</button>
        </h2>
        <div class="provider-search">${searchField("搜索供应商或模型", "data-provider-search")}
          <label data-provider-filters hidden>${icon("sliders")}
            <select aria-label="${ui("筛选供应商")}">
              <option value="all">${ui("全部")}</option><option value="on">${ui("已启用")}</option><option value="off">${ui("已停用")}</option>
            </select>
          </label>
        </div>
        <div class="provider-items" data-provider-items></div>
      </aside>
      <div class="provider-detail" data-provider-detail></div>
    </div>`;
  const $ = (selector) => panel.querySelector(selector);
  const notice = $("[data-model-notice]");
  const list = $("[data-provider-items]");
  const detail = $("[data-provider-detail]");

  const managed = () => snapshot?.managedByEnvironment === true;
  const providers = () => snapshot?.providers || [];
  const firstUse = () => !providers().length && !snapshot?.configured && !managed();
  const selected = () => providers().find((provider) => provider.id === selectedId);
  const displayed = (provider) =>
    busy?.toggle?.id === provider.id ? { ...provider, enabled: busy.toggle.enabled } : provider;
  const showNotice = () => {
    const message = managed()
      ? snapshot.environmentError || ui("当前模型连接由启动环境管理，请在启动配置中修改。")
      : snapshot?.credentialError || "";
    notice.textContent = message;
    notice.hidden = !message;
  };

  /* ------------------------------------------------------------ provider list */

  const defaults = createModelDefaults({
    detail,
    request,
    identity,
    programs,
    recent,
    manageAgents,
    showToast,
    onSaved,
    visible: () => Boolean(snapshot && !selectedId && !programId && !firstUse())
  });
  const renderList = () => {
    $("[data-model-defaults]").setAttribute("aria-current", String(!selectedId && !programId));
    $(".provider-list [data-provider-add]").disabled = managed() || busy;
    const term = query.trim().toLowerCase();
    const filters = $("[data-provider-filters]");
    filters.hidden = providers().length < 2;
    if (filters.hidden) availability = "all";
    if (availability === "all") filters.querySelector("select").selectedIndex = 0;
    filters.classList.toggle("is-filtered", availability !== "all");
    const items = providers()
      .map(displayed)
      .filter(
        (provider) =>
          (availability === "all" || provider.enabled === (availability === "on")) &&
          (!term ||
            `${provider.name} ${provider.baseUrl}`.toLowerCase().includes(term) ||
            provider.models.some((model) => modelMatches(model, term)))
      );
    reconcileMarkup(
      list,
      items.length
        ? items
            .map((provider) => {
              const state = providerState(provider);
              const meta = !provider.enabled
                ? ui("已停用")
                : !provider.configured
                  ? ui("缺少 API Key")
                  : ui`${provider.models.length} 个模型`;
              return `<button type="button" class="provider-item${state === "off" ? " is-muted" : ""}" data-provider-id="${esc(provider.id)}" data-view-key="${esc(provider.id)}" aria-current="${provider.id === selectedId}" title="${esc(provider.name + " · " + meta)}">
        ${providerLogo(provider, 18)}
        <span class="provider-item-name">${esc(provider.name)}</span>
        <span class="provider-item-meta">${state === "ok" || state === "idle" ? `${provider.models.length}<span class="sr-only">${ui(" 个模型")}</span>` : esc(meta)}</span>
      </button>`;
            })
            .join("")
        : emptyRow(providers().length ? ui("没有匹配的供应商") : ui("还没有供应商"), "", "p")
    );
  };

  /* ---------------------------------------------------------- provider detail */

  const draftOf = (provider) => drafts().get(provider.id) || {};
  const value = (provider, field) => draftOf(provider)[field] ?? provider[field];
  const dirty = (provider) => Object.keys(draftOf(provider)).length > 0;

  let expandedConnection;
  const checkKey = () => JSON.stringify([identity(), selectedId, programId]);
  const renderModels = () => {
    const provider = selected();
    if (!provider) return;
    const term = configured.query.trim().toLowerCase();
    const items = term ? provider.models.filter((model) => modelMatches(model, term)) : provider.models;
    const collapsed = !term && items.length > 6 && !configured.all;
    const shown = collapsed ? items.slice(0, 6) : items;
    const rows = detail.querySelector(".provider-model-rows");
    detail.querySelector("[data-models-all]").hidden = !collapsed;
    if (!shown.length) return reconcileMarkup(rows, noConfiguredModels(provider));
    filterModelRows(rows, shown, (model) => configuredModelRow(model, provider));
    const disabled = managed() || !!busy;
    for (const button of rows.querySelectorAll("button"))
      if (button.disabled !== disabled) button.disabled = disabled;
  };
  const renderDetail = () => {
    if (configured.provider !== checkKey()) {
      configured = { provider: checkKey(), query: "" };
      detail.scrollTop = 0;
      defaults.close();
      local.close();
    }
    const empty = firstUse() && !programId;
    panel.classList.toggle("is-empty", empty);
    $(".provider-list").hidden = empty;
    if (empty) reconcileMarkup(detail, emptyProviderMarkup(managed() || busy));
    local.render();
    if (programId || empty) return;
    const provider = selected();
    if (!provider) return defaults.render();
    // A check belongs to one saved provider snapshot, including its first model.
    // An edit can replace that model while the old request is still in flight.
    if (configured.check?.provider !== provider) configured.check = undefined;
    const editing = expandedConnection === checkKey() || dirty(provider) || !provider.configured;
    reconcileMarkup(
      detail,
      providerDetailMarkup(displayed(provider), draftOf(provider), managed() || busy, editing)
    );
    if (busy?.toggle?.id === provider.id) detail.querySelector("[data-provider-enabled]").disabled = false;
    for (const input of detail.querySelectorAll("input[data-field]")) {
      const field = input.dataset.field;
      const text = field === "apiKey" ? draftOf(provider).apiKey || "" : value(provider, field);
      if (input.value !== text) input.value = text;
    }
    reconcileMarkup(
      detail.querySelector("[data-configured-search]"),
      provider.models.length || configured.query
        ? searchField("筛选模型", "data-list-search", configured.query)
        : ""
    );
    renderModels();
    renderCheck();
  };

  function renderCheck() {
    const result = detail.querySelector("[data-check-result]");
    if (!result) return;
    const check = configured.check;
    detail.querySelector("[data-provider-check]").disabled = managed() || busy || !!check?.pending;
    result.title = check?.title || "";
    reconcileMarkup(
      result,
      check?.ok
        ? `${icon("circle-check")}<span aria-hidden="true">${ui("通过，工具调用可用")}</span><span class="sr-only">${esc(check.title)}</span>`
        : esc(check?.message)
    );
  }
  function clearCheck() {
    configured.check = undefined;
    renderCheck();
  }
  async function checkConnection(provider) {
    const model = provider.models[0]?.id;
    const check = {
      provider,
      pending: Boolean(model),
      message: model
        ? ui`正在用 ${model} 检查连接与工具调用…（会消耗少量额度）`
        : ui("先添加一个模型，再检查连接。")
    };
    configured.check = check;
    renderCheck();
    if (!model) return;
    try {
      const answer = await post("/api/model-settings/test", { id: provider.id, model, ...draftOf(provider) });
      if (configured.check !== check) return;
      if (
        answer?.ok !== true ||
        answer.streaming !== true ||
        answer.model !== model ||
        (provider.models[0].supportsImages && answer.supportsImages !== true)
      )
        throw new Error(ui("连接检查未通过"));
      check.ok = true;
      check.title = Number.isFinite(answer.durationMs)
        ? ui`连接通过 · 工具调用可用 · ${(answer.durationMs / 1000).toFixed(1)} 秒`
        : ui("通过，工具调用可用");
    } catch (error) {
      if (configured.check !== check) return;
      check.message = errorMessage(error);
    }
    check.pending = false;
    renderCheck();
  }

  const render = () => {
    defaults.setProviders(providers().map(displayed));
    showNotice();
    $(".model-loading").hidden = true;
    $(".provider-layout").hidden = false;
    renderList();
    renderDetail();
  };

  function navigate(provider = "", program = "") {
    navigation++;
    selectedId = provider;
    programId = program;
    renderList();
    renderDetail();
  }

  const apply = (next, before = defaults.revision()) => {
    reading++;
    snapshot = next;
    defaults.accept(next, before);
    if (!selected()) selectedId = "";
    for (const id of drafts().keys())
      if (!providers().some((provider) => provider.id === id)) drafts().delete(id);
    render();
  };

  const refresh = async () => {
    const revision = ++reading;
    if (backend !== identity()) {
      backend = identity();
      snapshot = undefined;
      query = selectedId = programId = "";
      availability = "all";
      expandedConnection = undefined;
      busy = undefined;
      configured = {};
      defaults.reset();
      local.close();
      for (const dialog of dialogs) dialog.close();
      $("[data-provider-search]").value = "";
      $(".provider-layout").hidden = true;
      notice.hidden = true;
    }
    $(".model-loading").hidden = Boolean(snapshot);
    const before = defaults.revision();
    try {
      const response = status();
      void defaults.refreshAgents();
      const next = await response;
      if (revision !== reading) return;
      apply(next, before);
      return true;
    } catch (error) {
      if (revision !== reading) return;
      $(".model-loading").hidden = true;
      notice.innerHTML = `${esc(errorMessage(error))} <button type="button" class="settings-link" data-model-retry>${ui("重试")}</button>`;
      notice.hidden = false;
    }
  };

  function enter() {
    const opening = refresh();
    visit = opening;
    const unwatch = programs.watch(() => {
      if (!snapshot || backend !== identity()) return;
      local.render();
      defaults.render();
    });
    return () => {
      visit = undefined;
      reading++;
      unwatch();
      local.close();
      defaults.close();
      for (const dialog of dialogs) dialog.close();
    };
  }

  // A write belongs to the backend that opened the form. Keep the newest switch
  // position on screen even when a previous request has not returned yet.
  async function run(work, success, { error, submit, toggle } = {}) {
    if (busy) return false;
    const operation = { toggle };
    busy = operation;
    if (submit) {
      submit.disabled = true;
      submit.setAttribute("aria-busy", "true");
    }
    render();
    function finish() {
      busy = undefined;
      if (submit) {
        submit.disabled = false;
        submit.removeAttribute("aria-busy");
      }
    }
    while (busy === operation) {
      const enabled = toggle?.enabled;
      const before = defaults.revision();
      let next;
      try {
        next = await work(enabled);
        if (!Array.isArray(next?.providers)) throw new Error(ui("保存未完成"));
      } catch (failure) {
        if (busy !== operation || backend !== identity()) return false;
        finish();
        render();
        if (error?.isConnected && !error.closest("[hidden]")) error.textContent = errorMessage(failure);
        else showToast(errorMessage(failure));
        return false;
      }
      if (busy !== operation || backend !== identity()) return false;
      if (enabled !== toggle?.enabled) {
        apply(next, before);
        continue;
      }
      finish();
      apply(next, before);
      if (toggle) showToast(enabled ? ui("已启用供应商") : ui("已停用供应商"));
      else if (success) showToast(success);
      onSaved?.();
      return true;
    }
    return false;
  }

  const post = (path, body) => request("POST", body, path);
  const saveDraft = async (provider) => {
    const draft = draftOf(provider);
    const ok = await run(
      () => post("/api/model-settings/providers", { id: provider.id, ...draft }),
      ui("供应商已保存")
    );
    if (ok && drafts().get(provider.id) === draft) {
      drafts().delete(provider.id);
      renderDetail();
    }
  };

  /* ------------------------------------------------------------------ dialogs */

  const dialogs = [];
  const createDialog = (className, label) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop provider-dialog-backdrop";
    backdrop.hidden = true;
    backdrop.innerHTML = `<section class="modal-card provider-dialog ${className}" role="dialog" aria-modal="true" aria-label="${esc(label)}">
      <header class="provider-dialog-head"><span class="dialog-mark">${icon(className === "is-add" ? "plug" : "cpu")}</span><div class="provider-dialog-heading"><h2>${esc(label)}</h2><p class="provider-dialog-sub" data-dialog-sub hidden></p></div><button type="button" class="settings-icon-button" data-dialog-close aria-label="${esc(ui("关闭"))}">${icon("close")}</button></header>
      <div class="provider-dialog-body" data-dialog-body></div>
      <footer class="provider-dialog-foot" data-dialog-foot></footer>
    </section>`;
    document.body.append(backdrop);
    const modal = createModal(backdrop, backdrop.querySelector("[data-dialog-close]"));
    let owner;
    const dialog = {
      backdrop,
      body: backdrop.querySelector("[data-dialog-body]"),
      foot: backdrop.querySelector("[data-dialog-foot]"),
      open() {
        const key = checkKey();
        owner = () => !backdrop.hidden && key === checkKey();
        modal.open();
        const current = owner;
        return () => owner === current && current();
      },
      current() {
        const current = owner;
        return () => owner === current && current?.();
      },
      close: modal.close,
      subtitle(text) {
        const sub = backdrop.querySelector("[data-dialog-sub]");
        sub.textContent = text;
        sub.hidden = !text;
      }
    };
    dialogs.push(dialog);
    return dialog;
  };

  const local = createModelPrograms({
    panel,
    detail,
    programs,
    selected: () => programId,
    createDialog,
    showToast
  });

  /* Add provider: presets grouped by region, then the key. */
  const addDialog = createDialog("is-add", ui("添加供应商"));
  let addPreset = "deepseek";
  const renderAdd = () => {
    const preset = presetById(addPreset);
    const custom = !preset;
    addDialog.subtitle(ui("连接模型服务"));
    addDialog.body.innerHTML = `
      <div class="provider-field">
        <span class="provider-field-label">${ui("选择供应商")}</span>
        <details class="provider-presets">
          <summary data-preset-trigger>${preset ? providerLogo({ preset: preset.id, name: preset.name }, 20) : icon("plus")}${preset ? esc(ui(preset.name)) : ui("自定义")}${icon("chevron-down")}</summary>
          <div class="preset-options">
      ${PRESET_REGIONS.map(
        ([region, label]) =>
          `<div class="preset-section"><h3>${esc(ui(label))}</h3><div class="preset-grid">${PROVIDER_PRESETS.filter(
            (entry) => entry.region === region
          )
            .map(
              (entry) =>
                `<button type="button" class="preset-item" data-add-preset="${entry.id}" aria-pressed="${entry.id === addPreset}">${providerLogo({ preset: entry.id, name: entry.name }, 24)}<span>${esc(ui(entry.name))}</span></button>`
            )
            .join("")}${
            region === "local"
              ? `<button type="button" class="preset-item" data-add-preset="custom" aria-pressed="${custom}"><span class="provider-logo is-letter" style="--logo-size:24px">${icon("plus")}</span><span>${ui("自定义")}</span></button>`
              : ""
          }</div></div>`
      ).join("")}
          </div>
        </details>
      </div>
      <div class="provider-dialog-fields">
        ${
          custom
            ? `<label class="provider-field"><span class="provider-field-label">${ui("名称")}</span><span class="provider-input"><input data-add="name" maxlength="80" required placeholder="${esc(ui("例如：公司网关"))}"></span></label>
               <label class="provider-field"><span class="provider-field-label">${ui("API 地址")}</span><span class="provider-input"><input data-add="baseUrl" type="url" required placeholder="https://example.com/v1"></span></label>
               <div class="provider-field"><span class="provider-field-label">${ui("接口格式")}</span><div class="settings-segmented" role="radiogroup">${Object.entries(
                 API_LABELS
               )
                 .map(
                   ([id, label], index) =>
                     `<button type="button" role="radio" data-add-api="${id}" aria-checked="${index === 0}">${esc(label)}</button>`
                 )
                 .join("")}</div></div>`
            : ""
        }
        <div class="provider-field"><label class="provider-field-label" for="add-provider-key">API Key</label><span class="provider-input"><input id="add-provider-key" data-add="apiKey" type="password" autocomplete="off" spellcheck="false" value="${esc(preset?.apiKey || "")}" placeholder="${esc(ui("填写 API Key"))}"><button type="button" class="provider-input-icon" data-toggle-key aria-pressed="false" aria-label="${esc(ui("显示或隐藏 API Key"))}">${icon("eye")}</button></span>
          ${preset?.keyUrl ? `<small><a href="${esc(preset.keyUrl)}" target="_blank" rel="noreferrer">${esc(ui`前往 ${ui(preset.name)} 获取 API Key`)} ${icon("arrow-up-right")}</a></small>` : ""}</div>
        ${
          preset
            ? `<label class="provider-field"><span class="provider-field-label">${ui("API 地址")}</span>
        <span class="provider-input provider-endpoint">${icon("globe")}<input type="url" readonly value="${esc(preset.baseUrl)}"></span>
        <small class="provider-format">${esc(API_LABELS[preset.api])}</small></label>`
            : ""
        }
      </div>`;
    addDialog.foot.innerHTML = `<span data-add-error class="provider-dialog-error" role="alert"></span><span class="settings-row-spacer"></span>
      <button type="button" class="app-button is-secondary" data-add-cancel>${ui("取消")}</button>
      <button type="button" class="app-button is-primary" data-add-submit>${ui("添加并获取模型")}</button>`;
  };
  addDialog.backdrop.addEventListener("click", async (event) => {
    const toggle = event.target.closest("[data-toggle-key]");
    if (toggle) {
      const key = addDialog.body.querySelector('[data-add="apiKey"]');
      const reveal = key.type === "password";
      key.type = reveal ? "text" : "password";
      toggle.setAttribute("aria-pressed", String(reveal));
      toggle.innerHTML = icon(reveal ? "eye-off" : "eye");
      return;
    }
    const presetButton = event.target.closest("[data-add-preset]");
    if (presetButton) {
      addPreset = presetButton.dataset.addPreset;
      renderAdd();
      addDialog.body.querySelector('[data-add="name"], [data-add="apiKey"]')?.focus();
      return;
    }
    const apiButton = event.target.closest("[data-add-api]");
    if (apiButton)
      for (const button of addDialog.body.querySelectorAll("[data-add-api]"))
        button.setAttribute("aria-checked", String(button === apiButton));
    if (event.target.closest("[data-add-cancel]")) addDialog.close();
    if (!event.target.closest("[data-add-submit]") || busy) return;
    const field = (name) => addDialog.body.querySelector(`[data-add="${name}"]`)?.value.trim() || "";
    const preset = presetById(addPreset);
    const body = preset
      ? {
          preset: preset.id,
          name: ui(preset.name),
          baseUrl: preset.baseUrl,
          api: preset.api,
          apiKey: field("apiKey")
        }
      : {
          name: field("name"),
          baseUrl: field("baseUrl"),
          api: addDialog.body.querySelector('[data-add-api][aria-checked="true"]')?.dataset.addApi,
          apiKey: field("apiKey")
        };
    const error = addDialog.foot.querySelector("[data-add-error]");
    error.textContent = "";
    const before = new Set(providers().map((provider) => provider.id));
    const submit = addDialog.foot.querySelector("[data-add-submit]");
    const owner = addDialog.current();
    const ok = await run(() => post("/api/model-settings/providers", body), "", { error, submit });
    if (!ok || !owner()) return;
    const added = providers().find((provider) => !before.has(provider.id));
    addDialog.close();
    if (!added) return;
    query = "";
    availability = "all";
    $("[data-provider-search]").value = "";
    navigate(added.id);
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
    void openFetch();
  });
  const openAdd = (preset = "deepseek") => {
    if (managed() || busy) return;
    addPreset = preset;
    renderAdd();
    addDialog.open();
    addDialog.body.querySelector('[data-add="apiKey"]')?.focus();
  };

  /* Fetch the provider's model list and pick what to add. */
  const fetchDialog = createDialog("is-fetch", ui("获取模型列表"));
  let listing = [];
  let listingLoading = false;
  let selectable = [];
  let picked = new Set();
  let filter = { text: "", kind: "all" };
  const paintPicked = () => {
    const all = fetchDialog.body.querySelector("[data-fetch-all]");
    const checked = selectable.filter((input) => input.checked).length;
    all.disabled = !selectable.length;
    all.checked = checked > 0 && checked === selectable.length;
    all.indeterminate = checked > 0 && checked < selectable.length;
    fetchDialog.foot.querySelector("[data-fetch-count]").textContent = picked.size
      ? ui`新选 ${picked.size} 个模型`
      : "";
    const submit = fetchDialog.foot.querySelector("[data-fetch-submit]");
    submit.disabled = !picked.size || busy;
    submit.textContent = picked.size ? ui`加入 ${picked.size} 个模型` : ui("加入模型");
  };
  const renderFetch = () => {
    const term = filter.text.trim().toLowerCase();
    const shown = listing.filter(
      (model) =>
        modelMatches(model, term) &&
        (filter.kind === "all" ||
          (filter.kind === "reasoning" && model.reasoning) ||
          (filter.kind === "images" && model.images))
    );
    const someAdded = listing.some((model) => model.added);
    const total = fetchDialog.body.querySelector("[data-fetch-total]");
    total.hidden = listingLoading || !shown.length;
    total.textContent = ui`共 ${shown.length} 个`;
    const rows = fetchDialog.body.querySelector("[data-fetch-list]");
    rows.scrollTop = 0;
    if (listingLoading) {
      reconcileMarkup(
        rows,
        `<div class="fetch-loading" role="status"><formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner><span>${ui("正在读取模型列表…")}</span></div>`
      );
    } else if (!shown.length) {
      const message = listing.length
        ? ui("没有匹配的模型")
        : ui("服务商没有返回模型。请检查 API Key 和地址，或关闭后手动添加。");
      reconcileMarkup(rows, emptyRow(message, "", "p"));
    } else {
      filterModelRows(
        rows,
        shown,
        (model) => `<label class="fetch-item${model.added ? " is-added" : ""}">
        <input type="checkbox" value="${esc(model.id)}"${model.added ? " checked disabled" : ""}>
        <span class="fetch-item-text"><span class="provider-model-id">${esc(model.id)}</span>${model.name ? `<small>${esc(model.name)}</small>` : ""}</span>
        ${capabilityTags({ ...model, supportsImages: model.images })}
        ${model.added ? `<small>${ui("已加入")}</small>` : someAdded ? `<small data-absent="${esc(ui("已加入"))}"></small>` : ""}
      </label>`
      );
    }
    selectable = [...rows.querySelectorAll("input:enabled")];
    paintPicked();
  };
  const openFetch = async () => {
    const provider = selected();
    if (!provider || managed()) return;
    listing = [];
    listingLoading = true;
    picked = new Set();
    filter = { text: "", kind: "all" };
    fetchDialog.subtitle(provider.name);
    fetchDialog.body.innerHTML = `<small role="alert" data-fetch-lead hidden></small>
      <div class="fetch-toolbar">${searchField("搜索模型", "data-fetch-filter")}
      <div class="settings-segmented" role="radiogroup">${[
        ["all", ui("全部")],
        ["reasoning", ui("推理")],
        ["images", ui("视觉")]
      ]
        .map(
          ([id, label]) =>
            `<button type="button" role="radio" data-fetch-kind="${id}" aria-checked="${id === "all"}">${esc(label)}</button>`
        )
        .join("")}</div></div>
      <div class="fetch-summary">
        <label><input type="checkbox" data-fetch-all>${ui("全选")}</label>
        <small data-fetch-total></small>
      </div>
      <div class="fetch-list" data-fetch-list></div>`;
    fetchDialog.foot.innerHTML = `<small data-fetch-count></small><span class="settings-row-spacer"></span>
      <button type="button" class="app-button is-secondary" data-fetch-cancel>${ui("取消")}</button>
      <button type="button" class="app-button is-primary" data-fetch-submit disabled>${ui("加入模型")}</button>`;
    const current = fetchDialog.open();
    renderFetch();
    try {
      const result = await post("/api/model-settings/models/list", { id: provider.id });
      if (!current()) return;
      listing = result.models || [];
    } catch (error) {
      if (!current()) return;
      const lead = fetchDialog.body.querySelector("[data-fetch-lead]");
      lead.textContent = errorMessage(error);
      lead.hidden = false;
      fetchDialog.body.querySelector("[data-fetch-list]").hidden = true;
    }
    listingLoading = false;
    renderFetch();
  };
  fetchDialog.backdrop.addEventListener("input", (event) => {
    if (event.target.matches("[data-fetch-filter]")) {
      filter.text = event.target.value;
      renderFetch();
    }
  });
  fetchDialog.backdrop.addEventListener("change", ({ target }) => {
    if (target.type !== "checkbox") return;
    const inputs = target.matches("[data-fetch-all]") ? selectable : [target];
    for (const input of inputs) {
      input.checked = target.checked;
      if (input.checked) picked.add(input.value);
      else picked.delete(input.value);
    }
    paintPicked();
  });
  fetchDialog.backdrop.addEventListener("click", async (event) => {
    const kind = event.target.closest("[data-fetch-kind]");
    if (kind) {
      filter.kind = kind.dataset.fetchKind;
      for (const button of fetchDialog.body.querySelectorAll("[data-fetch-kind]"))
        button.setAttribute("aria-checked", String(button === kind));
      renderFetch();
    }
    if (event.target.closest("[data-fetch-cancel]")) fetchDialog.close();
    const owner = fetchDialog.current();
    if (!owner?.()) return;
    if (!event.target.closest("[data-fetch-submit]") || !picked.size) return;
    const provider = selected();
    const models = listing
      .filter((model) => picked.has(model.id))
      .map((model) => ({
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
        supportsImages: model.images === true,
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxTokens
          ? {
              mainMaxTokens: Math.max(1, Math.min(model.maxTokens, 65536)),
              subagentMaxTokens: Math.max(1, Math.min(model.maxTokens, 65536))
            }
          : {}),
        supportsReasoningEffort: model.reasoning !== false,
        autoLimits: ["contextWindow", "maxTokens", "images"]
      }));
    const ok = await run(
      () => post("/api/model-settings/models", { providerId: provider.id, models }),
      ui`已加入 ${models.length} 个模型`
    );
    if (ok && owner()) fetchDialog.close();
  });

  /* Add one model by id. */
  const manualDialog = createDialog("is-manual", ui("手动添加模型"));
  const openManual = () => {
    manualDialog.body.innerHTML = `<label class="provider-field"><span class="provider-field-label">${ui("模型 ID")}</span>
      <span class="provider-input"><input data-manual-id required spellcheck="false" placeholder="${esc(ui("填写服务商提供的模型 ID"))}"></span></label>
      <label class="provider-field"><span class="provider-field-label">${ui("显示名称（可选）")}</span><span class="provider-input"><input data-manual-name maxlength="120"></span></label>`;
    manualDialog.foot.innerHTML = `<span class="provider-dialog-error" data-manual-error role="alert"></span><span class="settings-row-spacer"></span>
      <button type="button" class="app-button is-secondary" data-manual-cancel>${ui("取消")}</button>
      <button type="button" class="app-button is-primary" data-manual-submit>${ui("添加")}</button>`;
    manualDialog.open();
    manualDialog.body.querySelector("[data-manual-id]").focus();
  };
  manualDialog.backdrop.addEventListener("click", async (event) => {
    if (event.target.closest("[data-manual-cancel]")) manualDialog.close();
    const owner = manualDialog.current();
    if (!owner?.()) return;
    if (!event.target.closest("[data-manual-submit]") || busy) return;
    const id = manualDialog.body.querySelector("[data-manual-id]").value.trim();
    const name = manualDialog.body.querySelector("[data-manual-name]").value.trim();
    const error = manualDialog.foot.querySelector("[data-manual-error]");
    error.textContent = "";
    const ok = await run(
      () =>
        post("/api/model-settings/models", {
          providerId: selectedId,
          models: [{ id, ...(name ? { name } : {}) }]
        }),
      "",
      { error, submit: event.target.closest("[data-manual-submit]") }
    );
    if (ok && owner()) manualDialog.close();
  });

  /* One model's limits and reasoning levels. */
  const modelDialog = createDialog("is-model", ui("模型参数"));
  let modelAuto = new Set();
  let modelLimits = {};
  let modelSource = "manual";
  let editedLevels = false;
  /** The levels the model follows when nothing is narrowed: the catalog's, else every level. */
  let modelAutoLevels = LEVELS;
  const openModel = async (modelId) => {
    const provider = selected();
    const model = provider?.models.find((entry) => entry.id === modelId);
    if (!model) return;
    modelDialog.body.dataset.modelId = model.id;
    // A model saved without `autoLimits` follows the endpoint while a field still holds its default.
    modelAuto = new Set(
      model.autoLimits ?? [
        ...(model.contextWindow === 256000 ? ["contextWindow"] : []),
        ...(model.mainMaxTokens === 8192 && model.subagentMaxTokens === 8192 ? ["maxTokens"] : []),
        ...(model.supportsImages ? [] : ["images"])
      ]
    );
    modelLimits = {};
    modelSource = "manual";
    editedLevels = false;
    modelAutoLevels = LEVELS;
    const chosen = model.reasoningLevels?.length ? model.reasoningLevels : LEVELS;
    modelDialog.subtitle(model.name || model.id);
    const autoTag = (field) =>
      `<small class="model-auto" data-auto-tag="${field}" hidden>${icon("sparkles")}${ui("自动")}</small>`;
    const info = (text) =>
      `<span class="model-info" role="img" aria-label="${esc(text)}" title="${esc(text)}">${icon("info")}</span>`;
    const numberField = (name, label, current, auto, suffix = "") =>
      `<div class="model-field"><label class="model-field-label" for="model-${name}">${esc(label)}</label>
        <span class="provider-input model-input"><input id="model-${name}" type="number" min="1" step="1" data-model-field="${name}" data-auto="${auto}" value="${esc(current)}">${suffix ? `<small class="model-input-suffix">${esc(suffix)}</small>` : ""}${autoTag(auto)}
        <button type="button" class="model-field-reset" data-model-reset-field="${auto}" aria-label="${esc(ui("恢复自动值"))}" title="${esc(ui("恢复自动值"))}" hidden>${icon("rotate-ccw")}</button></span></div>`;
    const switchRow = (field, label, checked, extra, auto = "") =>
      `<div class="model-switch-row"><span class="model-field-label">${esc(label)}${extra}</span><button type="button" class="ui-switch" role="switch" aria-label="${esc(label)}" data-model-switch="${field}"${auto ? ` data-auto="${auto}"` : ""} aria-checked="${checked}"></button></div>`;
    modelDialog.body.innerHTML = `
      <section class="model-section">
        <h3 class="model-section-title">${ui("上下文与输出")}${info(ui("标「自动」的值来自服务商接口或内置目录；手动修改后以填写的为准。"))}</h3>
        ${numberField("contextWindow", ui("上下文窗口"), model.contextWindow, "contextWindow", "tokens")}
        <div class="model-field-pair">
          ${numberField("mainMaxTokens", ui("Maestro 每次输出上限"), model.mainMaxTokens, "maxTokens")}
          ${numberField("subagentMaxTokens", ui("子 Agent 每次输出上限"), model.subagentMaxTokens, "maxTokens")}
        </div>
      </section>
      <section class="model-section">
        <h3 class="model-section-title">${ui("推理")}</h3>
        ${switchRow(
          "supportsReasoningEffort",
          ui("发送推理强度参数"),
          model.supportsReasoningEffort === true,
          info(ui("按所选强度发送 reasoning_effort 或 thinking 参数；服务不认这些参数时关闭。"))
        )}
        <div class="level-segments" role="group" aria-label="${esc(ui("可选档位"))}" data-level-chips>${LEVELS.map(
          (level) =>
            `<label class="level-chip"><input type="checkbox" value="${level}"${chosen.includes(level) ? " checked" : ""}><span>${esc(LEVEL_LABELS[level] || level)}</span></label>`
        ).join("")}</div>
        <div class="model-default-row"><label class="model-field-label" for="model-reasoningEffort">${ui("默认强度")}</label><select id="model-reasoningEffort" class="settings-select model-select" data-model-field="reasoningEffort">${LEVELS.map(
          (level) =>
            `<option value="${level}"${level === model.reasoningEffort ? " selected" : ""}>${esc(LEVEL_LABELS[level] || level)}</option>`
        ).join("")}</select></div>
      </section>
      <section class="model-section">
        <h3 class="model-section-title">${ui("能力")}</h3>
        ${switchRow("supportsImages", ui("图片输入"), model.supportsImages === true, autoTag("images"), "images")}
      </section>`;
    modelDialog.foot.innerHTML = `<button type="button" class="model-reset-all" data-model-reset>${icon("rotate-ccw")}<span>${ui("全部恢复自动")}</span></button><span class="provider-dialog-error" data-model-error role="alert"></span><span class="settings-row-spacer"></span>
      <button type="button" class="app-button is-secondary" data-model-cancel>${ui("取消")}</button>
      <button type="button" class="app-button is-primary" data-model-save>${ui("保存")}</button>`;
    const current = modelDialog.open();
    showAuto();
    fitReasoning();
    try {
      const result = await post("/api/model-settings/levels", { id: provider.id, model: model.id });
      if (!current()) return;
      modelLimits = result.limits || {};
      if (!editedLevels) modelSource = result.source;
      if (result.catalogLevels)
        modelAutoLevels = result.catalogLevels.filter((level) => LEVELS.includes(level));
      if (!editedLevels && result.source !== "manual" && Array.isArray(result.levels))
        for (const box of modelDialog.body.querySelectorAll("[data-level-chips] input"))
          box.checked = result.levels.includes(box.value);
      showAuto();
      fitReasoning();
    } catch (error) {
      console.warn("model level detection failed", error);
    }
  };
  /**
   * The default level is one of the checked levels: the others are disabled,
   * and an unchecked default moves to the next checked level up, else down.
   */
  const fitEffort = () => {
    const checked = [...modelDialog.body.querySelectorAll("[data-level-chips] input")]
      .filter((box) => box.checked)
      .map((box) => box.value);
    const select = modelDialog.body.querySelector('[data-model-field="reasoningEffort"]');
    for (const option of select.options) option.disabled = !checked.includes(option.value);
    if (checked.includes(select.value)) return;
    const at = LEVELS.indexOf(select.value);
    select.value =
      LEVELS.slice(at + 1).find((level) => checked.includes(level)) ??
      LEVELS.slice(0, Math.max(at, 0))
        .reverse()
        .find((level) => checked.includes(level)) ??
      checked[0];
  };
  /**
   * Levels mean nothing to a service that is sent no reasoning parameter, and
   * the provider's own list is final; the catalog's can be changed by hand.
   */
  const fitReasoning = () => {
    const sends =
      modelDialog.body
        .querySelector('[data-model-switch="supportsReasoningEffort"]')
        .getAttribute("aria-checked") === "true";
    modelDialog.body.querySelector("[data-level-chips]").classList.toggle("is-off", !sends);
    for (const box of modelDialog.body.querySelectorAll("[data-level-chips] input"))
      box.disabled = !sends || modelSource === "endpoint";
    modelDialog.body.querySelector('[data-model-field="reasoningEffort"]').disabled = !sends;
    fitEffort();
  };
  /**
   * Fields that still follow the endpoint show its value and an "auto" tag;
   * an edited one offers to follow it again.
   */
  const showAuto = () => {
    const values = {
      contextWindow: modelLimits.contextWindow,
      maxTokens: modelLimits.maxOutputTokens && Math.min(modelLimits.maxOutputTokens, 65536),
      images: modelLimits.images
    };
    for (const input of modelDialog.body.querySelectorAll("[data-auto]")) {
      const field = input.dataset.auto;
      if (!modelAuto.has(field) || values[field] === undefined) continue;
      if (input.matches("[role=switch]")) input.setAttribute("aria-checked", String(values[field] === true));
      else input.value = String(values[field]);
    }
    for (const tag of modelDialog.body.querySelectorAll("[data-auto-tag]"))
      tag.hidden = !(modelAuto.has(tag.dataset.autoTag) && values[tag.dataset.autoTag] !== undefined);
    for (const reset of modelDialog.body.querySelectorAll("[data-model-reset-field]"))
      reset.hidden =
        modelAuto.has(reset.dataset.modelResetField) || values[reset.dataset.modelResetField] === undefined;
  };
  modelDialog.backdrop.addEventListener("input", (event) => {
    const field = event.target.dataset?.auto;
    if (field) {
      modelAuto.delete(field);
      showAuto();
    }
  });
  modelDialog.backdrop.addEventListener("change", (event) => {
    if (event.target.matches('[data-model-field="reasoningEffort"]')) editedLevels = true;
    if (!event.target.closest("[data-level-chips]")) return;
    editedLevels = true;
    const boxes = [...modelDialog.body.querySelectorAll("[data-level-chips] input")];
    if (!boxes.some((box) => box.checked)) event.target.checked = true;
    fitEffort();
  });
  modelDialog.backdrop.addEventListener("click", async (event) => {
    const toggle = event.target.closest("[data-model-switch]");
    if (toggle) {
      toggle.setAttribute("aria-checked", String(toggle.getAttribute("aria-checked") !== "true"));
      if (toggle.dataset.auto) {
        modelAuto.delete(toggle.dataset.auto);
        showAuto();
      }
      fitReasoning();
    }
    const resetField = event.target.closest("[data-model-reset-field]");
    if (resetField) {
      modelAuto.add(resetField.dataset.modelResetField);
      showAuto();
    }
    if (event.target.closest("[data-model-reset]")) {
      modelAuto = new Set(["contextWindow", "maxTokens", "images"]);
      showAuto();
    }
    if (event.target.closest("[data-model-cancel]")) modelDialog.close();
    const owner = modelDialog.current();
    if (!owner?.()) return;
    if (!event.target.closest("[data-model-save]") || busy) return;
    const body = modelDialog.body;
    const number = (name) => Number(body.querySelector(`[data-model-field="${name}"]`).value);
    const levels = [...body.querySelectorAll("[data-level-chips] input")]
      .filter((box) => box.checked)
      .map((box) => box.value);
    const entry = {
      id: body.dataset.modelId,
      contextWindow: number("contextWindow"),
      mainMaxTokens: number("mainMaxTokens"),
      subagentMaxTokens: number("subagentMaxTokens"),
      reasoningEffort: body.querySelector('[data-model-field="reasoningEffort"]').value,
      // Levels left as the model would follow anyway are not saved, so a catalog update still reaches it.
      reasoningLevels:
        modelSource === "endpoint" ||
        (levels.length === modelAutoLevels.length && levels.every((level) => modelAutoLevels.includes(level)))
          ? null
          : levels,
      supportsReasoningEffort:
        body.querySelector('[data-model-switch="supportsReasoningEffort"]').getAttribute("aria-checked") ===
        "true",
      supportsImages:
        body.querySelector('[data-model-switch="supportsImages"]').getAttribute("aria-checked") === "true",
      autoLimits: [...modelAuto]
    };
    const error = modelDialog.foot.querySelector("[data-model-error]");
    error.textContent = "";
    const ok = await run(
      () => post("/api/model-settings/models", { providerId: selectedId, models: [entry] }),
      "",
      { error, submit: event.target.closest("[data-model-save]") }
    );
    if (ok && owner()) modelDialog.close();
  });

  /* ------------------------------------------------------------------ events */

  // Filtered rows are reused. Leaving a delete button cancels its confirmation
  // even if the same DOM node comes back into view later.
  panel.addEventListener("focusout", ({ target }) => {
    if (target.dataset.confirm !== "1") return;
    delete target.dataset.confirm;
    target.classList.remove("is-confirming");
    if (target.hasAttribute("data-model-remove")) {
      target.title = ui("移除模型");
      target.setAttribute("aria-label", ui`移除 ${target.dataset.modelRemove}`);
    } else target.title = ui("删除供应商");
  });

  panel.addEventListener("click", (event) => {
    const target = event.target;
    if (target.closest("[data-model-retry]")) return void refresh();
    if (target.closest("[data-model-defaults]")) return navigate();
    const program = target.closest("[data-program-id], [data-open-program]");
    if (program) {
      navigate("", program.dataset.programId ?? program.dataset.openProgram);
      if (program.dataset.openProgram) detail.querySelector("[data-program-more]")?.focus();
      return;
    }
    const item = target.closest("[data-provider-id]");
    if (item) return navigate(item.dataset.providerId);
    const quick = target.closest("[data-preset]");
    if (quick) return openAdd(quick.dataset.preset);
    if (target.closest("[data-provider-add]")) return openAdd();
    const provider = selected();
    if (!provider) return;
    if (target.closest("[data-models-all]")) {
      configured.all = true;
      renderModels();
      detail.querySelectorAll("[data-model-settings]")[6]?.focus();
      return;
    }
    if (target.closest("[data-edit-key]")) {
      expandedConnection = checkKey();
      detail.querySelector("#provider-connection").hidden = false;
      detail.querySelector("[data-edit-provider]").setAttribute("aria-expanded", "true");
      detail.querySelector('[data-field="apiKey"]').focus();
      return;
    }
    const editor = target.closest("[data-edit-provider]");
    if (editor) {
      const card = detail.querySelector("#provider-connection");
      card.hidden = !card.hidden;
      editor.setAttribute("aria-expanded", String(!card.hidden));
      expandedConnection = card.hidden ? undefined : checkKey();
      return;
    }
    if (target.closest("[data-reveal]")) {
      const input = detail.querySelector('[data-field="apiKey"]');
      input.type = input.type === "password" ? "text" : "password";
      return;
    }
    const apiButton = target.closest("[data-api]");
    if (apiButton) {
      clearCheck();
      drafts().set(provider.id, { ...draftOf(provider), api: apiButton.dataset.api });
      return renderDetail();
    }
    const fieldSwitch = target.closest("[data-field-switch]");
    if (fieldSwitch) {
      clearCheck();
      const field = fieldSwitch.dataset.fieldSwitch;
      drafts().set(provider.id, { ...draftOf(provider), [field]: !(value(provider, field) === true) });
      return renderDetail();
    }
    if (target.closest("[data-provider-enabled]")) {
      clearCheck();
      if (busy?.toggle?.id === provider.id) {
        busy.toggle.enabled = !busy.toggle.enabled;
        return render();
      }
      return void run((enabled) => post("/api/model-settings/providers", { id: provider.id, enabled }), "", {
        toggle: { id: provider.id, enabled: !provider.enabled }
      });
    }
    const remove = target.closest("[data-provider-delete]");
    if (remove) {
      if (remove.dataset.confirm !== "1") {
        remove.dataset.confirm = "1";
        remove.classList.add("is-confirming");
        remove.title = ui("再次点击确认删除");
        showToast(ui`再次点击删除「${provider.name}」，它的模型也会一并移除`);
        return;
      }
      return void run(
        () => post("/api/model-settings/providers/delete", { id: provider.id }),
        ui("供应商已删除")
      );
    }
    if (target.closest("[data-provider-discard]")) {
      clearCheck();
      drafts().delete(provider.id);
      return renderDetail();
    }
    if (target.closest("[data-provider-save]")) return void saveDraft(provider);
    if (target.closest("[data-provider-check]")) return void checkConnection(provider);
    if (target.closest("[data-models-fetch]")) return void openFetch();
    if (target.closest("[data-models-add]")) return openManual();
    const settings = target.closest("[data-model-settings]");
    if (settings) return void openModel(settings.dataset.modelSettings);
    const removeModel = target.closest("[data-model-remove]");
    if (removeModel) {
      if (removeModel.dataset.confirm !== "1") {
        removeModel.dataset.confirm = "1";
        removeModel.title = ui("再次点击确认删除");
        removeModel.setAttribute("aria-label", removeModel.title);
        showToast(ui`再次点击移除模型「${removeModel.dataset.modelRemove}」`);
        return;
      }
      return void run(
        () =>
          post("/api/model-settings/models", {
            providerId: provider.id,
            remove: [removeModel.dataset.modelRemove]
          }),
        ui("模型已移除")
      );
    }
  });
  panel.addEventListener("input", (event) => {
    if (event.target.matches("[data-provider-search]")) {
      list.scrollTop = 0;
      query = event.target.value;
      return renderList();
    }
    if (event.target.matches("[data-list-search]")) {
      configured.query = event.target.value;
      detail.querySelector(".provider-model-rows").scrollTop = 0;
      return renderModels();
    }
    const field = event.target.dataset?.field;
    const provider = selected();
    if (!field || !provider) return;
    clearCheck();
    const next = { ...draftOf(provider) };
    const raw = event.target.value;
    if (field === "apiKey" ? raw.trim() : raw !== provider[field]) next[field] = raw;
    else delete next[field];
    if (Object.keys(next).length) drafts().set(provider.id, next);
    else drafts().delete(provider.id);
    detail.querySelector(".provider-save").hidden = !dirty(provider);
    if (field === "name" && dirty(provider) && detail.querySelector("#provider-connection").hidden)
      detail.querySelector("[data-edit-provider]").click();
    if (field === "baseUrl") {
      detail.querySelector(".provider-preview").textContent = requestPreview(raw, value(provider, "api"))
        ? ui`请求地址：${requestPreview(raw, value(provider, "api"))}`
        : "";
      detail.querySelector('[data-field="apiKey"]').placeholder = keyPlaceholder(
        provider.configured && !movesServer(provider.baseUrl, raw)
      );
    }
  });
  panel.addEventListener("change", (event) => {
    if (event.target.matches("[data-provider-filters] select")) {
      availability = event.target.value;
      list.scrollTop = 0;
      return renderList();
    }
    const select = event.target.closest("select[data-field]");
    const provider = selected();
    if (select && provider) {
      drafts().set(provider.id, { ...draftOf(provider), [select.dataset.field]: select.value });
      detail.querySelector(".provider-save").hidden = false;
    }
  });
  panel.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.target.matches("[data-field]") && selected() && dirty(selected())) {
      event.preventDefault();
      void saveDraft(selected());
    }
  });

  return {
    refresh,
    enter,
    async openSetup() {
      const opening = visit;
      const page = navigation;
      if (!(await (opening ?? refresh())) || visit !== opening || navigation !== page || panel.hidden) return;
      if (!providers().length) {
        if (!managed()) openAdd();
        else navigate();
      } else if (!selected()) navigate(providers()[0].id);
    }
  };
}
