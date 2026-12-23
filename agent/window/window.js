// The pairing window. It runs inside the native menu bar or tray program
// (WKWebView on macOS, WebView2 on Windows), which forwards /api/ to the
// personal Agent service; on macOS it also answers /native/ itself.
"use strict";

const $ = (id) => document.getElementById(id);
const mac = window.webkit?.messageHandlers?.agent;
const native = mac ?? window.chrome?.webview;

// WebView2 uses the desktop scrollbars. WKWebView keeps its system overlay.
if (window.chrome?.webview) {
  document.documentElement.dataset.theme = "system";
  document.documentElement.dataset.desktopPlatform = "win32";
  window.formicandControls.revealScrollbarsWhileScrolling();
}

window.formicandControls.installSelectionGlide({
  injectStyles: false,
  groups: [
    { name: "tabs", host: ".tabs", item: 'button[aria-selected="true"]' },
    { name: "models", host: "#models", item: '.model-option[aria-selected="true"]', clip: true }
  ]
});

// The window follows the system theme. Once `data-scheme` is set the colours
// follow it, so a system change spreads from the top-left corner over a
// snapshot of the old theme (theme-sweep.css), or fades in with reduced motion.
const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
const applyScheme = () => {
  document.documentElement.dataset.scheme = darkScheme.matches ? "dark" : "light";
};
let schemeSweep;
applyScheme();
darkScheme.addEventListener("change", () => {
  const root = document.documentElement;
  if (typeof document.startViewTransition !== "function" || document.visibilityState !== "visible") {
    applyScheme();
    return;
  }
  root.dataset.themeSweep = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "fade" : "arc";
  const transition = document.startViewTransition(applyScheme);
  schemeSweep = transition;
  void transition.finished.then(() => {
    if (schemeSweep !== transition) return;
    schemeSweep = undefined;
    delete root.dataset.themeSweep;
  });
});

const STORE_NAMES = {
  keychain: "系统钥匙串",
  windows: "Windows 数据保护",
  "secret-tool": "系统密钥环",
  file: "本机文件"
};
const API_NAMES = {
  "openai-completions": "Chat Completions",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic Messages"
};
/** Formicand's provider presets, written next to this page by the build. */
const PRESETS = window.providerPresets ?? [];

class RequestError extends Error {
  constructor(message, field) {
    super(message);
    this.field = field;
  }
}

async function request(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" } })
  });
  const answer = await response.json();
  if (!response.ok) throw new RequestError(answer.error || `请求失败（${response.status}）`, answer.field);
  return answer;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Replace an element's content with an icon and text. */
function show(element, name, text) {
  element.replaceChildren(icon(name), text);
}

// Service

function showOffline(reason) {
  $("state").className = "dot down";
  $("state-text").textContent = "未运行";
  $("state-text").title = "";
  $("version").textContent = "";
  $("offline-reason").textContent = /没有运行/.test(reason) ? "连不上本机的控制接口" : reason;
  $("offline").hidden = false;
  $("pairing-card").hidden = true;
  $("pairing-error").hidden = true;
  $("tailscale-warning").hidden = true;
  $("tailscale").hidden = false;
  $("tailscale").className = "card tailscale waiting";
  $("tailscale-name").textContent = "等待服务启动";
  stopCountdown();
  stopPolling();
  showDevicesWaiting("服务启动后显示已配对设备");
  showRequest(null);
}

function showOnline(status) {
  $("state").className = "dot ok";
  $("state-text").textContent = "运行中";
  $("version").textContent = `v${status.version}`;
  $("state-text").title = `Queen v${status.version}`;
  $("offline").hidden = true;
}

// Pairing

let expires = 0;
let ticking;
let renewing;

function stopCountdown() {
  clearInterval(ticking);
  ticking = undefined;
}

function showExpired() {
  stopCountdown();
  $("pairing-card").classList.add("expired");
  $("renew").hidden = false;
  $("copy").disabled = true;
  $("countdown").className = "pill expired-pill";
  show($("countdown"), "timer-off", "已过期");
}

