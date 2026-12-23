import { listSearch, modelMatches } from "../ui/list-view.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { PRESET_REGIONS, PROVIDER_PRESETS, presetById } from "../model-provider-presets.js";
import { API_LABELS, keyPlaceholder, providerLogo, requestPreview } from "./model-provider-display.js";
import { capabilityTags } from "./model-provider-view.js";

const STORE_NAMES = {
  keychain: "系统钥匙串",
  windows: "Windows 数据保护",
  "secret-tool": "系统密钥环",
  file: "本机文件"
};

const trimmed = (url) =>
  String(url || "")
    .trim()
    .replace(/\/+$/, "");

/** The provider list, grouped by region as on Formicand's add-provider dialog, custom last. */
function presetOptions(selected) {
  const option = (id, name, logo) =>
    `<option value="${esc(id)}" data-menu-mark="${esc(providerLogo(logo, 16))}"${id === (selected ?? "") ? " selected" : ""}>${esc(ui(name))}</option>`;
  return PRESET_REGIONS.map(
    ([region, label]) =>
      `<optgroup label="${esc(ui(label))}">${PROVIDER_PRESETS.filter((item) => item.region === region)
        .map((item) => option(item.id, item.name, { preset: item.id }))
        .join("")}${region === "local" ? option("", "自定义", {}) : ""}</optgroup>`
  ).join("");
}

/** The preset whose address this is, so a saved connection shows its provider. */
export function presetFor(baseUrl) {
  const address = trimmed(baseUrl);
  return address ? PROVIDER_PRESETS.find((preset) => trimmed(preset.baseUrl) === address) : undefined;
}

function listMarkup(listed, chosen, query, preset) {
  if (!listed) return "";
  if (listed.loading)
    return `<p class="provider-check-result" role="status">${esc(ui("正在读取模型列表…"))}</p>`;
  if (listed.error) return `<p class="provider-check-result" role="alert">${esc(listed.error)}</p>`;
  if (!listed.models.length)
    return `<p class="provider-check-result" role="status">${esc(ui("没有读到模型列表，直接填写模型名称即可"))}</p>`;
  const term = query.trim().toLowerCase();
  const rows = listed.models.filter((model) => modelMatches(model, term));
  if (!rows.length) return `<p role="status" class="provider-empty-list">${ui("没有匹配的模型")}</p>`;
  return `<div class="settings-rows provider-model-rows pa-model-list" role="listbox" aria-label="${esc(ui("模型列表"))}">${rows
    .map((model) => {
      const selected = model.id === chosen;
      return `<button type="button" class="provider-model-row pa-model-option" role="option" aria-selected="${selected}" data-pa-pick="${esc(model.id)}">${providerLogo({ preset }, 18, model.id)}<span class="provider-model-text"><span class="provider-model-name">${esc(model.name || model.id)}</span>${model.name ? `<span class="provider-model-id">${esc(model.id)}</span>` : ""}</span><span class="model-tags">${capabilityTags(model)}</span><span class="settings-row-spacer"></span><span class="pa-model-check" aria-hidden="true">${selected ? icon("check") : icon("chevron-right")}</span></button>`;
    })
    .join("")}</div>`;
}

/**
 * The Agent's one model connection, laid out as a provider on Formicand's
 * model page: the provider's mark and a preset to fill the address and
 * format, the key, the model with the provider's models to pick from. `head`
 * draws the page's title row around the test and save buttons.
 */
