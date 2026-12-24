import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { remoteComputer } from "../ui/remote-computer.js";
import { createSettingsModal } from "./settings-modal.js";

/**
 * Which backend this page is managing, and how to reach another one.
 *
 * The banner and the settings row exist because authorization and protocol
 * refusals are states a person can act on: reauthorize, or connect to a backend
 * that speaks this client's protocol. They are not background diagnostics, so
 * they never report a command's result — only the connection itself.
 */
export function createBackendConnection({ management, settingsHost, showToast, onReady }) {
  const row = document.createElement("div");
  row.className = "settings-row";
  row.dataset.localOnly = "";
  row.innerHTML = ui`<span class="settings-row-label">后端</span><span class="settings-row-state" data-backend-status>正在连接…</span><button type="button" class="app-button is-secondary" data-backend-open aria-label="切换后端">切换${icon("chevron-right")}</button>`;
  document.querySelector("#settings-local-data").prepend(row);

  const banner = document.querySelector("#connection-state");
  banner.classList.add("backend-banner");
  banner.innerHTML = ui`<span data-backend-banner-message></span><button type="button" class="app-button is-secondary" data-backend-banner-action hidden></button>`;
  const bannerMessage = banner.querySelector("[data-backend-banner-message]");
  const bannerAction = banner.querySelector("[data-backend-banner-action]");

  const panel = document.createElement("div");
  panel.className = "modal-backdrop settings-backdrop";
  panel.hidden = true;
  panel.innerHTML = ui`<section class="modal-card model-settings-card settings-card" role="dialog" aria-modal="true" aria-labelledby="backend-title"><header class="settings-heading"><div><h2 id="backend-title">后端</h2></div><button class="settings-nav-button" type="button" data-backend-close aria-label="关闭设置" title="关闭设置">${icon("close")}</button></header><div class="settings-form"><div class="settings-scroll settings-form-content"><p class="settings-status" data-backend-state role="status"></p><label class="settings-field">后端地址<input name="baseUrl" type="url" readonly></label></div><div class="settings-feedback"><p data-backend-error role="alert"></p></div><footer class="modal-actions"><button type="button" class="app-button is-primary" data-backend-choose>选择本地后端</button></footer></div></section>`;
  document.body.append(panel);
  const input = panel.querySelector('[name="baseUrl"]');
  const stateLine = panel.querySelector("[data-backend-state]");
  const errorLine = panel.querySelector("[data-backend-error]");
  const dialog = createSettingsModal(panel, panel.querySelector("[data-backend-close]"), {
    host: settingsHost
  });
  const desktopBackend = window.formicandDesktop.backend;
  let current = management.state();
  let busy = false;
  let offline = false;

  const host = (baseUrl) => {
    try {
      return new URL(baseUrl || location.href).host;
      // eslint-disable-next-line no-restricted-syntax -- baseUrl may be a remembered value that no longer parses; the raw string is still shown as the backend address
    } catch {
      return baseUrl;
    }
  };
  const shortId = (backendId) =>
    typeof backendId === "string" && backendId ? backendId.replace(/^backend_/, "").slice(0, 8) : "";
  const describe = (state) => {
    if (state.status === "connected")
      return [host(state.baseUrl), shortId(state.backendId)].filter(Boolean).join(" · ");
    if (state.status === "connecting") return ui("正在连接…");
    if (state.status === "unauthorized") return ui("会话已失效");
    if (state.status === "incompatible") return ui("协议不兼容");
    if (state.status === "unsupported") return ui("缺少目录事件能力");
    if (state.status === "stopped") return ui("已断开");
    return state.error?.message || ui("无法连接");
  };

  /** Another computer is reached by the desktop host: there is nothing to set up here, only to try again. */
  const remote = () => Boolean(remoteComputer());

  function renderBanner() {
    if (current.status === "connected" || current.status === "connecting" || current.status === "idle") {
      if (offline) {
        bannerMessage.textContent = ui("连接中断 · 正在重连");
        bannerAction.hidden = true;
        banner.hidden = false;
        return;
      }
      banner.hidden = true;
      bannerAction.hidden = true;
      return;
    }
    // An ended session or an incompatible backend is the actionable reason the
    // connection is unavailable; do not replace it with the generic notice.
    const unauthorized = current.status === "unauthorized";
    bannerMessage.textContent =
      unauthorized && !remote()
        ? ui("本地会话已失效，未发送草稿已保留")
        : current.error?.message || ui("后端连接不可用");
    bannerAction.textContent = remote() ? ui("重试") : unauthorized ? ui("重新授权") : ui("连接设置");
    bannerAction.dataset.backendBannerAction = remote() || unauthorized ? "authorize" : "settings";
    bannerAction.hidden = false;
    banner.hidden = false;
  }

  function render() {
    current = management.state();
    row.querySelector("[data-backend-status]").textContent = describe(current);
    stateLine.textContent =
      current.error?.message && current.error.message !== describe(current)
        ? `${describe(current)} · ${current.error.message}`
        : describe(current);
    if (!busy) input.value = current.baseUrl || location.origin;
    renderBanner();
  }

  async function run(action) {
    if (busy) return current;
    busy = true;
    errorLine.textContent = "";
    try {
      const next = await action();
      current = next;
      render();
      if (next.status === "connected") {
        dialog.close();
        showToast(ui`已连接 ${remoteComputer()?.name ?? host(next.baseUrl)}`);
        await onReady(next);
      }
      return next;
    } catch (error) {
      errorLine.textContent = error.message;
      render();
      return current;
    } finally {
      busy = false;
    }
  }

  row.querySelector("[data-backend-open]").addEventListener("click", () => {
    if (!dialog.open()) return;
    render();
  });

  bannerAction.addEventListener("click", () => {
    if (bannerAction.dataset.backendBannerAction === "authorize") void run(() => management.authorize());
    else row.querySelector("[data-backend-open]").click();
  });

  panel.querySelector("[data-backend-choose]").addEventListener("click", async () => {
    if (busy) return;
    const choose = panel.querySelector("[data-backend-choose]");
    choose.disabled = true;
    choose.setAttribute("aria-busy", "true");
    busy = true;
    errorLine.textContent = "";
    try {
      await desktopBackend.choose();
    } catch (error) {
      errorLine.textContent = error?.message || ui("无法连接");
    } finally {
      choose.disabled = false;
      choose.removeAttribute("aria-busy");
      busy = false;
    }
  });

  return {
    apply(state) {
      current = state;
      render();
    },
    /** A catalog read failed: say the connection dropped, without changing identity. */
    setOnline(online) {
      offline = !online;
      renderBanner();
    },
    /** Reauthorize from outside the banner, e.g. after a refused action. */
    reauthorize: () => run(() => management.authorize()),
    ready: () => management.state().status === "connected",
    open() {
      if (dialog.open()) render();
    }
  };
}
