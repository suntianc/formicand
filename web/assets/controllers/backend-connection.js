import { ui } from "../ui/language.js";
import { remoteComputer } from "../ui/remote-computer.js";

/**
 * The banner of the backend this page works with.
 *
 * It exists because a refused or lost connection is a state a person can act
 * on: reauthorize, or try again. It is not a background diagnostic, so it never
 * reports a command's result — only the connection itself.
 */
export function createBackendConnection({ management, holdsUnsavedText, showToast, onReady }) {
  const banner = document.querySelector("#connection-state");
  banner.classList.add("backend-banner");
  banner.innerHTML = ui`<span data-backend-banner-message></span><button type="button" class="app-button is-secondary" data-backend-banner-action hidden></button>`;
  const bannerMessage = banner.querySelector("[data-backend-banner-message]");
  const bannerAction = banner.querySelector("[data-backend-banner-action]");

  let current = management.state();
  let busy = false;
  let offline = false;
  let recovering = false;

  const host = (baseUrl) => {
    try {
      return new URL(baseUrl || location.href).host;
      // eslint-disable-next-line no-restricted-syntax -- baseUrl may be a remembered value that no longer parses; the raw string is still shown as the backend address
    } catch {
      return baseUrl;
    }
  };
  /** Another computer is reached by the desktop host: there is no session to renew here, only to try again. */
  const remote = () => Boolean(remoteComputer());

  function renderBanner() {
    if (current.status === "connected" || current.status === "connecting" || current.status === "idle") {
      if (offline) {
        bannerMessage.textContent = ui("连接中断 · 正在重连");
        // It reconnects by itself, but only to the backend it knows; asking again also finds a
        // restarted one. A connection still being made is left to finish.
        bannerAction.textContent = ui("重试");
        bannerAction.hidden = current.status !== "connected";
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
    bannerAction.textContent = unauthorized && !remote() ? ui("重新授权") : ui("重试");
    bannerAction.hidden = false;
    banner.hidden = false;
  }

  /**
   * The desktop host starts this computer's backend again when it crashed. This page is then
   * replaced, so it waits while something is being written that only the page holds.
   */
  async function recover() {
    if (recovering || remote() || holdsUnsavedText()) return;
    recovering = true;
    try {
      await window.formicandDesktop.backend.recover();
    } catch (error) {
      console.warn("本机后端没有自动恢复", error);
    } finally {
      recovering = false;
    }
  }

  async function reconnect() {
    if (busy) return;
    busy = true;
    try {
      current = await management.authorize();
      renderBanner();
      if (current.status !== "connected") return;
      showToast(ui`已连接 ${remoteComputer()?.name ?? host(current.baseUrl)}`);
      await onReady(current);
    } catch (error) {
      showToast(error.message);
    } finally {
      busy = false;
    }
  }

  bannerAction.addEventListener("click", () => void reconnect());

  return {
    apply(state) {
      current = state;
      renderBanner();
    },
    /** A catalog read failed: say the connection dropped, without changing identity. */
    setOnline(online) {
      offline = !online;
      if (offline) void recover();
      renderBanner();
    },
    ready: () => management.state().status === "connected"
  };
}