export function modelGroupMarkup(model, { canList = false, head }) {
  if (!model) return `${head("")}<p class="pa-settings-muted">${esc(ui("连上 Queen 后显示。"))}</p>`;
  const saved = model.model;
  const api = saved?.api ?? "openai-completions";
  const baseUrl = saved?.baseUrl ?? "";
  const preset = presetFor(baseUrl);
  const configured = Boolean(saved && model.hasKey);
  const store = ui(STORE_NAMES[model.keyStore] ?? model.keyStore);
  const preview = requestPreview(baseUrl, api);
  const editing = !configured || !canList;
  const toggle = `<span data-pa-model-count></span><span data-pa-model-search hidden>${listSearch("搜索模型")}</span><button type="button" class="app-button is-secondary" data-pa-configure aria-expanded="${editing}" aria-controls="pa-connection-fields">${editing ? ui("收起") : ui("配置模型")}</button>`;
  const actions = `<span class="pa-model-result" data-pa-model-result role="status"></span><button type="button" class="app-button is-secondary" data-pa-model-test>${esc(ui("测试连接"))}</button><button type="submit" class="app-button is-primary" data-pa-model-save>${esc(ui("保存"))}</button>`;
  return `<form class="pa-model" data-pa-model${canList ? " data-pa-can-list" : ""}${model.hasKey ? " data-pa-has-key" : ""} novalidate>${head(toggle)}<div class="settings-rows pa-model-card" id="pa-connection-fields"${editing ? "" : " hidden"}><div class="provider-card">
    <div class="provider-head">
      <span data-pa-logo>${providerLogo({ preset: preset?.id }, 36, saved?.model)}</span>
      <select class="settings-select pa-model-preset" data-pa-preset aria-label="${esc(ui("供应商"))}">${presetOptions(preset?.id)}</select>
      <span class="settings-row-spacer"></span>
      <span class="provider-head-state"><span class="provider-dot is-${configured ? "ok" : "warn"}" aria-hidden="true"></span>${esc(configured ? ui("已配置") : ui("尚未配置"))}</span>
    </div>
    <div class="provider-field" data-pa-field="apiKey">
      <label class="provider-field-label" for="pa-api-key">API Key<small>${esc(model.hasKey ? ui`已保存在 Queen 的${store}` : ui`将存于 Queen 的${store}`)}</small></label>
      <span class="provider-input"><input id="pa-api-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(keyPlaceholder(model.hasKey))}"><button type="button" class="provider-input-icon" data-pa-reveal aria-label="${esc(ui("显示或隐藏 API Key"))}">${icon("eye")}</button></span>
      <small class="pa-field-error" hidden></small>
    </div>
    <div class="provider-field" data-pa-field="baseUrl">
      <label class="provider-field-label" for="pa-base-url">${esc(ui("API 地址"))}</label>
      <span class="provider-input"><input id="pa-base-url" name="baseUrl" type="url" spellcheck="false" autocomplete="off" placeholder="https://api.openai.com/v1" value="${esc(baseUrl)}"></span>
      <small class="provider-preview" data-pa-preview>${esc(preview ? ui`请求地址：${preview}` : "")}</small>
      <small class="pa-field-error" hidden></small>
    </div>
    <div class="provider-field" data-pa-field="api">
      <span class="provider-field-label" id="pa-api-label">${esc(ui("接口格式"))}</span>
      <div class="settings-segmented" role="radiogroup" aria-labelledby="pa-api-label">${Object.entries(
        API_LABELS
      )
        .map(
          ([id, label]) =>
            `<button type="button" role="radio" data-pa-api="${id}" aria-checked="${api === id}">${esc(label)}</button>`
        )
        .join("")}</div>
      <small class="pa-field-error" hidden></small>
    </div>
    <div class="provider-field" data-pa-field="model">
      <label class="provider-field-label" for="pa-model-name">${esc(ui("模型"))}</label>
      <span class="provider-input"><input id="pa-model-name" name="model" spellcheck="false" autocomplete="off" value="${esc(saved?.model ?? "")}"></span>
      <small class="pa-field-error" hidden></small>
    </div>
      <div class="pa-model-actions">${actions}</div>
  </div></div><div data-pa-model-listed></div></form>`;
}

/**
 * What the model group does: a preset fills the address and format; the
 * provider's models are read with the key typed (or the saved one) when the
 * group shows and whenever the provider, address or key changes, and a
 * picked model fills the name; test and save go to the Agent, and a field it
 * refuses is marked under that field.
 */