function countdown() {
  const left = expires - Date.now();
  if (left <= 0) {
    showExpired();
    return;
  }
  const seconds = Math.ceil(left / 1000);
  $("countdown").className = seconds <= 60 ? "pill warn" : "pill";
  show(
    $("countdown"),
    "timer",
    `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
  );
}

function showTailscale({ host, address }) {
  const named = "name" in host;
  $("tailscale").hidden = !named;
  $("tailscale").className = "card tailscale";
  $("tailscale-warning").hidden = named;
  if (named) {
    $("tailscale-name").textContent = address ?? host.name;
    $("tailscale-name").title = host.name;
  } else {
    $("tailscale-title").textContent = host.installed ? "Tailscale 未连接" : "未检测到 Tailscale";
    $("tailscale-detail").textContent = host.installed
      ? "配对时需在客户端手动填写本机地址"
      : "安装并登录后自动填入地址，或配对时手动填写";
    $("tailscale-warning").title = host.missing;
  }
}

let copyTimer;
function resetCopy() {
  clearTimeout(copyTimer);
  $("copy").className = "copy";
  $("copy").disabled = false;
  show($("copy"), "copy", "复制配对码");
}

function renew() {
  renewing ??= request("/api/pairing", "POST")
    .then((offer) => {
      const token = new URL(offer.code).searchParams.get("t") ?? "";
      $("pairing-error").hidden = true;
      $("pairing-card").hidden = false;
      $("pairing-card").classList.remove("expired");
      $("renew").hidden = true;
      $("qr").innerHTML = offer.qrSvg;
      $("code").textContent = `formicand-agent://…${token.slice(-4)}`;
      $("code").title = offer.code;
      $("code").dataset.code = offer.code;
      $("fingerprint").textContent = offer.fingerprint;
      resetCopy();
      showTailscale(offer);
      expires = Date.parse(offer.expiresAt);
      stopCountdown();
      ticking = setInterval(countdown, 1000);
      countdown();
    })
    .catch((error) => {
      if (error instanceof TypeError || /没有运行/.test(error.message)) {
        showOffline(error.message);
        return;
      }
      stopCountdown();
      $("pairing-card").hidden = true;
      $("pairing-error").hidden = false;
      show($("pairing-error"), "circle-alert", error.message);
    })
    .finally(() => {
      renewing = undefined;
    });
  return renewing;
}

/** Only macOS asks the user to allow computer use for each app. */
async function permissions() {
  if (!mac) return;
  const granted = await request("/native/permissions");
  $("permissions").hidden = false;
  for (const row of document.querySelectorAll("[data-permission]")) {
    const ok = granted[row.dataset.permission] === true;
    const state = row.querySelector(".permission-state");
    state.textContent = ok ? "已允许" : "未允许";
    state.className = ok ? "permission-state granted" : "permission-state";
    state.hidden = !ok;
    row.querySelector("button").hidden = ok;
  }
}

// Model

let saved = { model: null, hasKey: false, keyStore: "file" };
let busy = false;
/** Edits not yet saved survive the window closing and opening again. */
let dirty = false;

function chosenApi() {
  return $("api").value;
}

function chooseApi(api) {
  $("api").value = api;
}

function formValues() {
  const key = $("api-key").value.trim();
  return {
    api: chosenApi(),
    baseUrl: $("base-url").value.trim(),
    model: $("model-name").value.trim(),
    ...(key ? { apiKey: key } : {})
  };
}

// Provider and model list

const trimmed = (url) => url.trim().replace(/\/+$/, "");

/** The preset whose address this is, so a saved connection shows its provider. */
function presetFor(baseUrl) {
  const address = trimmed(baseUrl);
  return address ? PRESETS.find((preset) => trimmed(preset.baseUrl) === address) : undefined;
}

/** Whether the saved key goes with the address typed; it is never sent to another server. */
function keepsKey() {
  const typed = $("base-url").value.trim();
  if (!saved.hasKey || !URL.canParse(typed)) return saved.hasKey;
  return Boolean(saved.model) && new URL(typed).origin === new URL(saved.model.baseUrl).origin;
}

