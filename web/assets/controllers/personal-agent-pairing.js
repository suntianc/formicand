import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createModal } from "../ui/modal.js";
import { agentName } from "./personal-agent-view.js";

const STEPS = ["粘贴配对码", "核对指纹", "完成接入"];

function remaining(expiresAt, now = Date.now()) {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Pair this desktop with a personal Agent. One running on this machine for this
 * user is offered first and joined with one click; another is paired by pasting
 * the code its owner printed and comparing both fingerprints while the owner is
 * asked on the Agent. The device key is made and kept by the desktop host.
 */
export function createPersonalAgentPairing({ client, onPaired, openConversation }) {
  const panel = document.createElement("div");
  panel.className = "modal-backdrop app-dialog-backdrop";
  panel.hidden = true;
  panel.innerHTML = ui`<section class="modal-card app-dialog pa-pair-dialog" role="dialog" aria-modal="true" aria-labelledby="pa-pair-title"><header class="pa-pair-head"><span class="pa-pair-mark">${icon("shield-check")}</span><h2 id="pa-pair-title">接入 personal Agent</h2><button class="settings-icon-button" type="button" data-pa-pair-close aria-label="关闭" title="关闭">${icon("close")}</button></header><ol class="pa-steps" data-pa-steps></ol><div class="pa-pair-body" data-pa-pair-body></div><p class="dialog-error" data-pa-pair-error role="alert" hidden></p><div class="modal-actions dialog-actions" data-pa-pair-actions></div></section>`;
  document.body.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  let step = 0;
  /** "local" while offering the Agent on this machine, "code" for pasting a code. */
  let mode = "code";
  /** The Agent running on this machine, or null. */
  let localAgent = null;
  let code = "";
  let device = null;
  let pending = null;
  let paired = null;
  let busy = false;
  let timer;
  let epoch = 0;

  const modal = createModal(panel, $("[data-pa-pair-close]"), {
    onClose: () => {
      epoch++;
      clearInterval(timer);
      if (!busy) return;
      busy = false;
      client.cancelPairing().catch((failure) => console.error(failure));
    }
  });

  function paintSteps() {
    $("[data-pa-steps]").innerHTML = STEPS.map(
      (label, index) =>
        `<li class="pa-step${index < step ? " is-done" : ""}${index === step ? " is-current" : ""}"${index === step ? ' aria-current="step"' : ""}>${index < step ? icon("check") : `<span class="pa-step-number">${index + 1}</span>`}<span>${esc(ui(label))}</span></li>`
    ).join("");
  }

  function error(message) {
    const node = $("[data-pa-pair-error]");
    node.textContent = message ?? "";
    node.hidden = !message;
  }

  function fingerprintRows() {
    return ui`<dl class="pa-fingerprints"><div><dt>主机指纹</dt><dd>${pending?.fingerprint ? esc(pending.fingerprint) : "…"}</dd></div><div><dt>本机设备指纹</dt><dd>${device ? esc(device.fingerprint) : "…"}</dd></div></dl>`;
  }

  function paint() {
    paintSteps();
    $("[data-pa-steps]").hidden = mode === "local";
    const body = $("[data-pa-pair-body]");
    const actions = $("[data-pa-pair-actions]");
    if (mode === "local" && step === 0) {
      body.innerHTML = ui`<div class="pa-pair-agent"><strong>这台电脑上的 personal Agent</strong>${localAgent?.version ? `<code>${esc(localAgent.version)}</code>` : ""}</div>`;
      actions.innerHTML = ui`<button class="app-button pa-pair-other" type="button" data-pa-pair-code${busy ? " disabled" : ""}>用配对码接入其他电脑</button><button class="app-button is-secondary" type="button" data-pa-pair-cancel>取消</button><button class="app-button is-primary" type="button" data-pa-pair-local${busy ? ' aria-busy="true" disabled' : ""}>接入</button>`;
    } else if (step === 0) {
      body.innerHTML = ui`<label class="settings-field">配对码<textarea rows="3" data-pa-code spellcheck="false" autocomplete="off" placeholder="formicand-agent://pair?…"></textarea></label><p class="pa-pair-hint">在 personal Agent 所在的电脑上运行 <code>formicand-agent pair</code>，或从它的配对窗口复制。</p>`;
      body.querySelector("[data-pa-code]").value = code;
      actions.innerHTML = ui`<button class="app-button is-secondary" type="button" data-pa-pair-cancel>取消</button><button class="app-button is-primary" type="button" data-pa-pair-start>发起配对</button>`;
    } else if (step === 1) {
      const name = pending ? agentName(pending) : "";
      body.innerHTML = ui`<div class="pa-pair-agent"><strong>${esc(name || "personal Agent")}</strong><code>${esc(pending?.host ?? "127.0.0.1")}</code></div>${fingerprintRows()}<div class="pa-pair-wait" role="status"><formicand-spinner class="conversation-activity" data-state="running" aria-hidden="true"></formicand-spinner><span>${pending ? esc(ui`${name}已收到配对请求，核对指纹后在那边点「允许配对」`) : ui("正在连接…")}</span>${pending ? `<span class="pa-pair-count" data-pa-count>${remaining(pending.expiresAt)}</span>` : ""}</div>`;
      actions.innerHTML = ui`<button class="app-button is-secondary" type="button" data-pa-pair-cancel>取消</button>`;
    } else {
      const name = paired ? agentName(paired) : "personal Agent";
      body.innerHTML = ui`<div class="pa-pair-done">${icon("circle-check")}<span>已接入 ${esc(name)}</span></div>`;
      actions.innerHTML = ui`<button class="app-button is-secondary" type="button" data-pa-pair-cancel>完成</button><button class="app-button is-primary" type="button" data-pa-pair-open>打开主会话</button>`;
    }
  }

  async function start() {
    const field = $("[data-pa-code]");
    code = field.value.trim();
    if (!code) {
      error(ui("请粘贴配对码"));
      field.focus();
      return;
    }
    const current = ++epoch;
    error(null);
    busy = true;
    step = 1;
    pending = null;
    paint();
    try {
      device ??= await client.identity();
      if (current !== epoch) return;
      paint();
      const result = await client.pair(code);
      if (current !== epoch) return;
      paired = { host: pending?.host ?? null, fingerprint: result.fingerprint };
      step = 2;
      code = "";
      paint();
      $("[data-pa-pair-open]").focus();
      onPaired();
    } catch (failure) {
      if (current !== epoch) return;
      step = 0;
      paint();
      error(failure.message);
    } finally {
      if (current === epoch) {
        busy = false;
        clearInterval(timer);
      }
    }
  }

  async function startLocal() {
    const current = ++epoch;
    error(null);
    busy = true;
    paint();
    try {
      const result = await client.pairLocal();
      if (current !== epoch) return;
      paired = { host: null, fingerprint: result.fingerprint };
      step = 2;
      paint();
      $("[data-pa-pair-open]").focus();
      onPaired();
    } catch (failure) {
      if (current !== epoch) return;
      error(failure.message);
    } finally {
      if (current === epoch) {
        busy = false;
        if (step === 0) paint();
      }
    }
  }

  client.onPairing((notice) => {
    if (panel.hidden || step !== 1) return;
    pending = notice;
    paint();
    clearInterval(timer);
    timer = setInterval(() => {
      const count = $("[data-pa-count]");
      if (count && pending) count.textContent = remaining(pending.expiresAt);
    }, 1000);
  });

  panel.addEventListener("click", (event) => {
    if (event.target.closest("[data-pa-pair-start]")) void start();
    else if (event.target.closest("[data-pa-pair-local]")) void startLocal();
    else if (event.target.closest("[data-pa-pair-code]")) {
      mode = "code";
      error(null);
      paint();
      $("[data-pa-code]").focus();
    } else if (event.target.closest("[data-pa-pair-cancel]")) modal.close();
    else if (event.target.closest("[data-pa-pair-open]")) {
      modal.close();
      openConversation();
    }
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && event.target.matches("[data-pa-code]")) {
      event.preventDefault();
      void start();
    }
  });

  return {
    async open() {
      if (!client.available) return;
      const current = ++epoch;
      step = 0;
      pending = null;
      paired = null;
      error(null);
      // The Agent on this machine answers on its local channel at once, or not at all.
      let problem = null;
      try {
        const found = await client.local();
        localAgent = found.running ? found : null;
      } catch (failure) {
        localAgent = null;
        problem = failure.message;
      }
      if (current !== epoch) return;
      mode = localAgent ? "local" : "code";
      paint();
      error(problem);
      modal.open();
    }
  };
}