export function installModelForm(panel, { client, onSaved, showToast }) {
  let listed = null;
  let query = "";
  /** Each reading of the list; an older one's answer is dropped. */
  let reading = 0;
  const form = () => panel.querySelector("[data-pa-model]");

  function values(current) {
    const result = {
      api: current.querySelector('[data-pa-api][aria-checked="true"]')?.dataset.paApi ?? "openai-completions",
      baseUrl: current.elements.baseUrl.value.trim(),
      model: current.elements.model.value.trim()
    };
    const key = current.elements.apiKey.value.trim();
    return key ? { ...result, apiKey: key } : result;
  }

  /** Whether Queen uses her saved key: only for the saved address (the field's default) when a device asks. */
  const keepsKey = (current) =>
    "paHasKey" in current.dataset &&
    current.elements.baseUrl.value.trim() === current.elements.baseUrl.defaultValue;

  /** The mark, name, request address and key hint follow what is typed. */
  function paintHead(current) {
    const { api, baseUrl, model } = values(current);
    const preset = presetFor(baseUrl);
    current.querySelector("[data-pa-logo]").innerHTML = providerLogo({ preset: preset?.id }, 36, model);
    current.querySelector("[data-pa-preset]").value = preset?.id ?? "";
    const preview = requestPreview(baseUrl, api);
    current.querySelector("[data-pa-preview]").textContent = preview ? ui`请求地址：${preview}` : "";
    current.elements.apiKey.placeholder = keyPlaceholder(keepsKey(current));
  }

  function editConnection(current, open) {
    const toggle = current.querySelector("[data-pa-configure]");
    current.querySelector(".pa-model-card").hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? ui("收起") : ui("配置模型");
  }

  function paintList(current) {
    current.querySelector("[data-pa-model-search]").hidden = !listed?.models?.length;
    current.querySelector("[data-pa-model-count]").textContent = listed?.models?.length || "";
    if (listed && !listed.loading && !listed.models?.length) editConnection(current, true);
    current.querySelector("[data-pa-model-listed]").innerHTML = listMarkup(
      listed,
      values(current).model,
      query,
      presetFor(values(current).baseUrl)?.id
    );
  }

  function clearErrors(current) {
    for (const field of current.querySelectorAll("[data-pa-field]")) {
      field.classList.remove("is-invalid");
      field.querySelector(".pa-field-error").hidden = true;
    }
  }

  function showError(current, error, result) {
    const field = error.field && current.querySelector(`[data-pa-field="${error.field}"]`);
    if (field) {
      field.classList.add("is-invalid");
      const note = field.querySelector(".pa-field-error");
      note.textContent = error.message;
      note.hidden = false;
      return;
    }
    result.textContent = error.message;
    result.classList.add("is-error");
  }

  async function act(current, action) {
    const result = current.querySelector("[data-pa-model-result]");
    clearErrors(current);
    result.className = "pa-model-result";
    result.textContent = action === "save" ? ui("正在保存…") : ui("正在测试…");
    const buttons = [...current.querySelectorAll("button, select")];
    for (const button of buttons) button.disabled = true;
    try {
      if (action === "save") {
        await client.request("/model", { method: "PUT", body: values(current) });
        await onSaved();
        showToast(ui("模型设置已保存，大脑会在当前一轮结束后换上"), { tone: "success" });
        return;
      }
      const tested = await client.request("/model/test", { method: "POST", body: values(current) });
      result.textContent = ui`连接正常 · ${tested.durationMs} ms`;
      result.classList.add("is-ok");
    } catch (error) {
      result.textContent = "";
      showError(current, error, result);
    } finally {
      for (const button of buttons) if (button.isConnected) button.disabled = false;
    }
  }

  /** Read the provider's models, when the Agent can and a key is saved or typed. */
  async function readList(current, saved = false) {
    const mine = ++reading;
    query = "";
    current.querySelector("[data-list-search]").value = "";
    const { model: _model, ...endpoint } = values(current);
    if (!("paCanList" in current.dataset) || !endpoint.baseUrl || (!endpoint.apiKey && !keepsKey(current))) {
      listed = null;
      paintList(current);
      return;
    }
    listed = { loading: true };
    paintList(current);
    let answer;
    try {
      answer = await client.request("/model/list", { method: "POST", body: saved ? {} : endpoint });
    } catch (error) {
      answer = { error: error.message };
    }
    if (mine !== reading || current !== form()) return;
    listed = answer;
    paintList(current);
  }

  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !event.target.closest("[data-pa-model-search]")) return;
    event.preventDefault();
    if (!event.isComposing) form()?.querySelector("[data-pa-pick]")?.click();
  });
  panel.addEventListener("submit", (event) => {
    const current = event.target.closest("[data-pa-model]");
    if (!current) return;
    event.preventDefault();
    void act(current, "save");
  });
  panel.addEventListener("input", (event) => {
    const current = event.target.closest("[data-pa-model]");
    if (!current) return;
    if (event.target.matches("[data-list-search]")) {
      query = event.target.value;
      return paintList(current);
    }
    if (event.target.name === "baseUrl" || event.target.name === "model") paintHead(current);
    if (event.target.name === "apiKey" || event.target.name === "baseUrl") {
      // Invalidate as soon as typing starts, even if the field is cleared and no new read follows.
      reading++;
      listed = null;
      paintList(current);
    }
    if (event.target.name === "model" && listed) paintList(current);
  });
  panel.addEventListener("change", (event) => {
    const current = event.target.closest("[data-pa-model]");
    if (!current) return;
    if (event.target.name === "apiKey" || event.target.name === "baseUrl") {
      void readList(current);
      return;
    }
    const select = event.target.closest("[data-pa-preset]");
    if (!select) return;
    const preset = presetById(select.value);
    if (!preset) return;
    current.elements.baseUrl.value = preset.baseUrl;
    for (const button of current.querySelectorAll("[data-pa-api]"))
      button.setAttribute("aria-checked", String(button.dataset.paApi === preset.api));
    paintHead(current);
    void readList(current);
  });
  panel.addEventListener("click", (event) => {
    const current = event.target.closest("[data-pa-model]");
    if (!current) return;
    const toggle = event.target.closest("[data-pa-configure]");
    if (toggle) {
      editConnection(current, toggle.getAttribute("aria-expanded") !== "true");
      return;
    }
    const api = event.target.closest("[data-pa-api]");
    if (api) {
      for (const button of current.querySelectorAll("[data-pa-api]"))
        button.setAttribute("aria-checked", String(button === api));
      paintHead(current);
      void readList(current);
      return;
    }
    const reveal = event.target.closest("[data-pa-reveal]");
    if (reveal) {
      const input = current.elements.apiKey;
      input.type = input.type === "password" ? "text" : "password";
      reveal.innerHTML = icon(input.type === "password" ? "eye" : "eye-off");
      return;
    }
    const pick = event.target.closest("[data-pa-pick]");
    if (pick) {
      const closed = current.querySelector(".pa-model-card").hidden;
      editConnection(current, true);
      current.elements.model.value = pick.dataset.paPick;
      paintHead(current);
      const previous = current.querySelector('[data-pa-pick][aria-selected="true"]');
      if (previous && previous !== pick) {
        previous.setAttribute("aria-selected", "false");
        previous.querySelector(".pa-model-check").innerHTML = icon("chevron-right");
      }
      pick.setAttribute("aria-selected", "true");
      pick.querySelector(".pa-model-check").innerHTML = icon("check");
      if (closed) current.elements.model.focus();
      else pick.focus({ preventScroll: true });
      return;
    }
    if (event.target.closest("[data-pa-model-test]")) void act(current, "test");
  });

  return {
    /** Each new form starts from Queen's saved connection. Only edits override it. */
    shown() {
      const current = form();
      if (current) void readList(current, true);
    }
  };
}