function fillPresets() {
  const custom = new Option("自定义", "");
  $("preset").replaceChildren(custom, ...PRESETS.map((preset) => new Option(preset.name, preset.id)));
}

/** The provider's logo and menu follow the address typed. */
function paintProvider() {
  const preset = presetFor($("base-url").value);
  $("preset").value = preset?.id ?? "";
  const logo = $("provider-logo");
  if (!preset) {
    logo.className = "logo generic";
    logo.replaceChildren(icon("cpu"));
    return;
  }
  logo.className = preset.mono ? "logo mono" : "logo";
  if (preset.mono) {
    const mark = document.createElement("span");
    mark.style.setProperty("--logo", `url("providers/${preset.logo}.svg")`);
    logo.replaceChildren(mark);
  } else {
    const image = new Image();
    image.src = `providers/${preset.logo}.svg`;
    image.alt = "";
    logo.replaceChildren(image);
  }
}

/** The models the last check read, until the address or format changes. */
let listed;

const formatTokens = (value) =>
  value >= 1_000_000 ? `${Math.round(value / 100_000) / 10}M` : `${Math.round(value / 1000)}K`;

function tag(text, kind) {
  const element = document.createElement("span");
  element.className = kind ? `tag ${kind}` : "tag";
  element.textContent = text;
  return element;
}

function paintModels() {
  const list = $("models");
  const note = $("models-note");
  const search = $("model-search");
  $("model-filter").hidden = !(listed?.length > 8);
  const term = search.value.trim().toLowerCase();
  const matches = (listed ?? []).filter(
    (model) => !term || [model.id, model.name].some((name) => name?.toLowerCase().includes(term))
  );
  list.hidden = !matches.length;
  note.hidden = listed === undefined || matches.length > 0;
  note.textContent = listed?.length ? "没有匹配的模型" : "没有读到模型列表，直接填写模型名称即可";
  if (!matches.length) return list.replaceChildren();
  const chosen = $("model-name").value.trim();
  list.replaceChildren(
    ...matches.map((model) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "model-option";
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(model.id === chosen));
      option.dataset.model = model.id;
      const text = document.createElement("span");
      text.className = "model-text";
      const name = document.createElement("span");
      name.className = "model-label";
      name.textContent = model.name || model.id;
      text.append(name);
      if (model.name) {
        const id = document.createElement("span");
        id.className = "model-id";
        id.textContent = model.id;
        text.append(id);
      }
      const tags = document.createElement("span");
      tags.className = "tags";
      if (model.reasoning) tags.append(tag("推理", "reasoning"));
      if (model.images) tags.append(tag("视觉", "images"));
      if (model.contextWindow) tags.append(tag(`${formatTokens(model.contextWindow)} 上下文`));
      const check = document.createElement("span");
      check.className = "model-check";
      if (model.id === chosen) check.append(icon("check"));
      option.append(text, tags, check);
      return option;
    })
  );
}

function selectModelOption(option) {
  const previous = $("models").querySelector('[aria-selected="true"]');
  if (previous === option) return;
  if (previous) {
    previous.setAttribute("aria-selected", "false");
    previous.querySelector(".model-check").replaceChildren();
  }
  if (option) {
    option.setAttribute("aria-selected", "true");
    option.querySelector(".model-check").append(icon("check"));
  }
}

function listModels() {
  return modelAction($("list"), "读取中…", async () => {
    // The name is not part of the listing; a key left out stays out of the JSON.
    const { api, baseUrl, apiKey } = formValues();
    listed = (await request("/api/model/list", "POST", { api, baseUrl, apiKey })).models;
    $("model-search").value = "";
    $("models").scrollTop = 0;
    paintModels();
  });
}

function clearFieldErrors() {
  for (const field of document.querySelectorAll("[data-field]")) {
    field.classList.remove("invalid");
    field.querySelector(".field-error").hidden = true;
  }
}

function showFieldError(name, message) {
  const field = document.querySelector(`[data-field="${name}"]`);
  if (!field) return false;
  field.classList.add("invalid");
  field.querySelector(".field-error").textContent = message;
  field.querySelector(".field-error").hidden = false;
  return true;
}

