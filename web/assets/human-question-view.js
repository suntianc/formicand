import { agentModelRow } from "./controllers/agent-model-view.js";
import { agentAvatar } from "./agent-names.js";
import { icon } from "./ui/icons.js";
import { ui } from "./ui/language.js";
import { waitingForReply } from "./run-phase.js";
import { escapeHtml as esc } from "./ui/html.js";

/** Legacy transcript marker from src/runtime/human-answer-turn.ts, in every locale. */
export const humanAnswerTurn = (question, answer) => `关于“${question}”，我的回答是：\n${answer}`;

/**
 * Whether a user turn is a submitted answer rather than something typed.
 *
 * Matched against the answered requests the Task already reports, not by
 * pattern alone: a person who happens to type the same words is still saying
 * it themselves.
 */
export function answeredRequestFor(message, humanRequests = []) {
  const text =
    typeof message?.content === "string"
      ? message.content
      : (message?.content || []).map((part) => part?.text || "").join("");
  if (!text.trim()) return undefined;
  return humanRequests.find(
    (request) =>
      request.status === "answered" &&
      request.answer &&
      text.trim() === humanAnswerTurn(request.question, request.answer).trim()
  );
}

/** Every question in a request, in the order they are answered. */
export const questionsOf = (request) => request.questions ?? [request];

function proposalReceipt(request) {
  if (request.status === "pending") return ui("待确认");
  if (request.status === "cancelled") return ui("已取消");
  if (request.answer === request.options?.[1]) return ui("已拒绝");
  if (request.answer !== request.options?.[0]) return ui("已反馈");
  return request.mcpOutcome?.saved || request.proposalOutcome?.applied ? ui("已应用") : ui("未保存");
}

/** One quiet receipt in the timeline, linked by request ID even when the same question recurs. */
export function questionActivity(request, key, detail) {
  const questions = questionsOf(request);
  const proposal = isProposal(request);
  const pending = request.status === "pending";
  const skipped = request.skipped?.length === questions.length;
  const answered = request.status === "answered" && !skipped;
  const summary = proposal
    ? proposalReceipt(request)
    : pending
      ? waitingForReply(detail)
        ? ui("等你回答")
        : ""
      : skipped
        ? ui("已跳过")
        : answered
          ? questions.length === 1
            ? request.answer.split("\n")[0]
            : ui("已回答")
          : ui("已取消");
  const title = questions.map((entry) => entry.label || entry.question).join(" · ");
  const done = answered && (!proposal || request.mcpOutcome?.saved || request.proposalOutcome?.applied);
  return ui`<details class="question-receipt" data-activity-key="${esc(key)}" data-view-key="${esc(key)}">
    <summary>${proposal ? icon("shield-check") + ui("提案") : icon("message-circle-question") + ui("已提问")}
      <strong>${esc(title)}</strong>
      ${summary ? `<span class="${done ? "is-answered" : pending ? "is-waiting" : ""}">${done ? icon("check") : ""}${esc(summary)}</span>` : ""}
    </summary>
    <div class="human-answer-content">
      ${questions.length === 1 || !answered ? `<div class="human-answer-question">${esc(questions.map((entry) => entry.question).join("\n"))}</div>` : ""}
      ${answered ? `<div class="human-answer-value">${esc(request.answer)}</div>` : ""}
    </div>
  </details>`;
}

function partAnswer(question, part = {}) {
  const choice = (part.choices ?? [])
    .map((index) => question.options?.[index])
    .filter(Boolean)
    .join("、");
  const text = String(part.text || "").trim();
  return choice && text ? ui`${choice}\n\n补充说明：${text}` : choice || text;
}

const PROPOSAL_KINDS = new Set(["agent", "skill", "skill_removal", "mcp", "mcp_removal"]);
/** A card of a retired proposal kind (tickets before v17) is shown and answered as a plain question. */
export const isProposal = (request) => PROPOSAL_KINDS.has(request.proposal?.kind);

