import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { copyFromButton } from "../ui/copy.js";
import { remoteComputer } from "../ui/remote-computer.js";

function openLabel() {
  switch (document.documentElement.dataset.desktopPlatform) {
    case "darwin":
      return ui("在访达中打开");
    case "win32":
      return ui("在文件资源管理器中打开");
    default:
      return ui("在文件管理器中打开");
  }
}

function directoryError(reason) {
  switch (reason) {
    case "missing":
      return ui("找不到项目目录");
    case "denied":
      return ui("没有权限访问项目目录");
    case "changed":
      return ui("项目目录已变更，请重新打开菜单");
    case "offline":
      return ui("本地服务未连接");
    default:
      return ui("无法打开项目目录");
  }
}

// Each opening owns its own buttons. A late result cannot close a different
// project's menu or reuse its copy feedback.
export function mountProjectDirectory(panel, project, close, reposition) {
  const host = panel.querySelector(".project-directory");
  const path = project.projectDirectory;
  host.hidden = !path || !window.formicandDesktop?.openProjectDirectory || Boolean(remoteComputer());
  host.replaceChildren();
  if (host.hidden) return;
  host.innerHTML = ui`
    <button type="button" role="menuitem" class="project-directory-open">
      ${icon("folder-open")}<span data-menu-label><span role="status"></span>
      <small dir="ltr"><span></span><bdi></bdi></small></span>
    </button>
    <div class="project-directory-actions" hidden>
      <button type="button" role="menuitem" data-copy-path>${icon("copy")}<span data-copy-label>复制路径</span></button>
      <button type="button" role="menuitem" data-retry>${icon("refresh")}重试</button>
    </div>
    <div class="session-menu-separator" role="separator"></div>`;
  const button = host.querySelector(".project-directory-open");
  const status = button.querySelector("[role=status]");
  status.textContent = openLabel();
  button.setAttribute("aria-label", status.textContent);
  button.title = path;
  const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  button.querySelector("small span").textContent = path.slice(0, split);
  button.querySelector("bdi").textContent = path.slice(split);
  const actions = host.querySelector(".project-directory-actions");
  const retry = host.querySelector("[data-retry]");
  host.querySelector("[data-copy-path]").onclick = (event) => copyFromButton(event.currentTarget, path);
  async function open() {
    const target = actions.hidden ? button : retry;
    if (target.getAttribute("aria-busy") === "true") return;
    target.setAttribute("aria-busy", "true");
    let result;
    try {
      result = await window.formicandDesktop.openProjectDirectory(project.projectId, path);
    } catch (error) {
      console.error("Opening the project folder failed", error);
      result = "unavailable";
    } finally {
      target.removeAttribute("aria-busy");
    }
    if (!button.isConnected || panel.hidden) return;
    if (result === "opened") return close();
    status.textContent = directoryError(result);
    button.setAttribute("aria-label", status.textContent);
    button.disabled = true;
    button.querySelector("use").setAttribute("href", "#i-triangle-alert");
    actions.hidden = false;
    retry.hidden = result === "changed";
    reposition();
    (retry.hidden ? host.querySelector("[data-copy-path]") : retry).focus({ preventScroll: true });
  }
  button.onclick = open;
  retry.onclick = open;
}
