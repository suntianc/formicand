import { agentProposalChoice, createAgentProposalModel } from "./controllers/agent-proposal-model.js";
import { ui } from "./ui/language.js";
import { escapeHtml as esc } from "./ui/html.js";
import { icon } from "./ui/icons.js";
import {
  compactQuestion,
  humanAnswer,
  isProposal,
  questionsOf,
  renderHumanQuestion,
  replies,
  skippable
} from "./human-question-view.js";
export {
  humanAnswerTurn,
  answeredRequestFor,
  humanAnswer,
  questionsOf,
  renderHumanQuestion
} from "./human-question-view.js";

/** Keep form DOM and drafts stable across polling, navigation and restarts. */
export function createHumanQuestions(
  root,
  { submit, resume, onVisibility, onError, onEditProposal, agentModels, isCurrent = () => true, onRetryStop }
) {
  const drafts = new Map();
  const pendingStorage = new Map();
  const storageErrors = new Set();
  // Secrets typed on an MCP card live only here, never in a draft or storage, and go with the answer.
  const secrets = new Map();
  const errors = new Map();
  const busy = new Set();
  const selected = new Map();
  const retainedFocus = new Map();
  let proposalModel;
  let detail;
  let signature;
  let displayedKey;
  let displayedTaskId;
  let saveTimer;
  const flush = () => {
    clearTimeout(saveTimer);
    for (const [key, draft] of [...pendingStorage]) persist(key, draft);
  };
  window.addEventListener("pagehide", flush);
  root.addEventListener("focusout", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
  });
  const keyFor = (taskId, requestId) =>
    `formicand.human.v1:${encodeURIComponent(taskId)}:${encodeURIComponent(requestId)}`;
  const storageMessage = ui("人工回复草稿暂时无法保存，请保留当前窗口");
  function persist(key, draft) {
    pendingStorage.set(key, draft);
    try {
      if (draft === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(draft));
      window.formicandDesktop?.saveComposerDrafts?.();
      pendingStorage.delete(key);
      storageErrors.delete(key);
      // eslint-disable-next-line no-restricted-syntax -- localStorage 被禁用或配额耗尽时写入抛出，草稿留在内存并由 onError 提示一次
    } catch {
      if (!storageErrors.has(key)) onError?.(storageMessage);
      storageErrors.add(key);
    }
  }
  function draftFor(key) {
    if (!drafts.has(key)) {
      let draft = {};
      try {
        const saved = JSON.parse(localStorage.getItem(key) ?? "null");
        const index = (value) => Number.isSafeInteger(value) && value >= 0;
        if (saved && typeof saved === "object") {
          if (typeof saved.text === "string") draft.text = saved.text;
          const choice = saved.agentModel;
          if (
            choice &&
            typeof choice === "object" &&
            !Array.isArray(choice) &&
            Object.entries(choice).every(
              ([key, value]) => ["profile", "model", "thinking"].includes(key) && typeof value === "string"
            )
          )
            draft.agentModel = choice;
          if (index(saved.step)) draft.step = saved.step;
          if (Array.isArray(saved.parts))
            draft.parts = saved.parts.map((part) => ({
              ...(part?.skipped === true ? { skipped: true } : {}),
              choices: Array.isArray(part?.choices) ? part.choices.filter(index) : [],
              text: typeof part?.text === "string" ? part.text : ""
            }));
        }
        // eslint-disable-next-line no-restricted-syntax -- 存储被禁用或草稿 JSON 损坏时读取与解析都会抛出，此时不预选任何答案
      } catch {
        /* An unreadable draft does not preselect an answer. */
      }
      drafts.set(key, draft);
    }
    return drafts.get(key);
  }
  function rememberFocus(key) {
    const active = document.activeElement;
    const scroll = root.querySelector(".human-card-body")?.scrollTop ?? 0;
    const previous = retainedFocus.get(key);
    if (previous) previous.scroll = scroll;
    if (!root.contains(active) || active === root) return;
    let selector;
    if (active.matches("textarea")) selector = "textarea";
    else if (active.matches("[data-human-secret]"))
      selector = `[data-human-secret="${CSS.escape(active.dataset.humanSecret)}"]`;
    else if (active.matches('input[name="human-choice"]'))
      selector = `input[name="human-choice"][value="${active.value}"]`;
    else if (active.matches("[data-human-page]"))
      selector = `[data-human-page="${active.dataset.humanPage}"]`;
    else if (active.matches("[data-human-step]"))
      selector = `[data-human-step="${active.dataset.humanStep}"]`;
    else if (active.matches("[data-human-move]")) selector = ".human-card-footer .human-submit";
    else if (active.matches("[data-agent-model]")) selector = "[data-agent-model]";
    else if (active.matches(".human-submit")) selector = ".human-submit";
    else if (active.matches("[data-human-history]")) selector = "[data-human-history]";
    if (!selector) {
      if (previous) return;
      selector = 'input[name="human-choice"]:checked, textarea';
    }
    retainedFocus.set(key, {
      selector,
      start: active.selectionStart,
      end: active.selectionEnd,
      direction: active.selectionDirection,
      scroll
    });
  }
  function restoreFocus(key, ownedFocus) {
    if (!ownedFocus || key !== displayedKey) return;
    const saved = retainedFocus.get(key);
    const target = saved && root.querySelector(saved.selector);
    if (target && !target.matches(":disabled")) {
      target.focus({ preventScroll: true });
      if (target.matches("textarea") && Number.isInteger(saved.start))
        target.setSelectionRange(saved.start, saved.end, saved.direction);
      const body = root.querySelector(".human-card-body");
      if (body) body.scrollTop = saved.scroll;
    } else if (saved) {
      // A submitting form is disabled. Keep focus here so a failed submission
      // can restore its initiating control without taking focus from elsewhere.
      root.tabIndex = -1;
      root.focus({ preventScroll: true });
    }
  }

  // Only an explicit click opens the editor. Fresh Inbox events cannot move
  // the caret from the ordinary draft, or start an approval by pressing Enter.
  let expanded;
  let countdown;
  let stop;
  const history = new Map();
  const composer = () => document.querySelector("#composer-input");
  const pendingFor = () =>
    detail?.task?.status === "cancelled"
      ? []
      : (detail?.humanRequests || []).filter(
          (request) =>
            request.status === "pending" &&
            (!detail.task?.activeRunId || !request.runId || request.runId === detail.task.activeRunId)
        );

  function clearCountdown() {
    clearTimeout(countdown?.timer);
    countdown = undefined;
  }
  window.addEventListener("pagehide", clearCountdown);
  const refresh = () => {
    signature = undefined;
    render();
  };
  function collapseEditor() {
    flush();
    expanded = undefined;
    refresh();
    composer()?.focus({ preventScroll: true });
  }
  function expandEditor(key) {
    expanded = key;
    refresh();
    if (retainedFocus.has(key)) restoreFocus(key, true);
    else focusAnswer();
  }
  function focusAnswer() {
    const input =
      root.querySelector('input[name="human-choice"]:checked') ??
      root.querySelector('input[name="human-choice"], [data-human-secret], textarea') ??
      root.querySelector("[data-human-collapse]");
    input?.focus({ preventScroll: true });
    if (input?.checked) input.closest("label").scrollIntoView({ block: "nearest" });
  }
  function undoSend() {
    clearCountdown();
    expandEditor(displayedKey);
  }
  root.closest(".composer-wrap").addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    if (root.hidden || stop || busy.has(displayedKey)) return;
    if (
      !root.contains(event.target) &&
      (!event.target.matches("#composer-input,.composer-rich") || (!countdown && !expanded))
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (countdown) undoSend();
    else if (expanded) collapseEditor();
    else composer()?.focus({ preventScroll: true });
  });
  function schedule(taskId, key, request) {
    if (busy.has(key) || countdown) return;
    const answer = humanAnswer(request, draftFor(key));
    if (!answer) return;
    const deadline = Date.now() + 3000;
    countdown = { key, answer, left: 3 };
    const tick = () => {
      if (!countdown || countdown.key !== key) return;
      const left = Math.ceil((deadline - Date.now()) / 1000);
      if (left <= 0) {
        clearCountdown();
        if (
          key === displayedKey &&
          isCurrent(taskId) &&
          !stop &&
          pendingFor().some((entry) => entry.requestId === request.requestId && entry.runId === request.runId)
        )
          void send(taskId, key, request);
        else refresh();
        return;
      }
      const label = root.querySelector("[data-human-countdown]");
      countdown.left = left;
      if (label) label.textContent = ui`${left}秒后发送`;
      countdown.timer = setTimeout(tick, deadline - Date.now() - (left - 1) * 1000);
    };
    refresh();
    tick();
    root.querySelector("[data-human-undo-send]")?.focus({ preventScroll: true });
  }
  function render() {
    const taskId = detail?.task?.taskId;
    const pending = pendingFor();
    const resumeNeeded = Boolean(detail?.humanResumePending);
    const visible = pending.length > 0 || resumeNeeded;
    const index = Math.max(
      0,
      pending.findIndex((request) => request.requestId === selected.get(taskId))
    );
    const request = pending[index];
    if (request) selected.set(taskId, request.requestId);
    const key = keyFor(taskId, request?.requestId || "resume");
    const sameQuestion = displayedKey === key;
    if (!sameQuestion) {
      flush();
      clearCountdown();
      expanded = undefined;
    }
    if (stop && (taskId !== stop.taskId || !visible)) stop = undefined;
    // One accepted answer or a stop in another window retires its local draft.
    for (const entry of detail?.humanRequests ?? []) {
      const stored = keyFor(taskId, entry.requestId);
      if (entry.status === "pending" && detail.task.status !== "cancelled") continue;
      if (drafts.delete(stored)) persist(stored, null);
      secrets.delete(stored);
      history.delete(stored);
      errors.delete(stored);
      retainedFocus.delete(stored);
    }
    const draft = request ? draftFor(key) : undefined;
    if (draft && draft.step >= questionsOf(request).length) draft.step = 0;
    const error = errors.get(key) || (storageErrors.has(key) ? storageMessage : "");
    const next = JSON.stringify([
      taskId,
      pending,
      resumeNeeded,
      index,
      busy.has(key),
      error,
      expanded,
      countdown?.key,
      stop
    ]);
    if (signature === next) return;
    proposalModel?.close();
    const ownedFocus = sameQuestion && root.contains(document.activeElement);
    const leaving = displayedTaskId === taskId && root.contains(document.activeElement) && !sameQuestion;
    if (displayedKey && root.querySelector("form")) rememberFocus(displayedKey);
    const disclosures = sameQuestion ? [...root.querySelectorAll("details")].map((node) => node.open) : [];
    signature = next;
    displayedKey = key;
    displayedTaskId = taskId;
    root.hidden = !visible;
    // Keep the editor's place for a retry without reopening it between countdown and acknowledgement.
    const sending = request && busy.has(key) && !isProposal(request);
    root.classList.toggle("is-expanded", expanded === key && !countdown && !sending && !stop);
    onVisibility?.(visible, pending.length);
    if (leaving) composer()?.focus({ preventScroll: true });
    if (!visible) {
      root.replaceChildren();
      return;
    }
    if (stop) {
      root.innerHTML = stop.error
        ? ui`<div class="human-bar">${icon("triangle-alert")}<span class="human-summary" role="alert" title="${esc(stop.error)}">停止状态待确认</span>
        <button type="button" class="human-link" data-back>返回问题</button><button type="button" class="human-submit" data-retry>重试停止</button></div>`
        : ui`<div class="human-bar" role="status">${icon("stop")}正在停止本轮…</div>`;
      root.querySelector("[data-back]")?.addEventListener("click", () => {
        stop = undefined;
        refresh();
      });
      root.querySelector("[data-retry]")?.addEventListener("click", () => onRetryStop?.());
      return;
    }
    if (!request) {
      root.innerHTML = ui`<div class="human-bar"><span class="human-summary">回答已保存</span><p class="human-error" role="status">${esc(error)}</p><button class="human-submit" data-human-resume ${busy.has(key) ? "disabled" : ""}>${busy.has(key) ? ui("正在继续…") : ui("继续运行")}</button></div>`;
      root.querySelector("[data-human-resume]").addEventListener("click", () => void send(taskId, key));
      return;
    }
    if (sending) {
      root.innerHTML = ui`<div class="human-bar" role="status">${icon("send")}
        <span class="human-summary">${esc(humanAnswer(request, draft))}</span>
        <button class="human-link is-action" type="button" disabled>正在提交…</button></div>`;
      restoreFocus(key, ownedFocus);
      return;
    }
    if (countdown) {
      root.innerHTML = ui`<div class="human-bar human-countdown">${icon("rotate-ccw")}<span data-human-countdown>${countdown.left}秒后发送</span>
        <span class="human-summary">${esc(countdown.answer)}</span>
        <button class="human-link" type="button" data-human-now>立即发送</button>
        <button class="human-link is-action" type="button" data-human-undo-send>${icon("undo")}撤销发送</button></div>`;
      root.querySelector("[data-human-now]").onclick = () => {
        clearCountdown();
        void send(taskId, key, request);
      };
      root.querySelector("[data-human-undo-send]").onclick = undoSend;
      return;
    }
    const options = { busy: busy.has(key), error, index, total: pending.length };
    root.innerHTML =
      expanded === key
        ? renderHumanQuestion(request, draft, options)
        : compactQuestion(request, draft, options);
    root.querySelectorAll("[data-human-page]").forEach((button) =>
      button.addEventListener("click", () => {
        selected.set(taskId, pending[index + Number(button.dataset.humanPage)].requestId);
        const wasOpen = expanded === key;
        render();
        if (wasOpen) expandEditor(displayedKey);
        else root.querySelector("[data-human-expand]")?.focus({ preventScroll: true });
      })
    );
    root.querySelector("[data-human-expand]")?.addEventListener("click", () => expandEditor(key));
    root.querySelector("[data-human-collapse]")?.addEventListener("click", collapseEditor);
    const steps = isProposal(request) ? 1 : questionsOf(request).length;
    const goTo = (step) => {
      const current = draftFor(key);
      const next = { ...current, step: Math.min(Math.max(0, step), steps - 1) };
      drafts.set(key, next);
      persist(key, next);
      refresh();
      const body = root.querySelector(".human-card-body");
      if (body) body.scrollTop = 0;
      focusAnswer();
      root.querySelector(".human-step.is-current")?.scrollIntoView({ inline: "nearest", block: "nearest" });
    };
    root.querySelector("[data-human-skip]")?.addEventListener("click", () => {
      const current = draftFor(key);
      const step = Math.min(current.step ?? 0, steps - 1);
      if (!skippable(request, questionsOf(request)[step]) || busy.has(key)) return;
      const parts = Array.from(
        { length: steps },
        (_, at) => current.parts?.[at] ?? { choices: [], text: "" }
      );
      parts[step] = { skipped: true, choices: [], text: "" };
      history.get(key)?.delete(step);
      const next = { ...current, parts };
      errors.delete(key);
      drafts.set(key, next);
      persist(key, next);
      if (steps === 1) return void send(taskId, key, request);
      const missing = replies(request, next).findIndex((answer) => answer === "");
      goTo(step < steps - 1 ? step + 1 : missing >= 0 ? missing : step);
    });
    const form = root.querySelector("form");
    if (!form) return;
    if (request.proposal?.kind === "agent" && agentModels) {
      proposalModel ??= createAgentProposalModel(agentModels());
      const { definition } = agentProposalChoice(request.proposal, draft.agentModel);
      void proposalModel.connect(form, definition, detail.projectId ?? detail.task.projectId, {
        busy: options.busy,
        save(agentModel) {
          const next = { ...draftFor(key), agentModel };
          drafts.set(key, next);
          persist(key, next);
        }
      });
    }
    root.querySelectorAll("[data-human-secret]").forEach((input) => {
      input.value = secrets.get(key)?.[input.dataset.humanSecret] ?? "";
    });
    root.querySelectorAll("details").forEach((node, i) => {
      if (i < disclosures.length) node.open = disclosures[i];
    });
    const stepIndex = Math.min(draft.step ?? 0, steps - 1);
    const undo = form.querySelector("[data-human-history]");
    function paintHistory() {
      if (!undo) return;
      const change = history.get(key)?.get(stepIndex);
      undo.hidden = !change;
      undo.disabled = busy.has(key);
      undo.classList.toggle("is-redo", !!change?.redo);
      undo.title = ui(change?.redo ? "重做选择" : "撤销选择");
      undo.setAttribute("aria-label", undo.title);
      undo.querySelector("span").textContent = undo.title;
    }
    paintHistory();
    undo?.addEventListener("click", () => {
      const change = history.get(key).get(stepIndex);
      const current = draftFor(key);
      const parts = [...current.parts];
      const old = parts[stepIndex];
      parts[stepIndex] = {
        text: old.text,
        choices: change.choices,
        ...(change.skipped && !old.text ? { skipped: true } : {})
      };
      change.choices = old.choices;
      change.skipped = old.skipped;
      change.redo = !change.redo;
      const next = { ...current, parts };
      drafts.set(key, next);
      persist(key, next);
      refresh();
      root.querySelector("[data-human-history]").focus({ preventScroll: true });
    });
    const validateStep = (all) => {
      if (isProposal(request)) return true;
      const current = draftFor(key);
      const missing = replies(request, current).findIndex(
        (answer, i) => (all || i === (current.step ?? 0)) && answer === ""
      );
      if (missing < 0) return true;
      errors.set(key, ui("请先选择选项或填写回答"));
      goTo(missing);
      return false;
    };
    const saveDraft = (event) => {
      const current = draftFor(key);
      const text = form.querySelector("textarea")?.value ?? "";
      let draft;
      if (isProposal(request)) draft = { ...current, text };
      else {
        const step = Math.min(current.step ?? 0, steps - 1);
        const parts = Array.from(
          { length: steps },
          (_, at) => current.parts?.[at] ?? { choices: [], text: "" }
        );
        const choices = [...form.querySelectorAll('input[name="human-choice"]:checked')].map((input) =>
          Number(input.value)
        );
        if (event.target.matches('input[name="human-choice"]')) {
          if (!history.has(key)) history.set(key, new Map());
          history
            .get(key)
            .set(step, { choices: parts[step].choices, skipped: parts[step].skipped, redo: false });
          paintHistory();
        }
        if (parts[step].skipped) {
          const tab = form.querySelector(".human-step.is-current");
          if (tab) {
            tab.querySelector(".human-step-mark").textContent = String(step + 1);
            tab.querySelector("[data-skipped]")?.remove();
          }
          const skip = form.querySelector("[data-human-skip]");
          if (skip) skip.hidden = false;
        }
        parts[step] = { choices, text };
        draft = { step, parts };
        form
          .querySelectorAll(".human-option")
          .forEach((label) =>
            label.classList.toggle("is-checked", Boolean(label.querySelector("input:checked")))
          );
        const count = form.querySelector("[data-human-count]");
        if (count) count.textContent = ui`已选 ${choices.length} 项`;
      }
      drafts.set(key, draft);
      errors.delete(key);
      if (event?.type === "input" && event.target.matches("textarea")) {
        pendingStorage.set(key, draft);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flush, 150);
      } else persist(key, draft);
      form.querySelector(".human-error").textContent =
        errors.get(key) || (storageErrors.has(key) ? storageMessage : "");
      const submit = form.querySelector('.human-submit[type="submit"]');
      if (submit) submit.disabled = busy.has(key) || !humanAnswer(request, draft);
      const feedback = form.querySelector("[data-human-feedback]");
      if (feedback) feedback.hidden = !text.trim();
    };
    form.addEventListener("click", (event) => {
      const radio = event.target.closest('input[type="radio"]');
      if (radio && draftFor(key).parts?.[draftFor(key).step ?? 0]?.choices.includes(Number(radio.value))) {
        radio.checked = false;
        saveDraft(event);
      }
    });
    form.addEventListener("input", (event) => {
      if (event.target.matches("textarea")) saveDraft(event);
      else if (event.target.matches("[data-human-secret]"))
        secrets.set(key, { ...secrets.get(key), [event.target.dataset.humanSecret]: event.target.value });
    });
    form.addEventListener("change", (event) => {
      if (event.target.matches("input:not([data-human-secret])")) saveDraft(event);
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!validateStep(true) || !humanAnswer(request, draftFor(key))) return;
      if (isProposal(request)) void send(taskId, key, request);
      else schedule(taskId, key, request);
    });
    form
      .querySelectorAll("[data-human-step]")
      .forEach((button) => button.addEventListener("click", () => goTo(Number(button.dataset.humanStep))));
    form.querySelectorAll("[data-human-move]").forEach((button) =>
      button.addEventListener("click", () => {
        const move = Number(button.dataset.humanMove);
        if (move < 0 || validateStep(false)) goTo((draftFor(key).step ?? 0) + move);
      })
    );
    // Numbers pick an option (the one after the last is the typed answer);
    // Enter moves on or sends, Shift+Enter is a new line.
    form.addEventListener("keydown", (event) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const typing = event.target.matches("textarea");
      const choices = [...form.querySelectorAll('input[name="human-choice"]')];
      if (!typing && /^[1-9]$/.test(event.key) && choices.length) {
        const at = Number(event.key) - 1;
        if (at < choices.length) {
          event.preventDefault();
          choices[at].click();
          choices[at].focus({ preventScroll: true });
          choices[at].closest("label").scrollIntoView({ block: "nearest" });
        } else if (at === choices.length) {
          event.preventDefault();
          form.querySelector("textarea")?.focus();
        }
        return;
      }
      if (event.key !== "Enter" || event.shiftKey || event.target.matches("button, summary")) return;
      event.preventDefault();
      const forward = form.querySelector('[data-human-move="1"]');
      if (forward) forward.click();
      // Only the explicit confirmation button can approve a proposal.
      else if (!isProposal(request) || humanAnswer(request, draftFor(key))) form.requestSubmit();
    });
    // A proposal's buttons answer directly: confirm, reject, or edit it in settings.
    form
      .querySelectorAll("[data-human-answer]")
      .forEach((button) =>
        button.addEventListener("click", () => void send(taskId, key, request, button.dataset.humanAnswer))
      );
    form.querySelector("[data-human-edit]")?.addEventListener("click", () => {
      void send(taskId, key, request, ui("我会在设置里自己修改，这次不要保存"));
      onEditProposal?.(agentProposalChoice(request.proposal, draftFor(key).agentModel));
    });
    restoreFocus(key, ownedFocus);
  }
  async function send(taskId, key, request, chosen) {
    if (busy.has(key) || stop || !isCurrent(taskId) || key !== displayedKey) return;
    const typedAnswer = request && humanAnswer(request, draftFor(key));
    const answer =
      request &&
      (chosen ?? (isProposal(request) && typedAnswer ? ui`修改意见：${typedAnswer}` : typedAnswer));
    if (request && !answer) return;
    const typed =
      request?.proposal?.kind === "mcp" && chosen === request.options?.[0]
        ? (secrets.get(key) ?? {})
        : undefined;
    if (typed && request.proposal.secrets.some((label) => !typed[label]?.trim())) {
      errors.set(key, ui("请先填写密钥"));
      signature = undefined;
      render();
      return;
    }
    busy.add(key);
    errors.delete(key);
    render();
    try {
      const parts = request && !isProposal(request) ? replies(request, draftFor(key)) : [];
      const agentModel =
        request?.proposal?.kind === "agent" && chosen === request.options?.[0]
          ? draftFor(key).agentModel
          : undefined;
      const result = request
        ? await submit(
            taskId,
            request.requestId,
            answer,
            typed,
            parts.includes(null) ? parts : undefined,
            agentModel
          )
        : await resume(taskId);
      const outcome = result.resume || result;
      if (outcome.status === "error")
        errors.set(keyFor(taskId, "resume"), outcome.error || ui("继续运行失败，请重试。"));
      if (request) {
        drafts.delete(key);
        secrets.delete(key);
        persist(key, null);
      }
    } catch (error) {
      errors.set(key, error.message || ui("提交失败，请重试。"));
    } finally {
      busy.delete(key);
      render();
    }
  }
  return {
    update(value) {
      detail = value;
      render();
    },
    stopState(taskId, error) {
      if (taskId !== displayedTaskId || root.hidden) return;
      clearCountdown();
      stop = error === null ? undefined : { taskId, error };
      refresh();
    },
    flushDrafts() {
      flush();
      render();
      return pendingStorage.size === 0;
    }
  };
}