/**
 * The one answer a request gets: a proposal's typed change, or every
 * question's choices and words, numbered when there are several. Empty until
 * each question has an answer.
 */
export function humanAnswer(request, draft = {}) {
  if (isProposal(request)) return String(draft.text || "").trim();
  const questions = questionsOf(request);
  const answers = replies(request, draft).map((answer) => answer ?? ui("已跳过"));
  if (answers.some((answer) => !answer)) return "";
  if (answers.length === 1) return answers[0];
  return answers.map((answer, index) => `${index + 1}. ${questions[index].question}\n${answer}`).join("\n\n");
}

const pagesFor = (index, total) =>
  total > 1
    ? ui`<span class="human-question-pages"><button type="button" data-human-page="-1" aria-label="上一个问题" ${index === 0 ? "disabled" : ""}>${icon("chevron-left")}</button><span>${index + 1} / ${total}</span><button type="button" data-human-page="1" aria-label="下一个问题" ${index === total - 1 ? "disabled" : ""}>${icon("chevron-right")}</button></span>`
    : "";

const feedbackField = (draft, busy, placeholder) =>
  `<label class="sr-only" for="human-answer-text">${esc(ui("修改意见"))}</label><textarea id="human-answer-text" class="human-feedback" name="human-text" rows="1" placeholder="${esc(placeholder)}" ${busy ? "disabled" : ""}>${esc(draft.text || "")}</textarea>`;

/** The footer every confirmation shares: a typed change, reject, confirm. */
function confirmFooter(request, draft, { busy, error }, extra = "") {
  const confirm = request.options?.[0] ?? ui("确认");
  const reject = request.options?.[1] ?? ui("拒绝");
  const typed = String(draft.text || "").trim();
  return ui`<div class="human-card-footer"><p class="human-error" role="status">${esc(error)}</p>${extra}
    <button class="human-secondary" type="button" data-human-answer="${esc(reject)}" ${busy ? "disabled" : ""}>${esc(ui(reject))}</button>
    <button class="human-secondary" type="submit" data-human-feedback ${typed ? "" : "hidden"} ${busy ? "disabled" : ""}>发送修改意见</button>
    <button class="human-submit" type="button" data-human-answer="${esc(confirm)}" ${busy ? "disabled" : ""}>${icon("check")}<span>${esc(ui(confirm))}</span></button></div>`;
}

const confirmHead = (mark, label, index, total, avatar = "") =>
  ui`<div class="human-confirm-head">${avatar || icon(mark)}<span class="human-confirm-title">${esc(label)}</span>${pagesFor(index, total)}${collapse()}</div>`;

const AGENT_ACTION = {
  create: "创建 Agent",
  update: "修改 Agent",
  disable: "停用 Agent",
  enable: "启用 Agent"
};

