import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { formatStamp } from "../ui/time-format.js";
import { createModal } from "../ui/modal.js";
import { agentName } from "./personal-agent-view.js";
import { agentOffers } from "./personal-agent-client.js";
import { canUpgrade, updateNote } from "./personal-agent-update.js";

const API_NAMES = {
  "openai-completions": "Chat Completions",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic"
};
const STORE_NAMES = {
  keychain: "系统钥匙串",
  windows: "Windows 数据保护",
  "secret-tool": "系统密钥环",
  file: "本机文件"
};

const row = (label, value) =>
  `<div class="settings-row"><span class="settings-row-label">${label}</span><span class="pa-settings-value">${value}</span></div>`;

/**
 * The personal Agent's settings page: how this desktop reaches it, the
 * devices paired with it, its model, and leaving it. Everything but the
 * pairing itself is read from and written to the Agent over the link; its
 * API key is only ever sent, never shown.
 */
export function installPersonalAgentSettings({
  host,
  client,
  openPairing,
  onChanged,
  version = () => ({}),
  upgrade = () => Promise.resolve(),
  showToast
}) {
  const panel = document.querySelector('[data-settings-panel="personal-agent"]');
  const navItem = document.querySelector('[data-settings-section="personal-agent"]');
  if (!panel || !navItem) return { open: () => {} };
  navItem.hidden = !client.available;
  let generation = 0;
  let model = null;

  const confirmPanel = document.createElement("div");
  confirmPanel.className = "modal-backdrop app-dialog-backdrop";
  confirmPanel.hidden = true;
  confirmPanel.innerHTML = ui`<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="pa-confirm-title"><h2 id="pa-confirm-title" data-pa-confirm-title></h2><p class="skill-confirm-copy" data-pa-confirm-copy></p><div class="modal-actions dialog-actions"><button class="app-button is-secondary" type="button" data-pa-confirm-cancel>取消</button><button class="app-button is-danger" type="button" data-pa-confirm-ok></button></div></section>`;
  document.body.append(confirmPanel);
  const confirmModal = createModal(confirmPanel, confirmPanel.querySelector("[data-pa-confirm-cancel]"));
  let confirmAction;
  confirmPanel.querySelector("[data-pa-confirm-ok]").addEventListener("click", () => {
    const action = confirmAction;
    confirmAction = undefined;
    confirmModal.close();
    void action?.();
  });
  /** Ask before an action that cuts a device off or drops a pairing. */
  function confirm({ title, copy, okLabel }, action) {
    confirmPanel.querySelector("[data-pa-confirm-title]").textContent = title;
    confirmPanel.querySelector("[data-pa-confirm-copy]").textContent = copy;
    confirmPanel.querySelector("[data-pa-confirm-ok]").textContent = okLabel;
    confirmAction = action;
    confirmModal.open();
    confirmPanel.querySelector("[data-pa-confirm-ok]").focus();
  }

  function frame(body) {
    panel.innerHTML = ui`<h1 class="settings-page-title">personal Agent</h1><div class="settings-panel-body">${body}</div>`;
  }

  function unpairedMarkup(status) {
    if (status.problem)
      return ui`<div class="settings-group"><div class="pa-settings-problem" role="alert">${icon("triangle-alert")}<span>${esc(status.problem)}</span></div><div class="settings-rows"><div class="settings-row pa-danger-row"><span class="settings-row-copy"><span><strong>重置这台设备的配对</strong><small>旧的配对记录改名留作备份，这台设备会生成新的密钥。personal Agent 上的旧设备需要在那边移除。</small></span></span><button type="button" class="app-button is-danger" data-pa-reset>重置</button></div></div></div>`;
    return ui`<div class="settings-group pa-settings-empty"><p>还没有接入 personal Agent。</p><button type="button" class="app-button is-primary" data-pa-pair>${icon("plus")}接入 personal Agent</button></div>`;
  }

  function connectionMarkup(status) {
    const agent = status.agent;
    const online = agent.connected;
    return ui`<div class="settings-group"><div class="settings-group-head"><h2 class="settings-group-title">${esc(agentName(agent))}</h2><span class="pa-link-state${online ? " is-online" : ""}">${icon(online ? "shield-check" : "wifi-off")}${online ? ui("端到端加密 · 已连接") : agent.closed ? esc(agent.closed) : ui("未连接")}</span></div><div class="settings-rows">${row(ui("主机地址"), `<code>${esc(agent.host ?? "127.0.0.1")}:${esc(agent.port)}</code>`)}${row(ui("主机指纹"), `<code>${esc(agent.fingerprint)}</code>`)}${row(ui("本机设备指纹"), `<code>${esc(status.device?.fingerprint ?? "")}</code>`)}${row(ui("配对时间"), esc(formatStamp(agent.pairedAt, "absolute")))}</div></div>`;
  }

  /** The Agent's version and its upgrades, as the conversation page last heard them. */
  function versionMarkup() {
    const { agentStatus, mismatch, update, upgrading } = version();
    const head = ui`<div class="settings-group-head"><h2 class="settings-group-title">版本</h2></div>`;
    if (!agentStatus)
      return ui`<div class="settings-group" data-pa-version>${head}<p class="pa-settings-muted">连上 personal Agent 后显示。</p></div>`;
    const chip = mismatch === "agent" ? `<span class="settings-chip is-warn">${ui("需要升级")}</span>` : "";
    let note = upgrading ? ui("正在升级，完成后自动重连") : updateNote(update);
    if (mismatch === "client") note = ui("这台电脑上的 Formicand 需要先升级");
    else if (!upgrading && update && !update.automatic && update.reason)
      note = [note, ui`它不能自己升级：${update.reason}`].filter(Boolean).join(" · ");
    const actions =
      update && !upgrading
        ? `<span class="pa-version-actions"><button type="button" class="app-button is-secondary" data-pa-update-check${update.state === "checking" || update.state === "downloading" ? " disabled" : ""}>${ui("检查更新")}</button>${canUpgrade(update) ? `<button type="button" class="app-button is-primary" data-pa-upgrade>${esc(ui`升级到 ${update.latest.version}`)}</button>` : ""}</span>`
        : "";
    const auto =
      update?.automatic && !mismatch
        ? `<div class="settings-row"><span class="settings-row-label" id="pa-update-auto-label">${ui("自动升级")}</span><button class="ui-switch" type="button" role="switch" data-pa-update-auto aria-checked="${update.auto}" aria-labelledby="pa-update-auto-label"></button></div>`
        : "";
    return `<div class="settings-group" data-pa-version>${head}<div class="settings-rows">${row("personal Agent", `${esc(agentStatus.version)}${chip}`)}<div class="settings-row pa-version-row"><span class="pa-version-note" role="status">${esc(note)}</span>${actions}</div>${auto}</div></div>`;
  }

  function devicesMarkup(listed, self) {
    if (!listed)
      return ui`<div class="settings-group"><div class="settings-group-head"><h2 class="settings-group-title">已配对设备</h2></div><p class="pa-settings-muted">连上 personal Agent 后显示。</p></div>`;
    const devices = [...listed.devices].sort((left, right) => (right.id === self) - (left.id === self));
    return ui`<div class="settings-group"><div class="settings-group-head"><h2 class="settings-group-title">已配对设备</h2></div><div class="settings-rows">${devices
      .map(
        (device) =>
          `<div class="settings-row pa-device"><span class="settings-row-copy"><span><strong>${esc(device.name)}</strong><small>${device.id === self ? `<span class="pa-device-self">${ui("当前设备")}</span> · ` : ""}<code>${esc(device.id)}</code> · ${esc(ui`配对于 ${formatStamp(device.pairedAt, "absolute")}`)}</small></span></span>${device.id === self ? "" : `<button type="button" class="app-button is-secondary pa-revoke" data-pa-revoke="${esc(device.id)}" data-pa-revoke-name="${esc(device.name)}">${ui("撤销")}</button>`}</div>`
      )
      .join("")}</div></div>`;
  }

  function modelMarkup() {
    if (!model)
      return ui`<div class="settings-group"><div class="settings-group-head"><h2 class="settings-group-title">模型</h2></div><p class="pa-settings-muted">连上 personal Agent 后显示。</p></div>`;
    const api = model.model?.api ?? "openai-completions";
    const store = ui(STORE_NAMES[model.keyStore] ?? model.keyStore);
    return ui`<form class="settings-group pa-model" data-pa-model><div class="settings-group-head"><h2 class="settings-group-title">模型</h2>${model.model && model.hasKey ? `<span class="settings-chip">${esc(API_NAMES[api])}</span>` : `<span class="settings-chip is-warn">${ui("尚未配置")}</span>`}</div><div class="pa-model-fields"><div class="settings-row"><span class="settings-row-label" id="pa-api-label">接口格式</span><div class="settings-segmented" role="radiogroup" aria-labelledby="pa-api-label">${Object.entries(
      API_NAMES
    )
      .map(
        ([value, name]) =>
          `<button type="button" role="radio" data-pa-api="${value}" aria-checked="${value === api}">${name}</button>`
      )
      .join(
        ""
      )}</div></div><label class="settings-field" data-pa-field="baseUrl">模型地址<input name="baseUrl" type="url" spellcheck="false" autocomplete="off" placeholder="https://api.openai.com/v1" value="${esc(model.model?.baseUrl ?? "")}"><small class="pa-field-error" hidden></small></label><label class="settings-field" data-pa-field="model">模型名称<input name="model" spellcheck="false" autocomplete="off" value="${esc(model.model?.model ?? "")}"><small class="pa-field-error" hidden></small></label><label class="settings-field" data-pa-field="apiKey">API Key<input name="apiKey" type="password" spellcheck="false" autocomplete="off" placeholder="${esc(model.hasKey ? ui`已保存在 personal Agent 的${store}，输入新 Key 替换` : ui`将存于 personal Agent 的${store}`)}"><small class="pa-field-error" hidden></small></label></div><div class="pa-model-actions"><p class="pa-model-result" data-pa-model-result role="status"></p><button type="button" class="app-button is-secondary" data-pa-model-test>测试连接</button><button type="submit" class="app-button is-primary" data-pa-model-save>保存</button></div></form>`;
  }

  function leaveMarkup() {
    return ui`<div class="settings-group"><div class="settings-rows"><div class="settings-row pa-danger-row"><span class="settings-row-copy"><span><strong>断开并取消配对</strong><small>请 personal Agent 移除这台设备，再删掉本机保存的配对。personal Agent 上的会话和数据不受影响。</small></span></span><button type="button" class="app-button is-danger" data-pa-forget>取消配对</button></div></div></div>`;
  }

  async function render() {
    const current = ++generation;
    let status;
    try {
      status = await client.status();
    } catch (error) {
      frame(`<p class="dialog-error" role="alert">${esc(error.message)}</p>`);
      return;
    }
    if (current !== generation) return;
    if (!status.agent) {
      frame(unpairedMarkup(status));
      return;
    }
    // An Agent on another version is only asked about its version; one that has not said yet is asked everything.
    const { agentStatus, mismatch } = version();
    const offers = (feature) => !mismatch && (!agentStatus || agentOffers(agentStatus, feature));
    const page = (connection, devices) =>
      connection +
      versionMarkup() +
      (offers("devices") ? devices : "") +
      (offers("model") ? modelMarkup() : "") +
      leaveMarkup();
    frame(page(connectionMarkup(status), devicesMarkup(null)));
    const [devices, loaded] = await Promise.allSettled([
      offers("devices") ? client.request("/devices") : null,
      offers("model") ? client.request("/model") : model
    ]);
    if (current !== generation) return;
    if (loaded.status === "fulfilled") model = loaded.value;
    frame(
      page(
        connectionMarkup(await client.status()),
        devicesMarkup(devices.status === "fulfilled" ? devices.value : null, status.device?.fingerprint)
      )
    );
    const failed = [devices, loaded].find((result) => result.status === "rejected");
    if (failed) showToast(failed.reason.message);
  }

  /** Repaint the version group alone, as updates move. */
  function refreshVersion() {
    const group = panel.querySelector("[data-pa-version]");
    if (!group || panel.hidden) return;
    group.outerHTML = versionMarkup();
  }

  async function updateAction(path, method, body) {
    try {
      await client.request(path, { method, body });
      onChanged();
    } catch (error) {
      showToast(error.message);
    }
  }

  function modelValues(form) {
    const values = {
      api: form.querySelector('[data-pa-api][aria-checked="true"]')?.dataset.paApi ?? "openai-completions",
      baseUrl: form.elements.baseUrl.value.trim(),
      model: form.elements.model.value.trim()
    };
    const key = form.elements.apiKey.value.trim();
    return key ? { ...values, apiKey: key } : values;
  }

  async function modelAction(form, save) {
    const result = form.querySelector("[data-pa-model-result]");
    for (const field of form.querySelectorAll("[data-pa-field]")) {
      field.classList.remove("is-invalid");
      field.querySelector(".pa-field-error").hidden = true;
    }
    result.textContent = save ? ui("正在保存…") : ui("正在测试…");
    result.className = "pa-model-result";
    const buttons = form.querySelectorAll("button");
    for (const button of buttons) button.disabled = true;
    try {
      if (save) {
        model = await client.request("/model", { method: "PUT", body: modelValues(form) });
        await render();
        showToast(ui("模型设置已保存，大脑会在当前一轮结束后换上"), { tone: "success" });
        onChanged();
        return;
      }
      const tested = await client.request("/model/test", { method: "POST", body: modelValues(form) });
      result.textContent = ui`连接正常 · ${tested.durationMs} ms`;
      result.classList.add("is-ok");
    } catch (error) {
      const field = error.field && form.querySelector(`[data-pa-field="${error.field}"]`);
      if (field) {
        field.classList.add("is-invalid");
        const note = field.querySelector(".pa-field-error");
        note.textContent = error.message;
        note.hidden = false;
        result.textContent = "";
      } else {
        result.textContent = error.message;
        result.classList.add("is-error");
      }
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  panel.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-pa-model]");
    if (!form) return;
    event.preventDefault();
    void modelAction(form, true);
  });
  panel.addEventListener("click", (event) => {
    const api = event.target.closest("[data-pa-api]");
    if (api) {
      for (const button of panel.querySelectorAll("[data-pa-api]"))
        button.setAttribute("aria-checked", String(button === api));
      return;
    }
    if (event.target.closest("[data-pa-model-test]")) {
      void modelAction(event.target.closest("[data-pa-model]"), false);
      return;
    }
    if (event.target.closest("[data-pa-pair]")) {
      openPairing();
      return;
    }
    if (event.target.closest("[data-pa-update-check]")) {
      void updateAction("/update/check", "POST");
      return;
    }
    const autoSwitch = event.target.closest("[data-pa-update-auto]");
    if (autoSwitch) {
      const auto = autoSwitch.getAttribute("aria-checked") !== "true";
      autoSwitch.setAttribute("aria-checked", String(auto));
      void updateAction("/update", "PUT", { auto });
      return;
    }
    if (event.target.closest("[data-pa-upgrade]")) {
      if (version().busy)
        confirm(
          {
            title: ui("现在升级 personal Agent？"),
            copy: ui("它正在处理的这一轮会被打断，升级后自动重启。"),
            okLabel: ui("打断并升级")
          },
          () => upgrade({ confirmed: true })
        );
      else void upgrade({ confirmed: true });
      return;
    }
    const revoke = event.target.closest("[data-pa-revoke]");
    if (revoke) {
      confirm(
        {
          title: ui`撤销 ${revoke.dataset.paRevokeName}？`,
          copy: ui("这台设备会立刻断开，之后要用新的配对码重新配对。"),
          okLabel: ui("撤销")
        },
        async () => {
          try {
            await client.request(`/devices/${encodeURIComponent(revoke.dataset.paRevoke)}`, {
              method: "DELETE"
            });
            await render();
          } catch (error) {
            showToast(error.message);
          }
        }
      );
      return;
    }
    if (event.target.closest("[data-pa-forget]")) {
      confirm(
        {
          title: ui("取消和 personal Agent 的配对？"),
          copy: ui("personal Agent 会移除这台设备，本机保存的配对也会删除。之后要用新的配对码重新配对。"),
          okLabel: ui("取消配对")
        },
        async () => {
          try {
            const { removed } = await client.forget();
            if (!removed)
              showToast(ui("已删除本机的配对，但没连上 personal Agent"), {
                tone: "warn",
                detail: ui("请在 personal Agent 上移除这台设备")
              });
            model = null;
            onChanged();
            await render();
          } catch (error) {
            showToast(error.message);
          }
        }
      );
      return;
    }
    if (event.target.closest("[data-pa-reset]")) {
      confirm(
        {
          title: ui("重置这台设备的配对？"),
          copy: ui("旧的配对记录改名留作备份，这台设备会生成新的密钥。"),
          okLabel: ui("重置")
        },
        async () => {
          try {
            await client.reset();
            onChanged();
            await render();
          } catch (error) {
            showToast(error.message);
          }
        }
      );
    }
  });

  host.onSection("personal-agent", () => void render());

  return {
    open: () => host.open("personal-agent"),
    refresh: () => {
      if (!panel.hidden) void render();
    },
    refreshVersion
  };
}
