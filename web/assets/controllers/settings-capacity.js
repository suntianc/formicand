import { reconcileMarkup } from "../ui/reconcile.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
const CAPACITY_LIMIT = 32;

export function createCapacitySettings({ root, api, showToast, capacityNodes }) {
  const capacity = new Map();
  function usedSlots(view, kind) {
    const running = (view?.running ?? []).filter((entry) => entry.kind === kind).length;
    const queued = (view?.queued ?? []).filter((entry) => entry.kind === kind).length;
    return running + queued;
  }

  function capacityBar(limit, used, tone) {
    const slots = Math.min(Math.max(limit, 1), 8);
    const filled = Math.min(used, slots);
    return Array.from(
      { length: slots },
      (_, index) => `<span class="settings-capacity-seg${index < filled ? ` ${tone}` : ""}"></span>`
    ).join("");
  }

  function capacityRow(kind, quota, used) {
    const resident = kind === "regular";
    const label = resident ? ui("常驻 Main") : ui("接续 Main");
    const minimum = resident ? 1 : 0;
    return `<div class="node-capacity-row" data-capacity-kind="${kind}">
      <span class="node-capacity-label">${label}</span>
      <span class="settings-row-spacer"></span>
      <span class="settings-capacity-bar" data-capacity-bar="${kind}" aria-hidden="true">${capacityBar(quota, used, "is-ok")}</span>
      <span class="node-capacity-used" data-capacity-used="${kind}">${used} / ${quota}</span>
      <span class="settings-stepper">
        <button type="button" data-capacity-step="-1" aria-label="${esc(`减少${label}`)}"${quota <= minimum ? " disabled" : ""}>
          ${icon("minus")}
        </button>
        <span class="settings-stepper-value" data-capacity-value="${kind}" role="status">${quota}</span>
        <button type="button" data-capacity-step="1" aria-label="${esc(`增加${label}`)}"${quota >= CAPACITY_LIMIT ? " disabled" : ""}>
          ${icon("plus")}
        </button>
      </span>
    </div>`;
  }

  function capacityControls(state) {
    return `${capacityRow("regular", state.draft.resident, usedSlots(state.view, "regular"))}
      ${capacityRow("continuation", state.draft.continuation, usedSlots(state.view, "continuation"))}
      <div class="settings-error" role="alert" data-capacity-error${state.error ? "" : " hidden"}>${
        state.error ? esc(state.error) : ""
      }</div>
      <div class="node-capacity-actions" data-capacity-actions${state.dirty ? "" : " hidden"}>
        <button type="button" class="settings-text-button" data-capacity-reset${state.saving ? " disabled" : ""}>${ui("还原")}</button>
        <button type="button" class="settings-primary-button" data-capacity-save${state.saving ? " disabled" : ""}>${ui("保存")}</button>
      </div>`;
  }

  function capacityBlock(node) {
    const state = capacity.get(node.origin);
    return `<div class="node-capacity" data-capacity-node="${esc(node.origin)}"${state?.draft ? "" : " hidden"}>${state?.draft ? capacityControls(state) : ""}</div>`;
  }

  function renderCapacity(node) {
    const block = root.querySelector(`[data-capacity-node="${CSS.escape(node.origin)}"]`);
    const state = capacity.get(node.origin);
    if (block && state?.draft) {
      block.hidden = false;
      reconcileMarkup(block, capacityControls(state));
    }
  }

  async function refreshCapacity() {
    const targets = capacityNodes();
    if (!targets.length) return;
    // The connected node answers for every group until per-node clients exist;
    // #09 addresses each node's own service.
    try {
      const view = await api("/api/main-capacity");
      for (const node of targets) {
        const state = capacity.get(node.origin) ?? {};
        state.view = view;
        state.saved = {
          resident: view.settings?.resident ?? 1,
          continuation: view.settings?.continuation ?? 0
        };
        // A read that lands after a person changed the numbers must not undo it.
        if (!state.dirty) state.draft = { ...state.saved };
        state.draft ??= { ...state.saved };
        delete state.error;
        capacity.set(node.origin, state);
      }
    } catch (error) {
      for (const node of targets) {
        const state = capacity.get(node.origin) ?? {};
        state.error = error?.message || ui("无法读取运行名额");
        state.saved ??= { resident: 1, continuation: 0 };
        state.draft ??= { ...state.saved };
        capacity.set(node.origin, state);
      }
    }
    for (const node of targets) renderCapacity(node);
  }

  async function saveCapacity(node) {
    const state = capacity.get(node.origin);
    if (!state?.draft || state.saving) return;
    const submitted = state.draft;
    state.saving = true;
    delete state.error;
    renderCapacity(node);
    try {
      const view = await api("/api/main-capacity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(submitted)
      });
      state.view = view;
      state.saved = {
        resident: view.settings?.resident ?? submitted.resident,
        continuation: view.settings?.continuation ?? submitted.continuation
      };
      // A step taken while the save was in flight belongs to the next draft.
      if (state.draft === submitted) state.draft = { ...state.saved };
      state.dirty =
        state.draft.resident !== state.saved.resident ||
        state.draft.continuation !== state.saved.continuation;
      showToast(ui`${node.name} 的运行名额已保存`);
    } catch (failure) {
      state.error = failure?.message || ui("保存未完成，请稍后重试");
      showToast(state.error);
    } finally {
      state.saving = false;
      renderCapacity(node);
      if (document.activeElement === document.body) {
        const group = root.querySelector(`[data-capacity-node="${CSS.escape(node.origin)}"]`);
        group?.querySelector(state.dirty ? "[data-capacity-save]" : "[data-capacity-step]:enabled")?.focus();
      }
    }
  }

  function stepCapacity(node, kind, delta) {
    const state = capacity.get(node.origin);
    if (!state?.draft) return;
    const key = kind === "regular" ? "resident" : "continuation";
    const minimum = key === "resident" ? 1 : 0;
    const value = Math.min(CAPACITY_LIMIT, Math.max(minimum, state.draft[key] + delta));
    state.draft = { ...state.draft, [key]: value };
    state.dirty = true;
    delete state.error;
    renderCapacity(node);
  }

  function resetCapacity(node) {
    const state = capacity.get(node.origin);
    if (!state?.saved) return;
    state.draft = { ...state.saved };
    state.dirty = false;
    delete state.error;
    const group = root.querySelector(`[data-capacity-node="${CSS.escape(node.origin)}"]`);
    if (group) {
      renderCapacity(node);
      root
        .querySelector(`[data-capacity-node="${CSS.escape(node.origin)}"] [data-capacity-step]:enabled`)
        ?.focus();
    }
  }

  root.querySelector("#settings-node-cards").addEventListener("click", (event) => {
    const group = event.target.closest("[data-capacity-node]");
    if (!group) return;
    const node = capacityNodes().find((entry) => entry.origin === group.dataset.capacityNode);
    if (!node) return;
    if (event.target.closest("[data-capacity-save]")) void saveCapacity(node);
    else if (event.target.closest("[data-capacity-reset]")) resetCapacity(node);
    else {
      const step = event.target.closest("[data-capacity-step]");
      const row = event.target.closest("[data-capacity-kind]");
      if (step && row) stepCapacity(node, row.dataset.capacityKind, Number(step.dataset.capacityStep));
    }
  });
  return { capacityBlock, refreshCapacity };
}