/** Only an Inbox create or update can carry a replacement model with the confirmation. */
function renderAgentProposal(request, draft, { busy, error, index, total }) {
  const { proposal } = request;
  const definition = proposal.definition;
  const choice = draft.agentModel ?? definition;
  const locked = busy || request.delivery !== "inbox" || !["create", "update"].includes(proposal.action);
  const placeholder = {
    name: choice.model || choice.profile || ui("沿用角色的模型"),
    level: choice.thinking
  };
  const path = proposal.displayPath ?? proposal.path;
  const end = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const file =
    end > 0 ? `${esc(path.slice(0, end))}<span class="sr-only">${esc(path.slice(end))}</span>` : esc(path);
  const fact = (label, value) =>
    `<span class="proposal-fact"><span class="proposal-key">${label}</span>${value}</span>`;
  const plain = (list, fallback = ui("无")) =>
    `<span class="proposal-plain">${esc(list?.join(", ") || fallback)}</span>`;
  const tag = (label) => `<span class="proposal-tag">${esc(label)}</span>`;
  const permission = definition.permission === "read" ? ui("只读") : ui("可写");
  const resources = `${fact(ui("技能"), plain(definition.skills, definition.skills ? ui("无") : ui("全部技能")))}${fact("MCP", plain(definition.mcp))}`;
  const prompt = definition.prompt
    ? ui`<details class="proposal-prompt"><summary>${resources}<span class="proposal-key">提示词</span><span class="proposal-prompt-preview">${esc(definition.prompt)}</span>${icon("chevron-down")}</summary><p>${esc(definition.prompt)}</p></details>`
    : `<div class="proposal-facts">${resources}</div>`;
  return ui`<form class="human-question-form human-confirm agent-proposal" aria-labelledby="human-question-title">
    ${confirmHead("bot", ui(AGENT_ACTION[proposal.action] ?? "Agent"), index, total, agentAvatar(definition.name))}
    <div class="human-card-body"><div class="agent-proposal-details">
    <div class="proposal-title"><h3 id="human-question-title">${esc(definition.name)}</h3><span class="proposal-summary">${esc(definition.description)}</span><span class="proposal-path" title="${esc(path)}">${file}</span></div>
    ${agentModelRow(placeholder, { locked })}
    <div class="proposal-facts">${fact(ui("范围"), tag(proposal.scope === "project" ? ui("项目") : ui("全局")))}${fact(ui("权限"), tag(permission) + '<span class="proposal-tag" data-agent-run-summary hidden></span>')}${fact(ui("工具"), `<span class="proposal-plain" data-agent-tools-summary>${esc(definition.tools?.join(", ") ?? ui("按权限的默认工具"))}</span>`)}</div>
    ${prompt}</div></div>
    ${confirmFooter(request, draft, { busy, error }, `${feedbackField(draft, busy, ui("写修改意见，比如「改成只读」"))}<button class="human-secondary" type="button" data-human-edit ${busy ? "disabled" : ""}>${ui("在设置里修改")}</button>`)}</form>`;
}

/**
 * Skills Main asks to install: the source and where they go, each skill with
 * its scripts and whether it replaces one, and why scripts deserve a look.
 */