/** The banner at rest: whether a model is set up. */
function restingBanner() {
  const banner = $("model-banner");
  if (saved.model && saved.hasKey) {
    banner.className = "banner configured";
    const api = document.createElement("span");
    api.className = "extra api";
    api.textContent = API_NAMES[saved.model.api];
    banner.replaceChildren(icon("circle-check"), "模型连接已配置", api);
  } else {
    banner.className = "banner warn";
    show(banner, "triangle-alert", "尚未配置模型连接");
  }
}

function keyStoreBadge() {
  const typed = $("api-key").value.trim() !== "";
  const name = STORE_NAMES[saved.keyStore] ?? saved.keyStore;
  const kept = keepsKey();
  $("key-store").className = kept && !typed ? "key-store saved" : "key-store";
  $("key-store").lastElementChild.textContent = kept ? name : `将存于${name}`;
  $("api-key").placeholder = kept ? "已保存，输入新 Key 替换" : "sk-...";
}

function updateButtons() {
  const values = formValues();
  const keyed = keepsKey() || values.apiKey !== undefined;
  const complete = values.baseUrl !== "" && values.model !== "" && keyed;
  $("list").disabled = busy || values.baseUrl === "" || !keyed;
  $("test").disabled = busy || !complete;
  $("save").disabled = busy || !complete;
}

function fillModel(answer) {
  saved = answer;
  dirty = false;
  $("model-dot").hidden = Boolean(answer.model && answer.hasKey);
  chooseApi(answer.model?.api ?? "openai-completions");
  $("base-url").value = answer.model?.baseUrl ?? "";
  $("model-name").value = answer.model?.model ?? "";
  $("api-key").value = "";
  listed = undefined;
  paintProvider();
  paintModels();
  clearFieldErrors();
  keyStoreBadge();
  restingBanner();
  updateButtons();
}

async function loadModel() {
  if (dirty || busy) return;
  try {
    fillModel(await request("/api/model"));
  } catch (error) {
    $("model-banner").className = "banner danger";
    show($("model-banner"), "circle-alert", error.message);
  }
}

/** Any edit drops the last result. */
function edited() {
  dirty = true;
  $("saved").hidden = true;
  clearFieldErrors();
  restingBanner();
  keyStoreBadge();
  updateButtons();
}

async function modelAction(button, working, run) {
  busy = true;
  const label = [...button.childNodes];
  button.textContent = working;
  $("saved").hidden = true;
  clearFieldErrors();
  updateButtons();
  try {
    await run();
  } catch (error) {
    const banner = $("model-banner");
    banner.className = "banner danger";
    if (error.field && showFieldError(error.field, error.message))
      show(
        banner,
        "circle-alert",
        `${{ save: "保存", test: "测试", list: "读取模型列表" }[button.id]}失败：请检查输入项`
      );
    else show(banner, "circle-alert", error.message);
  } finally {
    busy = false;
    button.replaceChildren(...label);
    updateButtons();
  }
}

function testModel() {
  return modelAction($("test"), "测试中…", async () => {
    const result = await request("/api/model/test", "POST", formValues());
    const banner = $("model-banner");
    banner.className = "banner ok";
    const time = document.createElement("span");
    time.className = "extra";
    time.textContent = `${result.durationMs} ms`;
    banner.replaceChildren(icon("circle-check"), "连接正常", time);
  });
}

function saveModel() {
  return modelAction($("save"), "保存中…", async () => {
    fillModel(await request("/api/model", "PUT", formValues()));
    $("saved").hidden = false;
  });
}

// Paired devices

