import { installBrowserHandoff } from "./browser-handoff.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";

/** The desktop host reaches windows once the system grants its permissions; settings show only those.
 * A browser connected to another host reads them without being able to request them. */
export function installComputerUse({ api, getSelectedTaskId, isSelectedTaskRunning, showToast }) {
  const handedTabs = installBrowserHandoff({ api, getSelectedTaskId, isSelectedTaskRunning, showToast });
  const settings = document.querySelector("#settings-entry");
  const section = document.createElement("details");
  section.className = "computer-setting";
  section.hidden = true;
  section.setAttribute("aria-label", ui("窗口访问"));
  section.innerHTML = ui`<summary class="profile-setting"><span class="settings-row-copy"><span class="settings-row-icon">${icon("layout")}</span><span><strong>窗口访问</strong><small data-computer-state role="status"></small></span></span><span class="settings-row-action">设置${icon("chevron-right")}</span></summary><div class="computer-setting-content">
    <div class="computer-permission-actions">
      <button class="app-button is-secondary" type="button" data-computer-permission="screenRecording">开启屏幕录制</button>
      <button class="app-button is-secondary" type="button" data-computer-permission="accessibility">开启辅助功能</button>
      <button class="app-button is-secondary" data-computer-share type="button" hidden>选择共享应用或窗口</button>
    </div>
    <p data-computer-shared hidden></p>
    <p data-computer-error role="alert" hidden></p></div>`;
  document.querySelector("#profile-settings-tools").append(section);
  const $ = (selector) => section.querySelector(selector);
  const native = window.formicandDesktop?.computerUse;
  let permissions,
    generation = 0,
    permissionRequest = 0,
    timer,
    picking = false,
    polling = false;
  const pendingPermissions = new Set();

  function error(message = "") {
    $("[data-computer-error]").textContent = message;
    $("[data-computer-error]").hidden = !message;
    if (message) section.open = true;
  }
  function permissionGranted(permission) {
    return (
      permissions?.available === true &&
      permissions[permission] === true &&
      (permission !== "accessibility" || permissions.postEventAccess !== false)
    );
  }
  function permissionsReady() {
    return permissionGranted("screenRecording") && permissionGranted("accessibility");
  }
  function paint() {
    // A host whose system asks for no permissions (Windows) has nothing to show here.
    section.hidden = !permissions || permissions.requestablePermissions?.length === 0;
    if (section.hidden) return;
    for (const button of section.querySelectorAll("[data-computer-permission]")) {
      const permission = button.dataset.computerPermission;
      button.hidden = !native || permissions.requestablePermissions?.includes(permission) === false;
      const label =
        permission === "screenRecording"
          ? { enabled: ui("屏幕录制已开启"), pending: ui("正在申请屏幕录制…"), idle: ui("开启屏幕录制") }
          : { enabled: ui("辅助功能已开启"), pending: ui("正在申请辅助功能…"), idle: ui("开启辅助功能") };
      const granted = permissionGranted(permission);
      const pending = pendingPermissions.has(permission);
      button.disabled = button.hidden || granted || pending;
      button.textContent = granted ? label.enabled : pending ? label.pending : label.idle;
      button.setAttribute("aria-busy", String(pending));
    }
    const hostReason = () => (permissions.reason ? ui(permissions.reason) : undefined);
    $("[data-computer-state]").textContent = !permissions.available
      ? (hostReason() ?? (native ? ui("当前电脑操作不可用") : ui("执行主机窗口访问不可用")))
      : !permissionsReady()
        ? native
          ? ui("请先开启屏幕录制和辅助功能")
          : ui("请在执行主机的桌面版开启屏幕录制和辅助功能")
        : permissions.controlAvailable === false
          ? (hostReason() ?? ui("桌面暂不可操作"))
          : ui("已开启");
    const shareButton = $("[data-computer-share]");
    shareButton.hidden = !native || !permissions.sharingPickerAvailable || !permissionsReady();
    shareButton.disabled = shareButton.hidden || picking;
    const shared = $("[data-computer-shared]");
    shared.hidden = shareButton.hidden || !permissions.sharedTargetCount;
    shared.textContent = shared.hidden ? "" : `${ui("已共享目标数")}: ${permissions.sharedTargetCount}`;
  }
  // Permissions change in System Settings, so poll only while they are still missing and settings are open.
  function needsPolling() {
    return !section.hidden && !settings.hidden && !permissionsReady();
  }
  function beginPolling() {
    if (timer || !needsPolling()) return;
    timer = setInterval(() => {
      if (polling) return;
      if (!needsPolling()) {
        clearInterval(timer);
        timer = undefined;
        return;
      }
      polling = true;
      const version = generation;
      void refreshPermissions()
        // eslint-disable-next-line no-restricted-syntax -- a failed 1s poll paints the panel's connection notice below and the next tick retries
        .catch(() => {
          if (version === generation) error(ui("连接中断，无法读取执行主机权限"));
        })
        .finally(() => {
          polling = false;
        });
    }, 1_000);
  }
  async function refreshPermissions() {
    const version = generation;
    const request = ++permissionRequest;
    const status = native ? await native({ operation: "status" }) : await api("/api/computer/status");
    if (version !== generation || request !== permissionRequest) return;
    permissions = status;
    paint();
  }
  async function refresh() {
    const version = generation;
    try {
      await refreshPermissions();
      if (version === generation) error();
      beginPolling();
      // eslint-disable-next-line no-restricted-syntax -- the host may still be starting when the panel opens; the error state is painted and the next open retries the read
    } catch {
      if (version === generation) error(ui("连接中断，无法读取执行主机权限"));
    }
  }
  async function requestPermission(permission) {
    if (!native || pendingPermissions.has(permission) || permissionGranted(permission)) return;
    const version = generation;
    pendingPermissions.add(permission);
    error();
    paint();
    try {
      const result = await native({ operation: "permissions", permission });
      if (version !== generation || result?.cancelled) return;
      await refreshPermissions();
    } catch (reason) {
      if (version === generation) error(reason.message);
    } finally {
      pendingPermissions.delete(permission);
      paint();
      beginPolling();
    }
  }
  $("[data-computer-share]").addEventListener("click", async () => {
    if (!native || picking) return;
    picking = true;
    error();
    paint();
    try {
      await native({ operation: "share" });
      await refreshPermissions();
    } catch (reason) {
      error(reason.message);
    } finally {
      picking = false;
      paint();
    }
  });
  for (const button of section.querySelectorAll("[data-computer-permission]"))
    button.addEventListener("click", () => void requestPermission(button.dataset.computerPermission));
  document.querySelector("#user-menu-button").addEventListener("click", () => void refresh());
  const refreshOnReturn = () => {
    if (!document.hidden && !section.hidden && !settings.hidden) void refresh();
  };
  window.addEventListener("focus", refreshOnReturn);
  document.addEventListener("visibilitychange", refreshOnReturn);
  window.addEventListener("pagehide", () => {
    generation++;
    if (timer) clearInterval(timer);
  });
  paint();
  void refresh();
  return {
    refresh,
    reset() {
      handedTabs?.reset();
      generation++;
      permissions = undefined;
      pendingPermissions.clear();
      if (timer) clearInterval(timer);
      timer = undefined;
      error();
      paint();
    },
    syncTask() {
      handedTabs?.syncTask();
    }
  };
}
