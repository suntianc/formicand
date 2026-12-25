import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { placePopover } from "../ui/popover-place.js";
import { bindEffortRail, nearestLevel } from "./model-picker.js";
import { findModel, modelEffort } from "./model-sources.js";
import { createModelResults } from "./model-results.js";
import {
  effortContent,
  groupName,
  inheritRow,
  levelLabel,
  programState,
  quotaRows,
  RECENT,
  sourceRows
} from "./model-popover-view.js";

/**
 * One dialog for a composer or a settings field. The owner supplies sources, the current
 * selection and (optionally) the effective inherited model. It applies each pick synchronously
 * to its own draft. Browsing a source or moving focus never changes that draft.
 */
export function createModelPopover({ id, view, choose, recent, programs, onClose }) {
  const panel = document.createElement("div");
  panel.className = "model-popover";
  panel.id = id;
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", ui("模型与推理强度"));
  panel.innerHTML = `
    <div class="model-search">${icon("search")}<input type="search" aria-controls="${id}-results" aria-label="${ui("搜索模型")}" placeholder="${ui("搜索模型")}" autocomplete="off" spellcheck="false"><button type="button" aria-label="${ui("清除搜索")}" hidden>${icon("close")}</button></div>
    <div class="model-inheritance" hidden></div>
    <div class="model-columns">
      <div class="model-sources" role="listbox" aria-label="${ui("模型来源")}"></div>
      <div class="model-candidates">
        <div class="model-quotas" role="region" aria-label="${ui("额度")}" hidden></div>
        <div class="model-results" id="${id}-results" role="listbox" aria-label="${ui("选择模型")}" tabindex="0"><div></div></div>
        <div class="model-empty" role="status" hidden></div>
      </div>
    </div>
    <div class="model-effort" hidden></div>
    <span class="sr-only" role="status" data-model-announcement></span>`;
  document.body.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  const search = $(".model-search input");
  const clear = $(".model-search button");
  const inheritance = $(".model-inheritance");
  const sidebar = $(".model-sources");
  const quotas = $(".model-quotas");
  const list = $(".model-results");
  const results = createModelResults(list, pick);
  const empty = $(".model-empty");
  const effort = $(".model-effort");
  const announcement = $("[data-model-announcement]");
  let trigger;
  let placement;
  let key;
  let page;
  let active;
  let levels;
  let level;
  let query = "";
  let searchFrame;
  let positionFrame;
  let closeEvents;

  function currentSource() {
    return page.sources.find((source) => source.key === key);
  }
  function railLevels(entry) {
    if (page.effort === false) return [];
    return (entry?.levels ?? []).filter((value) => page.allowOff || value !== "off");
  }
  function quotaFocus() {
    if (!quotas.hidden) quotas.tabIndex = quotas.scrollHeight > quotas.clientHeight ? 0 : -1;
  }
  function position() {
    if (panel.hidden) return;
    if (!trigger.getClientRects().length) return close(false);
    placePopover(panel, trigger, window.innerHeight, { gap: 15, ...placement });
  }
  function schedulePosition(event) {
    if (positionFrame || panel.hidden || (event?.type === "scroll" && panel.contains(event.target))) return;
    positionFrame = requestAnimationFrame(() => {
      positionFrame = undefined;
      position();
      quotaFocus();
      results.reveal();
    });
  }
  const resize = new ResizeObserver(() => schedulePosition());

  function updateResults(reset, reposition = false) {
    sidebar.hidden = !!query;
    clear.hidden = !search.value;
    const source = currentSource();
    const searching = !!query;
    const history = key === RECENT && page.sources.length > 0;
    const unavailable = !searching && source?.program && source.status !== "ready";
    let rows = [];
    if (searching) {
      let previous;
      for (const item of page.sources) {
        for (const entry of item.models) {
          if (!entry.terms.includes(query)) continue;
          const group = groupName(item);
          rows.push({ entry, heading: previous === group ? "" : group });
          previous = group;
        }
      }
    } else if (history) {
      rows = recent.list(page.sources, { allowOff: page.allowOff });
      if (page.effort === false) rows = rows.map(({ entry }) => ({ entry }));
    } else if (source) rows = source.models.map((entry) => ({ entry }));
    const model = active?.source.key === key ? active : source?.models[0];
    const usage =
      !searching && !unavailable && source?.program ? quotaRows(source.limits, model?.quotaGroup) : "";
    quotas.hidden = !usage;
    reconcileMarkup(quotas, usage);
    list.setAttribute("aria-busy", String(!!source?.refreshing && !searching));
    empty.hidden = !!rows.length;
    let message = "";
    if (!rows.length) {
      if (searching) message = esc(ui("没有匹配的模型"));
      else if (history) message = esc(ui("还没有最近用过的模型"));
      else if (unavailable) message = programState(source);
      else if (source?.emptyMessage) message = esc(source.emptyMessage);
      else if (page.loading)
        message = `<formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner>${ui("正在读取模型列表…")}`;
      else if (page.retry)
        message = `${ui("模型列表读取失败")}<button type="button" data-model-retry>${ui("重试")}</button>`;
      else message = esc(ui("没有可用模型"));
    }
    reconcileMarkup(empty, message);
    const hidden = !!unavailable || levels.length <= 1;
    const resized = effort.hidden !== hidden;
    effort.hidden = hidden;
    if (resized || reposition) position();
    quotaFocus();
    results.update(rows, {
      reset,
      searching,
      current: active,
      selected: page.inherit?.selected ? undefined : active,
      defaultModel: page.defaultModel,
      showSource: searching || history
    });
  }

  function render({ open = false, reset = false, remember = false } = {}) {
    if (panel.hidden) return;
    const focused = panel.contains(document.activeElement);
    const awaitingCatalog = !page?.sources.length;
    const previous = active;
    page = view();
    panel.setAttribute("aria-label", page.effort === false ? ui("选择模型") : ui("模型与推理强度"));
    const { sources, inherit, selection } = page;
    const selected = inherit?.selected ? inherit : selection;
    active = findModel(sources, selected);
    if (open || awaitingCatalog || (key !== RECENT && !currentSource())) {
      key =
        active?.source.key ??
        sources.find((source) => source.program && selected.profileId?.startsWith(source.key + "#"))?.key ??
        sources.find((source) => !source.program)?.key ??
        sources.find((source) => source.models.length)?.key ??
        sources[0]?.key ??
        RECENT;
      reset = true;
    }
    if (!previous && active?.source.key === key && !query) reset = true;
    const wasInherited = !inheritance.hidden;
    inheritance.hidden = !inherit;
    reconcileMarkup(inheritance, inherit ? inheritRow(inherit, sources) : "");
    reconcileMarkup(sidebar, sourceRows(sources, key));
    const chosen = selection.thinkingLevel;
    level =
      page.effort === false
        ? null
        : modelEffort(active, chosen ?? (inherit?.selected ? inherit.thinkingLevel : selection.fallback));
    if (remember && active) {
      const explicitOff = page.allowOff && chosen === "off";
      recent.remember(active, level === "off" && !explicitOff ? null : level);
      if (key === RECENT && !query) reset = true;
    }
    levels = railLevels(active);
    if (!$(".effort-rail.is-dragging"))
      reconcileMarkup(effort, levels.length > 1 ? effortContent(levels, level, chosen) : "");
    updateResults(reset, open || wasInherited !== !!inherit);
    if (reset && !sidebar.hidden)
      sidebar.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    if (focused && (!panel.contains(document.activeElement) || document.activeElement.closest("[hidden]")))
      search.focus({ preventScroll: true });
  }

  function apply(entry, thinkingLevel, { inherited = false, levelOnly = false } = {}) {
    choose({ entry, thinkingLevel, inherited, levelOnly });
    // An unprofiled environment connection is still a deliberate choice when
    // picked directly. The inheritance row itself never creates a recent item.
    render({ open: inherited && !levelOnly, remember: !inherited && !page.rememberOnSave });
    announcement.textContent = [active?.name, active?.source.name, level && levelLabel(level)]
      .filter(Boolean)
      .join(" · ");
  }

  function pick({ entry, level }) {
    const stops = railLevels(entry);
    if (level && !stops.includes(level)) return;
    if (level === undefined && !page.selection.inheritsEffort) level = page.selection.thinkingLevel;
    apply(entry, level && stops.length > 1 ? nearestLevel(level, stops) : null);
  }

  function setLevel(value) {
    if (panel.hidden || !active) return;
    apply(active, value, { inherited: !!page.inherit?.selected, levelOnly: true });
  }
  bindEffortRail(panel, { levels: () => levels, levelLabel, chooseLevel: setLevel });

  function selectSource(button) {
    if (!button) return;
    key = button.dataset.source;
    render({ reset: true });
    button.focus({ preventScroll: true });
  }

  function flushSearch() {
    cancelAnimationFrame(searchFrame);
    searchFrame = undefined;
    const term = search.value.trim().toLowerCase();
    clear.hidden = !search.value;
    if (term === query) return;
    query = term;
    if (!query && active && key !== active.source.key) {
      key = active.source.key;
      render({ reset: true });
    } else updateResults(true);
  }

  search.addEventListener(
    "input",
    () => {
      if (!searchFrame) searchFrame = requestAnimationFrame(flushSearch);
    },
    { passive: true }
  );
  clear.addEventListener("click", () => {
    search.value = "";
    flushSearch();
    search.focus();
  });
  panel.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || !panel.contains(button) || button.getAttribute("aria-disabled") === "true") return;
    if (button.matches("[data-source]")) selectSource(button);
    else if (button.matches("[data-effort-reset]")) {
      setLevel(null);
      $(".effort-rail")?.focus();
    } else if (button.matches(".model-inherit")) apply(null, null, { inherited: true });
    else if (button.matches("[data-model-retry]")) page.retry();
    else if (button.matches("[data-program-login]")) void programs.login(currentSource().program);
    else if (button.matches("[data-program-refresh]")) void programs.refresh(currentSource().program);
  });

  function rightColumn(end = false) {
    if (!list.hidden) results.focus(end ? Infinity : undefined);
    else empty.querySelector("button, a")?.focus();
  }

  panel.addEventListener("keydown", (event) => {
    const { target, key: code } = event;
    if (event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.defaultPrevented) return;
    if (searchFrame) flushSearch();
    if (code === "Escape") close();
    else if (code === "Tab") {
      const stops = [
        ...panel.querySelectorAll('input, button:not(:disabled, [tabindex="-1"]), a[href], [tabindex="0"]')
      ].filter((el) => !el.closest("[hidden]"));
      const next = stops.indexOf(target) + (event.shiftKey ? -1 : 1);
      stops[(next + stops.length) % stops.length]?.focus();
    } else if (target === search) {
      if (code === "ArrowDown" || code === "ArrowUp") rightColumn(code === "ArrowUp");
      else if (code === "Enter") results.chooseFirst();
      else return;
    } else if (sidebar.contains(target)) {
      const items = [...sidebar.querySelectorAll("[data-source]")];
      const index = items.indexOf(target);
      const next = { Home: 0, End: items.length - 1, ArrowDown: index + 1, ArrowUp: index - 1 }[code];
      if (next !== undefined) selectSource(items[(next + items.length) % items.length]);
      else if (code === "ArrowRight") rightColumn();
      else return;
    } else if (code === "ArrowLeft" && (target === list || target === quotas || empty.contains(target))) {
      (sidebar.hidden ? search : sidebar.querySelector('[aria-selected="true"]'))?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });

  function close(restore = true) {
    if (panel.hidden) return;
    panel.hidden = true;
    closeEvents?.abort();
    closeEvents = undefined;
    resize.disconnect();
    cancelAnimationFrame(positionFrame);
    cancelAnimationFrame(searchFrame);
    positionFrame = searchFrame = undefined;
    trigger.setAttribute("aria-expanded", "false");
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
    onClose?.();
  }

  function toggle(button, options) {
    const same = button === trigger && !panel.hidden;
    close();
    if (same || !button.getClientRects().length) return;
    trigger = button;
    placement = options;
    search.value = query = "";
    announcement.textContent = "";
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", panel.id);
    render({ open: true });
    if (panel.hidden) return;
    closeEvents = new AbortController();
    const { signal } = closeEvents;
    resize.observe(trigger);
    window.addEventListener("resize", schedulePosition, { passive: true, signal });
    document.addEventListener("scroll", schedulePosition, { passive: true, capture: true, signal });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (panel.contains(event.target) || trigger.contains(event.target)) return;
        const returnTo = trigger;
        close(false);
        // Let a clicked control take focus. A click on the backdrop would
        // otherwise leave focus on the document instead of the opener.
        requestAnimationFrame(() => {
          if (panel.hidden && document.activeElement === document.body && returnTo.isConnected)
            returnTo.focus({ preventScroll: true });
        });
      },
      { capture: true, signal }
    );
    search.focus({ preventScroll: true });
  }

  return {
    toggle,
    close,
    render,
    get isOpen() {
      return !panel.hidden;
    }
  };
}