const DEVICE_POLL_MS = 2000;
let polling;
let removing;
let devicesShown = "";
let shownRequest;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, onClick) {
  const node = element("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function deviceIcon(name) {
  if (/iphone|android|phone|手机/i.test(name)) return "smartphone";
  if (/ipad|tablet|平板/i.test(name)) return "tablet";
  return "laptop";
}

function day(iso) {
  const date = new Date(iso);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function lastSeen(iso) {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "刚刚连接";
  if (minutes < 60) return `${minutes} 分钟前在线`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时前在线` : `${Math.floor(hours / 24)} 天前在线`;
}

function presence(device) {
  return device.online ? "在线" : lastSeen(device.lastSeenAt);
}

function deviceRow(device) {
  const row = element("div", "device");
  const text = element("div", "device-text");
  const badge = element("span", "device-icon");
  badge.append(icon(deviceIcon(device.name)));
  text.append(
    element("span", "device-name", device.name),
    element(
      "span",
      "device-meta",
      `${device.kind === "server" ? "服务器  ·  " : ""}${day(device.pairedAt)}  ·  ${presence(device)}`
    )
  );
  const remove = button("remove", "移除", () => {
    removing = device.id;
    $("unpair-device").textContent = device.name;
    $("unpair-icon").setAttribute("href", `#i-${deviceIcon(device.name)}`);
    $("unpair").showModal();
    $("unpair-cancel").focus();
  });
  remove.setAttribute("aria-label", `移除 ${device.name}`);
  row.append(badge, text, remove);
  return row;
}

$("unpair-cancel").addEventListener("click", () => $("unpair").close());
$("unpair-close").addEventListener("click", () => $("unpair").close());
$("unpair").addEventListener("close", () => {
  removing = undefined;
});
$("unpair-confirm").addEventListener("click", async () => {
  const id = removing;
  if (!id || !$("unpair").open) return;
  $("unpair").close();
  try {
    await request(`/api/devices/${encodeURIComponent(id)}`, "DELETE");
  } catch (error) {
    showDevicesError(error.message);
  }
  await loadDevices();
});

/** Preserve focus while the device poll reports the same rows. */
function renderDevices(devices) {
  if (removing && !devices.some((device) => device.id === removing)) $("unpair").close();
  const shown = JSON.stringify(
    devices.map((device) => [device.id, device.name, device.pairedAt, presence(device)])
  );
  if (shown === devicesShown) return;
  devicesShown = shown;
  $("device-count").textContent = devices.length ? `${devices.length} 台` : "";
  const list = $("device-list");
  if (!devices.length) {
    const empty = element("div", "devices-empty");
    empty.append(icon("smartphone"), "还没有已配对设备");
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...devices.map(deviceRow));
}

function showDevicesWaiting(text) {
  $("unpair").close();
  devicesShown = "";
  $("device-count").textContent = "";
  $("device-list").replaceChildren(element("div", "devices-waiting", text));
}

function showDevicesError(message) {
  $("pairing-error").hidden = false;
  show($("pairing-error"), "circle-alert", message);
}

function showRequest(asking) {
  const dialog = $("request");
  if (!asking) {
    shownRequest = undefined;
    if (dialog.open) dialog.close();
    return;
  }
  if (shownRequest === asking.id) return;
  shownRequest = asking.id;
  $("unpair").close();
  $("request-device").textContent = asking.name;
  $("request-kind").hidden = asking.kind !== "server";
  $("request-close").disabled = false;
  $("request-fingerprint").textContent = asking.fingerprint;
  $("request-icon").setAttribute("href", `#i-${deviceIcon(asking.name)}`);
  $("request-allow").disabled = false;
  $("request-deny").disabled = false;
  if (!dialog.open) dialog.showModal();
  // The safe answer has the focus, so a stray Enter does not let a device in.
  $("request-deny").focus();
}

async function answerRequest(allow) {
  const id = shownRequest;
  if (!id || $("request-allow").disabled) return;
  $("request-close").disabled = true;
  $("request-allow").disabled = true;
  $("request-deny").disabled = true;
  try {
    await request("/api/pairing/answer", "POST", { id, allow });
  } catch (error) {
    showDevicesError(error.message);
  }
  showRequest(null);
  // The code that brought this device is spent either way.
  await Promise.all([loadDevices(), renew()]);
}

async function loadDevices() {
  try {
    const answer = await request("/api/devices");
    renderDevices(answer.devices);
    showRequest(answer.request);
  } catch (error) {
    if (error instanceof TypeError || /没有运行/.test(error.message)) {
      showDevicesWaiting("服务启动后显示已配对设备");
      showRequest(null);
      return;
    }
    showDevicesError(error.message);
  }
}

