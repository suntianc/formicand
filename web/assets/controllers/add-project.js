import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";
import { escapeHtml as esc } from "../ui/html.js";

function operationId() {
  const random = globalThis.crypto?.randomUUID?.();
  return `clone:${random ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

/** The folder git creates under a chosen parent, named after the repository. */
function repositoryName(remoteUrl) {
  const trimmed = remoteUrl.trim().replace(/[\\/]+$/, "");
  const last =
    trimmed
      .split(/[\\/:]/)
      .filter(Boolean)
      .at(-1) || "";
  return last.replace(/\.git$/i, "");
}

function joinPath(parent, name) {
  if (!name) return parent;
  const separator = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return `${parent.replace(/[\\/]+$/, "")}${separator}${name}`;
}

function folderName(value) {
  const path = value.trim();
  const local = path.startsWith("/") ? path : path.replace(/^[a-z]:/i, "").replaceAll("\\", "/");
  const parts = [];
  for (const part of local.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.at(-1)?.trim() || "";
}

/**
 * Add a project from a local folder or a Git clone.
 *
 * The dialog keeps its inputs across a failed attempt. A created folder is
 * handed to `onCreated`; the caller refreshes the catalog so the sidebar shows
 * the project. A clone runs in the background: once git has started, the
 * dialog closes and hands it to `onCloneStarted`, whose list follows it.
 */
export function createAddProjectController({
  api,
  command,
  showToast = () => {},
  onCreated = () => {},
  onListed = () => {},
  onCloneStarted = () => {}
}) {
  let panel,
    dialog,
    restore,
    suggestedName = "",
    epoch = 0,
    source = "local",
    busy = false;
  const markup = ui`<section class="add-project-dialog" role="dialog" aria-modal="true" aria-labelledby="add-project-title">
    <div class="add-project-head"><span class="dialog-mark">${icon("folder")}</span><h2 id="add-project-title">添加项目</h2><button class="add-project-close" type="button" aria-label="关闭">${icon("close")}</button></div>
    <div class="add-project-sources" role="tablist" aria-label="添加方式">
      <button class="add-project-source" type="button" role="tab" id="add-project-tab-local" data-add-project-source="local" aria-controls="add-project-panel-local">${icon("folder-open")}<span>本地目录</span></button>
      <button class="add-project-source" type="button" role="tab" id="add-project-tab-git" data-add-project-source="git" aria-controls="add-project-panel-git">${icon("git-branch")}<span>Git 地址</span></button>
    </div>
    <form id="add-project-form" novalidate>
      <div class="add-project-panel" id="add-project-panel-local" role="tabpanel" aria-labelledby="add-project-tab-local" data-add-project-panel="local">
        <div class="add-project-field"><label class="add-project-label" for="add-project-name">项目名称</label><div class="add-project-input-row"><input class="add-project-input" id="add-project-name" required maxlength="120" placeholder="默认使用文件夹名称" autocomplete="off"></div></div>
        <div class="add-project-field"><label class="add-project-label" for="add-project-directory">工作文件夹</label><div class="add-project-input-row"><input class="add-project-input" id="add-project-directory" autocomplete="off"><button class="add-project-pick" data-local-only id="add-project-directory-choose" type="button" aria-label="选择文件夹" title="选择文件夹">${icon("folder-open")}</button></div></div>
      </div>
      <div class="add-project-panel" id="add-project-panel-git" role="tabpanel" aria-labelledby="add-project-tab-git" data-add-project-panel="git" hidden>
        <div class="add-project-field"><label class="add-project-label" for="add-project-remote">仓库地址</label><div class="add-project-input-row">${icon("git-branch")}<input class="add-project-input" id="add-project-remote" autocomplete="off" spellcheck="false"></div></div>
        <div class="add-project-field"><label class="add-project-label" for="add-project-destination">克隆到</label><div class="add-project-input-row">${icon("folder")}<input class="add-project-input" id="add-project-destination" autocomplete="off" spellcheck="false"><button class="add-project-pick" data-local-only id="add-project-destination-choose" type="button" aria-label="选择文件夹" title="选择文件夹">${icon("folder-open")}</button></div></div>
        <details class="add-project-branch"><summary>${icon("git-branch")}<span>分支</span>${icon("chevron-down")}</summary><input class="add-project-input" id="add-project-branch" aria-label="分支" autocomplete="off" placeholder="默认分支" spellcheck="false"></details>
      </div>
      <p class="add-project-state" id="add-project-state" role="status" hidden></p>
      <div class="add-project-footer"><button class="add-project-button" id="add-project-cancel" type="button">取消</button><button class="add-project-button is-primary" id="add-project-submit" type="submit">添加项目</button></div>
    </form>
  </section>`;

  const $ = (selector) => panel.querySelector(selector);
  const nameInput = () => $("#add-project-name");
  const directoryInput = () => $("#add-project-directory");
  const remoteInput = () => $("#add-project-remote");
  const destinationInput = () => $("#add-project-destination");
  const branchInput = () => $("#add-project-branch");
  const submitButton = () => $("#add-project-submit");
  const stateRow = () => $("#add-project-state");

  function hideState() {
    if (restore) {
      restore = undefined;
      if (source === "local") submitButton().textContent = ui("添加项目");
    }
    const row = stateRow();
    row.hidden = true;
    row.textContent = "";
    row.removeAttribute("role");
  }

  function showState(kind, message) {
    const row = stateRow();
    row.hidden = false;
    row.className = `add-project-state is-${kind}`;
    row.setAttribute("role", kind === "error" ? "alert" : "status");
    row.innerHTML = `${icon("circle-alert")}<span>${esc(message)}</span>`;
  }

  function setSource(next) {
    if (busy) return;
    source = next;
    for (const button of panel.querySelectorAll("[data-add-project-source]")) {
      const selected = button.dataset.addProjectSource === next;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      button.classList.toggle("is-selected", selected);
    }
    for (const view of panel.querySelectorAll("[data-add-project-panel]"))
      view.hidden = view.dataset.addProjectPanel !== next;
    submitButton().textContent = next === "git" ? ui("克隆并添加") : ui("添加项目");
    hideState();
  }

  function setBusy(next) {
    busy = next;
    $("section.add-project-dialog").setAttribute("aria-busy", next ? "true" : "false");
    for (const control of panel.querySelectorAll("input, button")) control.disabled = next;
  }

  function resetForm() {
    for (const input of panel.querySelectorAll("input")) input.value = "";
    suggestedName = "";
    $(".add-project-branch").open = false;
    hideState();
    setSource("local");
  }

  function updateProjectName() {
    const input = nameInput();
    if (input.value.trim() && input.value !== suggestedName) return;
    suggestedName = folderName(directoryInput().value);
    input.value = suggestedName;
  }

  function directoryChanged() {
    hideState();
    updateProjectName();
  }

  async function pickFolder(input, { forClone = false } = {}) {
    const openedAt = epoch;
    const button = forClone ? $("#add-project-destination-choose") : $("#add-project-directory-choose");
    button.disabled = true;
    try {
      const selected = await window.formicandDesktop.chooseProject();
      if (!selected || panel.hidden || openedAt !== epoch) return;
      const name = forClone ? repositoryName(remoteInput().value) : "";
      input.value = name ? joinPath(selected, name) : selected;
      if (!forClone) directoryChanged();
    } catch (failure) {
      if (openedAt === epoch) showState("error", failure.message);
    } finally {
      if (!panel.hidden && openedAt === epoch) button.disabled = false;
    }
  }

  function complete(project) {
    setBusy(false);
    resetForm();
    dialog.close();
    // A catalog refresh failure leaves the project on the backend; report it
    // instead of dropping the person back to the sidebar without knowing.
    void Promise.resolve()
      .then(() => onCreated(project))
      .catch((error) => showToast(error.message));
  }

  async function startClone() {
    const remoteUrl = remoteInput().value.trim();
    const destination = destinationInput().value.trim();
    const branch = branchInput().value.trim();
    if (!remoteUrl || !destination) {
      showState("error", ui("请填写仓库地址和克隆位置"));
      return;
    }
    setBusy(true);
    const runEpoch = epoch;
    let clone;
    try {
      ({ clone } = await api("/api/project-clones", {
        method: "POST",
        json: {
          remoteUrl,
          destination,
          ...(branch ? { branch } : {}),
          operationId: operationId()
        }
      }));
    } catch (failure) {
      if (runEpoch !== epoch) return;
      setBusy(false);
      showState("error", failure.message);
      return;
    }
    // The clone runs on in the project list, also when the dialog was closed meanwhile.
    void Promise.resolve()
      .then(() => onCloneStarted(clone))
      .catch((error) => showToast(error.message));
    if (runEpoch !== epoch) return;
    setBusy(false);
    resetForm();
    dialog.close();
  }

  async function createLocalProject() {
    const projectDirectory = directoryInput().value.trim();
    if (!projectDirectory) {
      showState("error", ui("请选择工作文件夹"));
      directoryInput().focus();
      return;
    }
    updateProjectName();
    const projectName = nameInput().value.trim();
    if (!projectName) {
      showState("error", ui("请填写项目名称"));
      nameInput().focus();
      return;
    }
    const runEpoch = epoch;
    setBusy(true);
    try {
      const result = await command("/api/projects", {
        method: "POST",
        body: {
          projectName,
          projectDirectory,
          ...(restore?.directory === projectDirectory ? { restoreProjectId: restore.projectId } : {})
        }
      });
      // The dialog was closed or opened again meanwhile: the project is added,
      // but what the person is doing now stays as it is.
      if (runEpoch !== epoch) {
        void Promise.resolve()
          .then(() => onListed(result.project))
          .catch((error) => showToast(error.message));
        return;
      }
      complete(result.project);
    } catch (failure) {
      if (runEpoch !== epoch) return;
      setBusy(false);
      hideState();
      const original = failure.details?.restoreProject;
      if (failure.code === "project_directory_conflict" && original?.projectId && original.projectName) {
        restore = { directory: projectDirectory, projectId: original.projectId };
        submitButton().textContent = ui("恢复原项目");
        showState("error", ui`此文件夹已绑定「${original.projectName}」。恢复后将沿用原项目的台账。`);
        return;
      }
      showState("error", failure.message);
    }
  }

  function ensureDialog() {
    if (panel) return;
    panel = document.createElement("div");
    panel.id = "add-project-modal";
    panel.className = "modal-backdrop app-dialog-backdrop add-project-backdrop";
    panel.hidden = true;
    panel.innerHTML = markup;
    document.body.appendChild(panel);
    const closeButton = panel.querySelector(".add-project-close");
    dialog = createModal(panel, closeButton, {
      onClose: () => {
        epoch++;
        busy = false;
        hideState();
      }
    });
    for (const button of panel.querySelectorAll("[data-add-project-source]"))
      button.addEventListener("click", () => setSource(button.dataset.addProjectSource));
    panel.querySelector(".add-project-sources").addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      setSource(source === "local" ? "git" : "local");
      panel.querySelector(`[data-add-project-source="${source}"]`).focus();
    });
    $("#add-project-cancel").addEventListener("click", () => dialog.close());
    nameInput().addEventListener("input", () => {
      suggestedName = "";
      if (!restore) hideState();
    });
    directoryInput().addEventListener("input", directoryChanged);
    $("#add-project-directory-choose").addEventListener("click", () => void pickFolder(directoryInput()));
    $("#add-project-destination-choose").addEventListener(
      "click",
      () => void pickFolder(destinationInput(), { forClone: true })
    );
    $("#add-project-form").addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy) return;
      if (source === "git") void startClone();
      else void createLocalProject();
    });
  }

  return {
    open() {
      ensureDialog();
      epoch++;
      setBusy(false);
      $(".add-project-branch").open = Boolean(branchInput().value.trim());
      const useGit = source === "git" && Boolean(remoteInput().value.trim());
      setSource(useGit ? "git" : "local");
      dialog.open();
      (useGit ? remoteInput() : nameInput()).focus();
    },
    close: () => dialog?.close()
  };
}
