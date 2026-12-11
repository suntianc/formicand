import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";
import { formatArtifactSize } from "../artifacts.js";
import { agentOffers, MAX_UPLOAD_BYTES } from "./personal-agent-client.js";
import { providerLogo } from "./model-provider-display.js";
import { presetFor } from "./personal-agent-model.js";

/** How many files one message carries; equal to the Agent's `MAX_MESSAGE_FILES`. */
const MAX_FILES = 10;

/**
 * What the personal Agent's composer adds to typing, as Formicand's own
 * composer has it: files to send with the message (each handed to the Agent
 * as soon as it is picked), and the model, switched among the ones its
 * provider lists. Both show only when the Agent offers them.
 */
export function createPersonalAgentComposer({ form, input, pane, client, isBusy, onChange, showToast }) {
  form
    .querySelector(".composer-left")
    .insertAdjacentHTML(
      "beforeend",
      `<button class="attach-button" type="button" data-pa-attach title="${esc(ui("添加文件"))}" aria-label="${esc(ui("添加文件"))}" hidden>${icon("plus")}</button><input type="file" multiple hidden data-pa-file-input>`
    );
  form
    .querySelector(".composer-right")
    .insertAdjacentHTML(
      "afterbegin",
      `<button class="model-select" type="button" data-pa-model-select title="${esc(ui("切换模型"))}" aria-haspopup="listbox" aria-expanded="false" hidden><span class="model-logo" data-pa-model-logo></span><span class="model-name" data-pa-model-name></span><span class="model-chevron">${icon("chevron-down")}</span></button>`
    );
  form.insertAdjacentHTML("afterbegin", `<div class="attachment-strip" data-pa-files hidden></div>`);
  form.insertAdjacentHTML(
    "beforeend",
    `<div class="model-menu composer-project-menu pa-model-menu" data-pa-model-menu role="listbox" aria-label="${esc(ui("切换模型"))}" hidden></div>`
  );
  const attach = form.querySelector("[data-pa-attach]");
  const picker = form.querySelector("[data-pa-file-input]");
  const strip = form.querySelector("[data-pa-files]");
  const chip = form.querySelector("[data-pa-model-select]");
  const panel = form.querySelector("[data-pa-model-menu]");
  const menu = createMenu(chip, panel, { toggleOnClick: false, closeOnSelect: false });

  let offers = { files: false, model: false, list: false };
  /** The saved connection: `{ baseUrl, api, model }`. */
  let model = null;
  /** The provider's models: null until read, then `{ models }` or `{ error }`. */
  let listed = null;
  let listing = false;
  let switching = false;
  /** Files picked for the next message: `{ key, name, size, sent, kept, failed }`. */
  let files = [];
  let nextKey = 0;

  /* ---------------------------------------------------------------- model */

  function paintChip() {
    chip.hidden = !offers.model || !model?.model;
    if (chip.hidden) return;
    chip.querySelector("[data-pa-model-logo]").innerHTML = providerLogo(
      { preset: presetFor(model.baseUrl)?.id },
      18,
      model.model
    );
    chip.querySelector("[data-pa-model-name]").textContent = model.model;
    chip.setAttribute("aria-label", ui`模型：${model.model}`);
    chip.disabled = switching;
  }

  async function loadModel() {
    try {
      model = (await client.request("/model")).model;
    } catch (error) {
      model = null;
      showToast(error.message);
    }
    paintChip();
  }

  function option(id, name) {
    const selected = id === model?.model;
    return `<button class="composer-project-option" type="button" role="option" data-pa-model-choice="${esc(id)}" aria-selected="${selected}">${providerLogo({ preset: presetFor(model?.baseUrl)?.id }, 16, id)}<span>${esc(name || id)}</span>${selected ? `<span class="composer-project-check">${icon("check")}</span>` : ""}</button>`;
  }

  function paintMenu() {
    const current = model?.model;
    let markup;
    if (listing) markup = `<p class="pa-model-menu-note" role="status">${esc(ui("正在读取模型列表…"))}</p>`;
    else if (listed?.error) markup = `<p class="pa-model-menu-note" role="alert">${esc(listed.error)}</p>`;
    else if (listed && !listed.models.length)
      markup = `<p class="pa-model-menu-note" role="status">${esc(ui("没有读到模型列表"))}</p>`;
    else markup = "";
    const models = listed?.models ?? [];
    const others = models.filter((entry) => entry.id !== current);
    const shown = current ? [{ id: current, name: models.find((entry) => entry.id === current)?.name }] : [];
    panel.innerHTML =
      [...shown, ...others].map((entry) => option(entry.id, entry.name)).join("") +
      (markup && shown.length ? `<div class="composer-project-divider" role="separator"></div>` : "") +
      markup;
  }

  async function openMenu() {
    if (!panel.hidden) {
      menu.close(true);
      return;
    }
    paintMenu();
    menu.open();
    panel.querySelector('[aria-selected="true"]')?.focus();
    if (listed || listing || !offers.list) return;
    listing = true;
    paintMenu();
    try {
      listed = await client.request("/model/list", { method: "POST", body: {} });
    } catch (error) {
      listed = { error: error.message };
    } finally {
      listing = false;
    }
    if (panel.hidden) return;
    paintMenu();
    panel.querySelector('[aria-selected="true"]')?.focus();
  }

  async function choose(id) {
    menu.close(true);
    if (id === model?.model) return;
    switching = true;
    paintChip();
    try {
      model = (await client.request("/model", { method: "PUT", body: { model: id } })).model;
      if (isBusy()) showToast(ui`这一轮结束后换成 ${id}`, { tone: "success" });
    } catch (error) {
      showToast(error.message);
    } finally {
      switching = false;
      paintChip();
    }
  }

  chip.addEventListener("click", () => void openMenu());
  panel.addEventListener("click", (event) => {
    const choice = event.target.closest("[data-pa-model-choice]");
    if (choice) void choose(choice.dataset.paModelChoice);
  });

  /* ---------------------------------------------------------------- files */

  function paintFiles() {
    strip.hidden = files.length === 0;
    strip.innerHTML = files
      .map((file) => {
        const state = file.kept
          ? formatArtifactSize(file.size)
          : ui`上传中 ${Math.floor((file.sent / Math.max(file.size, 1)) * 100)}%`;
        return `<span class="attachment-chip${file.kept ? "" : " is-uploading"}"><span class="attachment-chip-icon">${icon(file.type?.startsWith("image/") ? "image" : "paperclip")}</span><span class="attachment-name" title="${esc(file.name)}">${esc(file.name)}</span><small>${esc(state)}</small><button type="button" data-pa-file-remove="${file.key}" aria-label="${esc(ui`移除 ${file.name}`)}">${icon("close")}</button></span>`;
      })
      .join("");
    onChange();
  }

  async function addFiles(list) {
    for (const picked of list) {
      if (files.length >= MAX_FILES) {
        showToast(ui`一条消息最多带 ${MAX_FILES} 个文件`);
        break;
      }
      if (picked.size > MAX_UPLOAD_BYTES) {
        showToast(ui`${picked.name} 太大，最多 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
        continue;
      }
      const entry = {
        key: String(++nextKey),
        name: picked.name,
        type: picked.type,
        size: picked.size,
        sent: 0
      };
      files.push(entry);
      paintFiles();
      void client
        .upload(picked, {
          onProgress: (sent) => {
            entry.sent = sent;
            if (files.includes(entry)) paintFiles();
          }
        })
        .then(
          (kept) => {
            entry.kept = kept;
            if (files.includes(entry)) paintFiles();
          },
          (error) => {
            files = files.filter((file) => file !== entry);
            paintFiles();
            showToast(ui`${entry.name} 没有传上去`, { tone: "warn", detail: error.message });
          }
        );
    }
  }

  attach.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    void addFiles([...picker.files]);
    picker.value = "";
  });
  strip.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-pa-file-remove]");
    if (!remove) return;
    files = files.filter((file) => file.key !== remove.dataset.paFileRemove);
    paintFiles();
    input.focus({ preventScroll: true });
  });
  input.addEventListener("paste", (event) => {
    const pasted = [...(event.clipboardData?.files ?? [])];
    if (!offers.files || !pasted.length) return;
    event.preventDefault();
    void addFiles(pasted);
  });
  pane.addEventListener("dragover", (event) => {
    if (!offers.files || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  pane.addEventListener("drop", (event) => {
    if (!offers.files || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    void addFiles([...event.dataTransfer.files]);
  });

  return {
    /** Show what this Agent offers; its model is read again. */
    setAgent(agentStatus) {
      offers = {
        files: agentOffers(agentStatus, "files"),
        model: agentOffers(agentStatus, "model"),
        list: agentOffers(agentStatus, "model-list")
      };
      attach.hidden = !offers.files;
      listed = null;
      if (offers.model) void loadModel();
      else {
        model = null;
        paintChip();
      }
      if (!offers.files && files.length) {
        files = [];
        paintFiles();
      }
    },
    /** The model may have changed elsewhere (the settings page). */
    reloadModel() {
      listed = null;
      if (offers.model) void loadModel();
    },
    /** Files still on their way to the Agent hold the message back. */
    uploading: () => files.some((file) => !file.kept),
    hasFiles: () => files.length > 0,
    /** The files kept on the Agent, for the message being sent. */
    files: () => files.filter((file) => file.kept).map((file) => file.kept),
    /** Drop the files a sent message carried. */
    sent(kept) {
      files = files.filter((file) => !kept.includes(file.kept));
      paintFiles();
    },
    close: () => menu.close()
  };
}