function startPolling() {
  if (polling) return;
  const tick = async () => {
    await loadDevices();
    if (polling) polling = setTimeout(tick, DEVICE_POLL_MS);
  };
  polling = setTimeout(tick, 0);
}

function stopPolling() {
  clearTimeout(polling);
  polling = undefined;
}

// Window

function selectTab(name) {
  for (const tab of ["pairing", "model"]) {
    $(`tab-${tab}`).setAttribute("aria-selected", String(tab === name));
    $(tab).hidden = tab !== name;
  }
}

async function refresh() {
  let status;
  try {
    status = await request("/api/status");
  } catch (error) {
    showOffline(error.message);
    return;
  }
  showOnline(status);
  startPolling();
  await Promise.all([renew(), permissions(), loadModel()]);
}

// The native program calls these when the window opens and closes.
window.agentShown = refresh;
window.agentHidden = () => {
  stopCountdown();
  stopPolling();
};

$("tab-pairing").addEventListener("click", () => selectTab("pairing"));
$("tab-model").addEventListener("click", () => selectTab("model"));
// The App's native program starts its service on request; a service run by hand only gets looked at again.
$("retry").addEventListener("click", async () => {
  native?.postMessage({ action: "startService" });
  $("retry").disabled = true;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  $("retry").disabled = false;
  await refresh();
});
$("renew").addEventListener("click", renew);
$("request-close").addEventListener("click", () => answerRequest(false));
$("request-allow").addEventListener("click", () => answerRequest(true));
$("request-deny").addEventListener("click", () => answerRequest(false));
// Escape turns the device down rather than leaving it waiting behind a closed dialog.
$("request").addEventListener("cancel", (event) => {
  event.preventDefault();
  answerRequest(false);
});
$("copy").addEventListener("click", () => {
  native?.postMessage({ action: "copy", text: $("code").dataset.code });
  $("copy").className = "copy done";
  show($("copy"), "check", "已复制");
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    if (!$("copy").disabled) resetCopy();
  }, 1500);
});
for (const row of document.querySelectorAll("[data-permission]"))
  row.querySelector("button").addEventListener("click", () => {
    native?.postMessage({ action: "openSettings", pane: row.dataset.permission });
  });
$("api").addEventListener("change", () => {
  listed = undefined;
  paintModels();
  edited();
});
for (const input of ["base-url", "model-name", "api-key"]) $(input).addEventListener("input", edited);
$("base-url").addEventListener("input", () => {
  listed = undefined;
  paintProvider();
  paintModels();
});
$("model-name").addEventListener("input", () => {
  const chosen = $("model-name").value.trim();
  selectModelOption($("models").querySelector(`[data-model="${CSS.escape(chosen)}"]`));
});
$("preset").addEventListener("change", () => {
  const preset = PRESETS.find((item) => item.id === $("preset").value);
  if (!preset) return;
  $("base-url").value = preset.baseUrl;
  chooseApi(preset.api);
  listed = undefined;
  paintProvider();
  paintModels();
  edited();
});
$("list").addEventListener("click", listModels);
$("model-search").addEventListener("input", () => {
  paintModels();
  $("models").scrollTop = 0;
});
$("models").addEventListener("click", (event) => {
  const option = event.target.closest("[data-model]");
  if (!option) return;
  $("model-name").value = option.dataset.model;
  selectModelOption(option);
  option.focus({ preventScroll: true });
  edited();
});
$("reveal").addEventListener("click", () => {
  const hidden = $("api-key").type === "password";
  $("api-key").type = hidden ? "text" : "password";
  $("reveal").setAttribute("aria-label", hidden ? "隐藏 Key" : "显示 Key");
  $("reveal").replaceChildren(icon(hidden ? "eye-off" : "eye"));
});
$("model-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!$("save").disabled) saveModel();
});
$("test").addEventListener("click", testModel);
$("save").addEventListener("click", saveModel);

fillPresets();
paintProvider();
refresh();
