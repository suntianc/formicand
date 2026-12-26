import { language, ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { PROVIDER_PRESETS } from "../model-provider-presets.js";
import {
  API_LABELS,
  keyPlaceholder,
  movesServer,
  providerLogo,
  requestPreview
} from "./model-provider-display.js";
import { modelLogo } from "./model-sources.js";

export const providerState = (provider) =>
  !provider.enabled ? "off" : !provider.configured ? "warn" : provider.models.length ? "ok" : "idle";

const formatTokens = (value) =>
  !value ? "" : value >= 1_000_000 ? `${Math.round(value / 100_000) / 10}M` : `${Math.round(value / 1000)}K`;

/** What a model can do, in columns: what one lacks still takes its place, so a list of them lines up. */
export function capabilityTags(model, compact = false) {
  const reasoning =
    model.reasoning ??
    (model.supportsReasoningEffort || (model.reasoningLevels || []).some((l) => l !== "off"));
  // The new-model default says nothing about the model; only a known window is shown.
  const context =
    model.contextWindow === 256000 && !model.autoLimits?.length ? "" : formatTokens(model.contextWindow);
  const tag = (kind, label, present) =>
    present
      ? `<span class="model-tag is-${kind}">${label}</span>`
      : `<span class="model-tag is-${kind}" data-absent="${esc(label)}"></span>`;
  const unit = compact ? `<span class="sr-only">${ui("上下文")}</span>` : ui("上下文");
  return `<span class="model-tags">${tag("reasoning", ui("推理"), reasoning)}${tag("images", ui("视觉"), model.supportsImages ?? model.images)}${tag("context", `${esc(context)} ${unit}`, context)}</span>`;
}

export function emptyProviderMarkup(locked) {
  const disabled = locked ? " disabled" : "";
  const quick = ["deepseek", "anthropic", "openai"]
    .map((id) => PROVIDER_PRESETS.find((preset) => preset.id === id))
    .filter(Boolean);
  return `<div class="provider-empty" data-view-key="setup">
    <img src="/assets/brand/overview.webp" alt="" class="provider-empty-art" width="200" height="200" draggable="false">
    <h2>${ui("连接第一个模型")}</h2>
    <h3>${ui("用 API Key 连接")}</h3>
    <div class="provider-quick">${quick
      .map(
        (preset) =>
          `<button type="button" data-preset="${preset.id}"${disabled}>${providerLogo({ preset: preset.id }, 16)}${esc(ui(preset.name))}</button>`
      )
      .join("")}
      <button type="button" data-preset="custom" data-provider-add${disabled}>${ui("自定义")}</button>
    </div>
    <h3>${ui("子助手还可以用这台电脑上的程序")}</h3>
    <div data-setup-programs data-ui-owned="setup-programs"></div>
  </div>`;
}

export function providerDetailMarkup(provider, draft, locked, editing) {
  const value = (field) => draft[field] ?? provider[field];
  const api = value("api");
  const baseUrl = value("baseUrl");
  const host = URL.canParse(baseUrl) ? new URL(baseUrl).host : "";
  const state = providerState(provider);
  const stateText = {
    ok: ui("已配置"),
    idle: ui("已配置，尚未添加模型"),
    warn: ui("缺少 API Key"),
    off: ui("未启用")
  }[state];
  return `
    <div class="api-provider" data-view-key="api:${esc(provider.id)}">
    <div class="provider-head">
      ${providerLogo(provider, 36)}
      <div class="provider-head-text">
        <input class="provider-name-input" data-field="name" value="${esc(value("name"))}" aria-label="${esc(ui("供应商名称"))}" maxlength="80"${locked ? " disabled" : ""}>
        <span class="provider-head-state" title="${esc(stateText)}">${esc(state === "ok" && host ? host : stateText)}</span>
      </div>
      <span class="settings-row-spacer"></span>
      <button type="button" class="ui-switch" role="switch" data-provider-enabled aria-checked="${provider.enabled}" aria-label="${esc(ui("启用供应商"))}"${locked ? " disabled" : ""}></button>
      <button type="button" class="settings-icon-button" data-edit-provider aria-expanded="${editing}" aria-controls="provider-connection" aria-label="${esc(ui("连接设置"))}" title="${esc(ui("连接设置"))}">${icon("more")}</button>
    </div>
    <div class="provider-summary">
      <span>API Key</span><code>${provider.configured ? "•••• •••• ••••" : ui("缺少 API Key")}</code>
      <button type="button" class="app-button is-secondary" data-edit-key${locked ? " disabled" : ""}>${ui("修改")}</button>
    </div>
    <div class="provider-card" id="provider-connection" ${editing ? "" : "hidden"}>
      <div class="provider-connection-bar">
        <h2 class="settings-group-title">${ui("连接设置")}</h2>
        <button type="button" class="settings-icon-button" data-provider-delete aria-label="${esc(ui("删除供应商"))}" title="${esc(ui("删除供应商"))}"${locked ? " disabled" : ""}>${icon("trash")}</button>
      </div>
      <label class="provider-field">
        <span class="provider-field-label">API Key<small>${ui("保存在执行主机的私有配置中")}</small></span>
        <span class="provider-input-row">
          <span class="provider-input"><input type="password" data-field="apiKey" autocomplete="off" spellcheck="false" value="${esc(draft.apiKey || "")}" placeholder="${esc(keyPlaceholder(provider.configured && !movesServer(provider.baseUrl, baseUrl)))}"${locked ? " disabled" : ""}><button type="button" class="provider-input-icon" data-reveal aria-label="${esc(ui("显示或隐藏 API Key"))}">${icon("eye")}</button></span>
        </span>
      </label>
      <label class="provider-field">
        <span class="provider-field-label">${ui("API 地址")}</span>
        <span class="provider-input"><input type="url" data-field="baseUrl" spellcheck="false" value="${esc(baseUrl)}"${locked ? " disabled" : ""}></span>
        <small class="provider-preview">${esc(requestPreview(baseUrl, api) ? ui`请求地址：${requestPreview(baseUrl, api)}` : "")}</small>
      </label>
      <div class="provider-field">
        <span class="provider-field-label">${ui("接口格式")}<small>${ui("决定请求路径与消息结构")}</small></span>
        <div class="settings-segmented" role="radiogroup" aria-label="${esc(ui("接口格式"))}">${Object.entries(
          API_LABELS
        )
          .map(
            ([id, label]) =>
              `<button type="button" role="radio" data-api="${id}" aria-checked="${api === id}"${locked ? " disabled" : ""}>${esc(label)}</button>`
          )
          .join("")}</div>
      </div>
      <details class="provider-advanced" data-activity-key="advanced">
        <summary>${ui("高级")}${icon("chevron-down")}</summary>
        <div class="provider-advanced-body">
          <div class="provider-field is-inline"><span>${ui("会话缓存键（prompt_cache_key）")}<small>${ui("仅在服务商确认支持时开启")}</small></span>
            <button type="button" class="ui-switch" role="switch" aria-label="${esc(ui("会话缓存键（prompt_cache_key）"))}" data-field-switch="supportsPromptCacheKey" aria-checked="${value("supportsPromptCacheKey") === true}"${locked || api === "anthropic-messages" ? " disabled" : ""}></button></div>
        </div>
      </details>
      <div class="provider-save" ${Object.keys(draft).length ? "" : "hidden"}>
        <span data-provider-result role="status"></span>
        <span class="settings-row-spacer"></span>
        <button type="button" class="app-button is-secondary" data-provider-discard>${ui("放弃")}</button>
        <button type="button" class="app-button is-primary" data-provider-save${locked ? " disabled" : ""}>${ui("保存")}</button>
      </div>
    </div>
    <div class="provider-summary">
      <span>${ui("连接")}</span><p class="provider-check-result" data-check-result role="status"></p>
      <button type="button" class="app-button is-secondary" data-provider-check${locked ? " disabled" : ""}>${ui("检查")}</button>
    </div>
    <div class="provider-models">
      <div class="provider-models-head">
        <h2 class="settings-group-title">${ui("模型")}</h2><span class="model-count">${provider.models.length}</span>
        <span class="settings-row-spacer"></span>
        <button type="button" class="settings-icon-button" data-models-add aria-label="${esc(ui("手动添加"))}" title="${esc(ui("手动添加"))}" ${locked ? " disabled" : ""}>${icon("plus")}</button>
        <div data-configured-search data-ui-owned="search"></div>
        <button type="button" class="app-button is-secondary" data-models-fetch${locked || !provider.configured ? " disabled" : ""}>${ui("获取模型")}</button>
      </div>
      <div data-configured-models data-ui-owned="models"><div class="settings-rows provider-model-rows"></div></div>
      <button type="button" class="provider-show-all" data-models-all hidden>${ui`查看全部 ${provider.models.length} 项`}</button>
    </div></div>`;
}

// The shared “参数” entry describes tool arguments.
const modelSettingsLabel = language === "en" ? "Settings" : "参数";

export function configuredModelRow(model, provider) {
  return `<div class="provider-model-row" data-model-id="${esc(model.id)}">
    ${modelLogo({ source: provider, id: model.id, name: model.name }, 16)}
    <span class="provider-model-text" title="${esc(model.id)}"><span class="provider-model-name">${esc(model.name || model.id)}</span>${model.name && model.name !== model.id ? `<span class="provider-model-id">${esc(model.id)}</span>` : ""}</span>
    ${capabilityTags(model, true)}
    <button type="button" class="settings-icon-button" data-model-remove="${esc(model.id)}" aria-label="${esc(ui`移除 ${model.id}`)}" title="${esc(ui("移除模型"))}">${icon("minus")}</button>
    <button type="button" class="settings-icon-button" data-model-settings="${esc(model.id)}" aria-label="${esc(ui`${model.id} 的参数`)}" title="${esc(ui("模型参数"))}"><span>${modelSettingsLabel}</span>${icon("sliders")}</button>
  </div>`;
}

export function noConfiguredModels(provider) {
  const message = provider.models.length
    ? ui("没有匹配的模型")
    : provider.configured
      ? ui("点「获取模型」读取供应商的模型，或手动添加。")
      : ui("填写 API Key 并保存后即可获取模型列表。");
  return `<div class="settings-row"><span class="settings-row-meta">${message}</span></div>`;
}

// Lists keep the same order while filtering. Parse only new models, and keep
// both their DOM nodes and native checkbox state when a filter hides them.
const rows = new WeakMap();
export function filterModelRows(list, models, draw) {
  let cache = rows.get(list);
  if (!cache) {
    cache = new WeakMap();
    rows.set(list, cache);
  }
  const missing = models.filter((model) => !cache.has(model));
  if (missing.length) {
    const template = list.ownerDocument.createElement("template");
    template.innerHTML = missing.map(draw).join("");
    let next = template.content.firstElementChild;
    for (const model of missing) {
      cache.set(model, next);
      next = next.nextElementSibling;
    }
  }
  const shown = new Set(models.map((model) => cache.get(model)));
  for (const node of [...list.children]) if (!shown.has(node)) node.remove();
  let at = list.firstElementChild;
  for (const node of shown) {
    if (at === node) at = at.nextElementSibling;
    else list.insertBefore(node, at);
  }
}