function renderSkillProposal(request, draft, { busy, error, index, total }) {
  const { proposal } = request;
  const warn = (text, title = "") =>
    `<span class="proposal-tag is-warn"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
  const rows = proposal.skills
    .map(
      (skill) =>
        `<li class="proposal-skill"><span class="proposal-chip">${esc(skill.name)}</span><span class="proposal-summary">${esc(skill.description)}</span>${skill.scripts.length ? warn(ui`含 ${skill.scripts.length} 个脚本`, skill.scripts.map((name) => `scripts/${name}`).join("\n")) : ""}${skill.replaces ? warn(ui("将替换同名")) : ""}</li>`
    )
    .join("");
  const scripts = proposal.skills.some((skill) => skill.scripts.length);
  return ui`<form class="human-question-form human-confirm skill-proposal" aria-labelledby="human-question-title">
    ${confirmHead("file-text", ui("安装技能"), index, total)}
    <div class="human-card-body"><div class="proposal-title"><h3 id="human-question-title">${esc(proposal.source)}</h3><span class="proposal-path" title="${esc(proposal.displayDestination)}">${esc(proposal.displayDestination)}</span></div>
    <ul class="proposal-skills">${rows}</ul>
    ${scripts ? ui`<p class="proposal-warning">${icon("triangle-alert")}<span>所选技能包含脚本，模型加载后可能运行它们。只安装你信任的来源。</span></p>` : ""}</div>
    ${confirmFooter(request, draft, { busy, error }, feedbackField(draft, busy, ui("写修改意见，比如「只装第一个」")))}</form>`;
}

/**
 * A skill Main asks to take off the skill list, or to delete: the skill and its
 * folder, and for a delete that the folder goes for good.
 */
function renderSkillRemoval(request, draft, { busy, error, index, total }) {
  const { proposal } = request;
  const deleting = proposal.action === "delete";
  return ui`<form class="human-question-form human-confirm skill-proposal" aria-labelledby="human-question-title">
    ${confirmHead("file-text", ui(deleting ? "删除技能" : "从索引移除技能"), index, total)}
    <div class="human-card-body"><div class="proposal-title"><h3 id="human-question-title">${esc(proposal.name)}</h3><span class="proposal-summary">${esc(proposal.description)}</span><span class="proposal-path" title="${esc(proposal.displayPath)}">${esc(proposal.displayPath)}</span></div>
    ${deleting ? ui`<p class="proposal-warning">${icon("triangle-alert")}<span>会删除这个文件夹及其中所有文件，无法撤销。</span></p>` : ""}</div>
    ${confirmFooter(request, draft, { busy, error })}</form>`;
}

/** An MCP server Main asks to delete: its name and what it runs or calls, and that this cannot be undone. */
function renderMcpRemoval(request, draft, { busy, error, index, total }) {
  const { proposal } = request;
  const target = /^https?:\/\//i.test(proposal.target)
    ? `<span class="proposal-address">${esc(proposal.target)}</span>`
    : `<code class="proposal-code">${esc(proposal.target)}</code>`;
  return ui`<form class="human-question-form human-confirm mcp-proposal" aria-labelledby="human-question-title">
    ${confirmHead("plug", ui("删除 MCP 服务"), index, total)}
    <div class="human-card-body"><div class="proposal-title"><h3 id="human-question-title">${esc(proposal.name)}</h3>${proposal.enabled ? "" : `<span class="proposal-tag">${esc(ui("已停用"))}</span>`}</div>
    <div class="proposal-config">${target}</div>
    <p class="proposal-warning">${icon("triangle-alert")}<span>会从配置里删除这个服务和为它保存的密钥，无法撤销。</span></p></div>
    ${confirmFooter(request, draft, { busy, error })}</form>`;
}

const SECRET_PLACEHOLDER = /\{\{secret:([A-Za-z0-9_.-]{1,64})\}\}/g;

/**
 * An MCP server Main asks to add: the whole command it runs or the address it
 * calls, a field for each secret Main left as a placeholder, and what happens
 * when its test fails. A local command is called out: it runs on this computer.
 */
function renderMcpProposal(request, draft, { busy, error, index, total }) {
  const { proposal } = request;
  const { config } = proposal;
  const local = "command" in config;
  // A placeholder shows as the secret it asks for, which is typed below.
  const withSecrets = (text) =>
    esc(text).replace(
      SECRET_PLACEHOLDER,
      (_, label) => `<span class="proposal-tag">${icon("key-round")}${label}</span>`
    );
  const code = (text) => `<code class="proposal-code">${withSecrets(text)}</code>`;
  const address = (text) => `<span class="proposal-address">${withSecrets(text)}</span>`;
  const fact = (label, value) =>
    `<span class="proposal-fact"><span class="proposal-key">${esc(label)}</span>${value}</span>`;
  const pairs = (map, separator) =>
    Object.entries(map ?? {})
      .map(([key, value]) => code(`${key}${separator}${value}`))
      .join("");
  const rows = local
    ? [
        fact(ui("命令"), code([config.command, ...(config.args ?? [])].join(" "))),
        config.cwd ? fact(ui("目录"), address(config.cwd)) : "",
        Object.keys(config.env ?? {}).length ? fact(ui("环境变量"), pairs(config.env, "=")) : ""
      ]
    : [
        fact(ui("地址"), address(config.url)),
        Object.keys(config.headers ?? {}).length ? fact(ui("请求头"), pairs(config.headers, ": ")) : ""
      ];
  const failure = ui(proposal.onTestFailure === "save_disabled" ? "保存但停用" : "不保存");
  const secrets = proposal.secrets
    .map(
      (label) =>
        `<label class="proposal-secret">${icon("key-round")}<span class="proposal-key">${esc(label)}</span><input type="password" data-human-secret="${esc(label)}" autocomplete="off" spellcheck="false" aria-label="${esc(label)}" ${busy ? "disabled" : ""}></label>`
    )
    .join("");
  return ui`<form class="human-question-form human-confirm mcp-proposal" aria-labelledby="human-question-title">
    ${confirmHead("plug", ui("添加 MCP 服务"), index, total)}
    <div class="human-card-body"><div class="proposal-title"><h3 id="human-question-title">${esc(proposal.name)}</h3><span class="proposal-tag">${icon(local ? "terminal" : "globe")}${esc(ui(local ? "本机命令" : "远程服务"))}</span></div>
    <div class="proposal-config">${rows.join("")}${fact(ui("测试失败时"), `<span class="proposal-plain">${esc(failure)}</span>`)}</div>
    ${secrets ? `<div class="proposal-secrets">${secrets}</div>` : ""}
    ${local ? ui`<p class="proposal-warning">${icon("triangle-alert")}<span>确认后会在本机运行这条命令：先测试一次，之后每次对话都会运行。只添加你信任的来源。</span></p>` : ""}</div>
    ${confirmFooter(request, draft, { busy, error }, feedbackField(draft, busy, ui("写修改意见，比如「换成远程地址」")))}</form>`;
}

/** Skipping is available only on new, explicitly asynchronous questions. */
export function skippable(request, question) {
  return request.delivery === "inbox" && !request.proposal && !question.required;
}

export function replies(request, draft) {
  return questionsOf(request).map((question, index) => {
    const part = draft.parts?.[index];
    return part?.skipped && skippable(request, question) ? null : partAnswer(question, part);
  });
}

function hasDraft(draft) {
  return Boolean(
    draft.text?.trim() ||
    draft.parts?.some((part) => part?.choices?.length || part?.text?.trim() || part?.skipped)
  );
}

const collapse = () =>
  ui`<button class="human-link" type="button" data-human-collapse aria-expanded="true">收起${icon("chevron-down")}</button>`;

function skipButton(many, busy, skipped = false) {
  return `<button class="human-link" type="button" data-human-skip ${skipped ? "hidden" : ""} ${busy ? "disabled" : ""}>${esc(ui(many ? "跳过此题" : "跳过"))}</button>`;
}

export function compactQuestion(request, draft, { index, total, busy, error }) {
  const proposal = isProposal(request);
  const questions = questionsOf(request);
  const question = questions[draft.step ?? 0] ?? request;
  const saved = hasDraft(draft);
  const action = proposal ? ui("查看提案") : saved ? ui("继续回答") : ui("回答");
  const title = esc(question.question);
  return ui`<div class="human-bar">
    ${icon(proposal ? "shield-check" : "message-circle-question")}
    <span class="human-summary" title="${title}">${title}</span>
    ${saved && !error ? ui('<small class="human-draft-tag">已存草稿</small>') : ""}
    ${pagesFor(index, total)}
    ${questions.length === 1 && skippable(request, question) ? skipButton(false, busy) : ""}
    <button class="human-link is-action" type="button" data-human-expand aria-expanded="false" ${busy ? "disabled" : ""}>${busy ? esc(ui("正在提交…")) : action}${icon("chevron-up")}</button>
    </div>${error ? `<p class="human-error" role="alert">${esc(error)}</p>` : ""}`;
}

function renderAsk(request, draft, { busy, error, index, total }) {
  const questions = questionsOf(request);
  const step = Math.min(Math.max(0, draft.step ?? 0), questions.length - 1);
  const question = questions[step];
  const part = draft.parts?.[step] ?? {};
  const options = question.options ?? [];
  const many = questions.length > 1;
  const forward = step < questions.length - 1;
  const kind = question.multiple ? "checkbox" : "radio";
  const answers = replies(request, draft);
  const steps = many
    ? `<div class="human-steps" role="tablist" aria-label="${esc(ui("问题"))}">${questions
        .map((entry, at) => {
          const answer = answers[at];
          const skipped = answer === null;
          const state = at === step ? "is-current" : skipped ? "is-skipped" : answer ? "is-answered" : "";
          const mark = skipped ? "–" : answer && at !== step ? icon("check") : at + 1;
          return `<button type="button" role="tab" class="human-step ${state}" data-human-step="${at}" title="${esc(entry.question)}" aria-selected="${at === step}" ${busy ? "disabled" : ""}><span class="human-step-mark">${mark}</span><span class="human-step-label">${esc(entry.label || entry.question)}</span>${skipped ? ui("<span data-skipped>已跳过</span>") : answer && at !== step ? `<span class="sr-only">${esc(answer.split("\n")[0])}</span>` : ""}</button>`;
        })
        .join("")}</div>`
    : "";
  const shortcut = (n) => (n <= 9 ? `<kbd aria-hidden="true">${n}</kbd>` : "");
  const option = (text, at) => {
    const checked = part.choices?.includes(at);
    return `<label class="human-option${checked ? " is-checked" : ""}">
      <input type="${kind}" name="human-choice" value="${at}" ${checked ? "checked" : ""} ${busy ? "disabled" : ""}/>
      <span class="human-option-box" aria-hidden="true">${question.multiple ? icon("check") : ""}</span>
      <span class="human-option-text">${esc(text)}</span>
      ${question.recommended?.includes(at) ? ui('<em class="human-option-mark">推荐</em>') : ""}
      ${shortcut(at + 1)}</label>`;
  };
  const undo = options.length
    ? ui`<button class="human-link" type="button" data-human-history hidden>${icon("rotate-ccw")}<span>撤销选择</span></button>`
    : "";
  return ui`<form class="human-question-form human-ask" aria-labelledby="human-question-title">
    <div class="human-bar">
      ${icon("message-circle-question")}<h3 id="human-question-title">${esc(question.question)}</h3>
      ${question.multiple ? `<span class="human-count" data-human-count>${esc(ui`已选 ${part.choices?.length ?? 0} 项`)}</span>` : ""}
      ${undo}${pagesFor(index, total)}${collapse()}
    </div>
    ${steps}
    ${question.context ? `<p class="human-question-context">${esc(question.context)}</p>` : ""}
    ${options.length ? `<div class="human-card-body human-options" role="${question.multiple ? "group" : "radiogroup"}" aria-labelledby="human-question-title">${options.map(option).join("")}</div>` : ""}
    <div class="human-card-footer">
      <p class="human-error" role="status">${esc(error)}</p>
      <label class="human-option-other">${icon("pencil")}<textarea id="human-answer-text" name="human-text" rows="1"
        aria-label="${esc(options.length ? ui("其他回答或补充说明") : ui("你的回答"))}"
        placeholder="${esc(options.length ? ui("其他回答，或补充说明…") : ui("你的回答"))}" ${busy ? "disabled" : ""}>${esc(part.text || "")}</textarea>
        ${options.length ? shortcut(options.length + 1) : ""}</label>
      ${many && step > 0 ? ui`<button class="human-link" type="button" data-human-move="-1" ${busy ? "disabled" : ""}>${icon("chevron-left")}上一题</button>` : ""}
      ${skippable(request, question) ? skipButton(many, busy, part.skipped) : ""}
      ${forward ? ui`<button class="human-submit" type="button" data-human-move="1" ${busy ? "disabled" : ""}>下一题${icon("chevron-right")}</button>` : `<button class="human-submit" type="submit" ${busy || !humanAnswer(request, draft) ? "disabled" : ""}>${busy ? esc(ui("正在提交…")) : esc(ui("发送回答"))}</button>`}
    </div></form>`;
}
export function renderHumanQuestion(
  request,
  draft = {},
  { busy = false, error = "", index = 0, total = 1 } = {}
) {
  if (request.proposal?.kind === "agent")
    return renderAgentProposal(request, draft, { busy, error, index, total });
  if (request.proposal?.kind === "skill")
    return renderSkillProposal(request, draft, { busy, error, index, total });
  if (request.proposal?.kind === "skill_removal")
    return renderSkillRemoval(request, draft, { busy, error, index, total });
  if (request.proposal?.kind === "mcp")
    return renderMcpProposal(request, draft, { busy, error, index, total });
  if (request.proposal?.kind === "mcp_removal")
    return renderMcpRemoval(request, draft, { busy, error, index, total });
  return renderAsk(request, draft, { busy, error, index, total });
}
