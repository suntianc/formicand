import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";
import { createQueenAttachments } from "./queen-attachments.js";
import { agentOffers } from "./personal-agent-client.js";
import { providerLogo } from "./model-provider-display.js";
import { createModelPicker, LEVEL_LABELS } from "./model-picker.js";
import { presetFor } from "./personal-agent-model.js";

/**
 * What the personal Agent's composer adds to typing, as Formicand's own
 * composer has it: files to send with the message (each handed to the Agent
 * as soon as it is picked), and the model and its reasoning effort in
 * Formicand's picker: the effort rail first, the provider's models a page
 * further. Each shows only when the Agent offers it.
 */
export function createPersonalAgentComposer({
  form,
  input,
  pane,
  side,
  client,
  isBusy,
  onChange,
  showToast
}) {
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
      `<button class="model-select" type="button" data-pa-model-select title="${esc(ui("切换模型与推理强度"))}" aria-haspopup="dialog" aria-expanded="false" hidden><span class="model-logo" data-pa-model-logo></span><span class="model-name" data-pa-model-name></span><span class="reasoning-label is-off"><span class="reasoning-name" data-pa-reasoning-name></span></span><span class="model-chevron">${icon("chevron-down")}</span></button>`
    );
  form.insertAdjacentHTML("afterbegin", `<div class="attachment-strip" data-pa-files hidden></div>`);
  form.insertAdjacentHTML(
    "beforeend",
    `<div class="model-menu model-picker pa-model-menu" data-pa-model-menu role="dialog" aria-label="${esc(ui("模型与推理强度"))}" hidden></div>`
  );
  const attach = form.querySelector("[data-pa-attach]");
  const picker = form.querySelector("[data-pa-file-input]");
  const strip = form.querySelector("[data-pa-files]");
  const chip = form.querySelector("[data-pa-model-select]");
  const panel = form.querySelector("[data-pa-model-menu]");
  const menu = createMenu(chip, panel, { toggleOnClick: false, closeOnSelect: false, tabWithin: true });

  let offers = { model: false, list: false, thinking: false };
  /** The saved connection: `{ baseUrl, api, model }`. */
  let model = null;
  /** The model's reasoning: `{ levels, chosen, fallback, thinking }`, null until read or when not offered. */
  let thinking = null;
  /** The provider's models: null until read, then `{ models }` or `{ error }`. */
  let listed = null;
  // A new pairing, a settings change or another opening supersedes earlier answers.
  let revision = 0;
  let switching = false;
  const attachments = createQueenAttachments({
    form,
    input,
    pane,
    side,
    client,
    strip,
    attach,
    picker,
    onChange,
    showToast
  });

  /* ---------------------------------------------------------------- model */

  function paintChip() {
    chip.hidden = !offers.model || !model?.model;
    if (chip.hidden) return;
    chip.querySelector("[data-pa-model-logo]").innerHTML = providerLogo(
      { preset: presetFor(model.baseUrl)?.id },
      16,
      model.model
    );
    chip.querySelector("[data-pa-model-name]").textContent = model.model;
    const level = thinking?.thinking;
    // No reasoning reads as just the model's name, as Formicand's chip does.
    const label = level && level !== "off" ? LEVEL_LABELS[level] || level : "";
    chip.querySelector("[data-pa-reasoning-name]").textContent = label;
    chip.querySelector(".reasoning-label").classList.toggle("is-off", !label);
    chip.setAttribute("aria-label", label ? ui`模型：${model.model} · ${label}` : ui`模型：${model.model}`);
    chip.disabled = switching;
  }

  const modelPicker = createModelPicker({
    panel,
    view: () => {
      const current = model?.model ?? "";
      const others = (listed?.models ?? []).map((entry) => entry.id).filter((id) => id !== current);
      const ids = current ? [current, ...others] : others;
      const preset = { preset: presetFor(model?.baseUrl)?.id };
      return {
        model: current,
        models: ids,
        groups: [
          { models: ids.map((id) => ({ id, mark: providerLogo(preset, 18, id), active: id === current })) }
        ],
        levels: thinking?.levels ?? [],
        chosen: thinking?.chosen ?? null,
        fallback: thinking?.fallback ?? "off",
        notice: "",
        modelsNote:
          offers.list && !listed
            ? ui("正在读取模型列表…")
            : listed?.error || (listed && !listed.models.length ? ui("没有读到模型列表") : "")
      };
    },
    chooseModel: (id) => void choose(id),
    chooseLevel: (level) => void chooseLevel(level)
  });
  // A redraw replaces what had focus inside the picker; it is given back.
  const repaintPicker = (focus = panel.contains(document.activeElement)) => {
    if (!panel.hidden) modelPicker.render({ focus });
  };

  async function readThinking() {
    if (!offers.thinking) return null;
    try {
      return await client.request("/model/thinking");
    } catch (error) {
      console.warn("Queen 的推理强度没读到", error);
      return null;
    }
  }

  async function readList(mine) {
    let answer;
    try {
      answer = await client.request("/model/list", { method: "POST", body: {} });
    } catch (error) {
      answer = { error: error.message };
    }
    if (mine !== revision) return;
    listed = answer;
    if (modelPicker.page === "models") repaintPicker();
  }

  async function loadModel({ picking = false } = {}) {
    const mine = ++revision;
    listed = null;
    switching = false;
    if (!picking) {
      menu.close();
      model = null;
      thinking = null;
      paintChip();
    }
    if (!offers.model) return;
    try {
      const [saved, effort] = await Promise.all([client.request("/model"), readThinking()]);
      if (mine !== revision) return;
      model = saved.model;
      thinking = effort;
      paintChip();
      if (!picking || panel.hidden) return;
      if (!model?.model) {
        menu.close();
        return;
      }
      // Without reasoning levels to set, the picker opens on the models.
      modelPicker.open(thinking ? "effort" : "models");
      if (offers.list) void readList(mine);
    } catch (error) {
      if (mine !== revision) return;
      menu.close(true);
      showToast(error.message);
    }
  }

  function openMenu() {
    if (!panel.hidden) {
      menu.close(true);
      return;
    }
    // Another device can change Queen's connection without reconnecting this window.
    panel.innerHTML = `<p class="picker-note" role="status"><formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner>${esc(ui("正在读取模型列表…"))}</p>`;
    menu.open();
    void loadModel({ picking: true });
  }

  async function choose(id) {
    if (switching || id === model?.model) return;
    const mine = ++revision;
    switching = true;
    paintChip();
    try {
      const saved = await client.request("/model", { method: "PUT", body: { model: id } });
      if (mine !== revision) return;
      model = saved.model;
      if (isBusy()) showToast(ui`这一轮结束后换成 ${id}`, { tone: "success" });
      // Another model takes other levels.
      const effort = await readThinking();
      if (mine === revision) thinking = effort;
    } catch (error) {
      if (mine === revision) showToast(error.message);
    } finally {
      if (mine === revision) {
        switching = false;
        paintChip();
        repaintPicker();
      }
    }
  }

  async function chooseLevel(level) {
    if (switching || !thinking || level === thinking.chosen) return;
    const mine = revision;
    try {
      const effort = await client.request("/model/thinking", { method: "PUT", body: { level } });
      if (mine !== revision) return;
      thinking = effort;
    } catch (error) {
      if (mine !== revision) return;
      showToast(error.message);
    }
    paintChip();
    repaintPicker(true);
  }

  chip.addEventListener("click", openMenu);

  return {
    ...attachments,
    /** Show what this Agent offers; its model is read again. */
    setAgent(agentStatus) {
      offers = {
        model: agentOffers(agentStatus, "model"),
        list: agentOffers(agentStatus, "model-list"),
        thinking: agentOffers(agentStatus, "thinking")
      };
      attachments.setAgent(agentStatus);
      void loadModel();
    },
    /** The model may have changed elsewhere (the settings page). */
    reloadModel() {
      void loadModel();
    },
    close() {
      menu.close();
      attachments.close();
    }
  };
}
