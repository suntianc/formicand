import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { createVisiblePoll } from "../ui/visible-poll.js";

const POLL_MS = 10_000;
/** A few presses in a row are one change. */
const SAVE_MS = 600;
/** The two kinds of room for work on a computer; `most` is `MAIN_CAPACITY_LIMIT` in src/domain/main-capacity.ts. */
const KINDS = [
  {
    kind: "resident",
    name: "常驻",
    slot: "regular",
    least: 1,
    hint: "同时做几件新活。做完一件接下一件，排满了后来的排队。"
  },
  {
    kind: "continuation",
    name: "接续",
    slot: "continuation",
    least: 0,
    hint: "专门留给反馈和修改，不占常驻。"
  }
];
const MOST = 32;

/**
 * How many jobs each computer takes at once, on its row of the devices page:
 * what is taken and what waits in line, and both numbers to change. They are
 * that computer's own settings, read from and written to its Formicand.
 */
export function createComputerQuotas({ panel, client, showToast }) {
  /** By device id: `{ settings, used, queued }` as it last said, and the numbers being changed. */
  const known = new Map();
  const drafts = new Map();
  /** Goes up with each change by device id, so an answer from before one is dropped. */
  const changes = new Map();
  let expanded = null;
  let listed = [];

  const path = (id) => `/computers/${encodeURIComponent(id)}/api/main-capacity`;
  const holder = (id) => panel.querySelector(`[data-pa-quota="${CSS.escape(id)}"]`);

  function take(id, { settings, running, queued }) {
    known.set(id, {
      settings,
      used: Object.fromEntries(
        KINDS.map(({ kind, slot }) => [kind, running.filter((entry) => entry.kind === slot).length])
      ),
      queued: queued.length
    });
  }

  async function read() {
    await Promise.allSettled(
      listed.map(async (id) => {
        // What is being changed stands until it is saved.
        if (drafts.has(id)) return;
        const before = changes.get(id);
        const overtaken = () => changes.get(id) !== before;
        try {
          const answer = await client.request(path(id));
          if (overtaken()) return;
          take(id, answer);
        } catch (error) {
          if (overtaken()) return;
          console.warn("没能读到这台电脑的名额", error);
          known.delete(id);
        }
        paint(id);
      })
    );
  }
  const poll = createVisiblePoll({
    // Leaving the page ends the reads; painting it again starts them.
    run: () => (panel.querySelector("[data-pa-device]")?.checkVisibility() ? read() : poll.setActive(false)),
    intervalMs: POLL_MS,
    active: false
  });

  function inside(id) {
    const quota = known.get(id);
    if (!quota) return "";
    const numbers = drafts.get(id)?.settings ?? quota.settings;
    const open = expanded === id;
    const counts = KINDS.map(
      ({ kind, name }) => `<span>${esc(ui(name))} <b>${quota.used[kind]} / ${numbers[kind]}</b></span>`
    ).join("");
    const label = esc(ui("调整名额"));
    const edit = open
      ? `<div class="pa-quota-edit" data-view-key="edit">${KINDS.map(({ kind, name, least, hint }) => {
          const value = numbers[kind];
          const step = (by, symbol, text, off) =>
            `<button type="button" data-pa-quota-step="${by}" data-kind="${kind}" aria-label="${esc(text)}"${off ? " disabled" : ""}>${icon(symbol)}</button>`;
          return `<span class="pa-quota-kind" data-view-key="${kind}">${esc(ui(name))}<span class="model-info" role="img" aria-label="${esc(ui(hint))}" title="${esc(ui(hint))}">${icon("info")}</span><span class="ui-stepper" role="group" aria-label="${esc(ui(name))}">${step(-1, "minus", ui("减少"), value <= least)}<output>${value}</output>${step(1, "plus", ui("增加"), value >= MOST)}</span></span>`;
        }).join("")}</div>`
      : "";
    return `<div class="pa-quota-line" data-view-key="line">${counts}${quota.queued ? `<span class="is-queued">${esc(ui("排队"))} <b>${quota.queued}</b></span>` : ""}<button type="button" class="pa-quota-toggle" data-pa-quota-toggle aria-expanded="${open}" aria-label="${label}" title="${label}">${icon("sliders")}</button></div>${edit}`;
  }

  function paint(id) {
    const row = holder(id);
    if (row) reconcileMarkup(row, inside(id));
  }

  function change(id, kind, by) {
    const { least } = KINDS.find((entry) => entry.kind === kind);
    const draft = drafts.get(id) ?? { settings: { ...known.get(id).settings } };
    if (draft.saving) return;
    draft.settings[kind] = Math.min(MOST, Math.max(least, draft.settings[kind] + by));
    clearTimeout(draft.timer);
    draft.timer = setTimeout(() => void save(id, draft), SAVE_MS);
    drafts.set(id, draft);
    changes.set(id, (changes.get(id) ?? 0) + 1);
    paint(id);
  }

  async function save(id, draft) {
    draft.saving = true;
    // The Queen it was changed for may have been left meanwhile.
    const stands = () => drafts.get(id) === draft;
    try {
      const answer = await client.request(path(id), { method: "POST", body: draft.settings });
      if (stands()) take(id, answer);
    } catch (error) {
      // What it was before stands, such as when more is under way than the new number allows.
      if (stands()) showToast(error.message);
    } finally {
      if (stands()) {
        drafts.delete(id);
        paint(id);
      }
    }
  }

  panel.addEventListener("click", (event) => {
    const id = event.target.closest("[data-pa-quota]")?.dataset.paQuota;
    if (!id) return;
    const step = event.target.closest("[data-pa-quota-step]");
    if (step) change(id, step.dataset.kind, Number(step.dataset.paQuotaStep));
    else if (event.target.closest("[data-pa-quota-toggle]")) {
      const before = expanded;
      expanded = expanded === id ? null : id;
      if (before && before !== id) paint(before);
      paint(id);
    }
  });

  return {
    /** The place for a computer's numbers in its row. */
    markup: (id) => `<div class="pa-quota" data-pa-quota="${esc(id)}">${inside(id)}</div>`,
    /** Read the computers whose rows are on the page now, and keep reading while it is seen. */
    watch(ids) {
      listed = ids;
      poll.setActive(false);
      poll.setActive(ids.length > 0);
    },
    /** Another Queen, or none: her computers' numbers and what was being changed there go. */
    reset() {
      poll.setActive(false);
      for (const id of new Set([...listed, ...drafts.keys()])) changes.set(id, (changes.get(id) ?? 0) + 1);
      for (const { timer } of drafts.values()) clearTimeout(timer);
      drafts.clear();
      known.clear();
      listed = [];
      expanded = null;
    }
  };
}
