import { selectListRow } from "../ui/list-view.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { systemMark, usageMarkup } from "../ui/computer-usage.js";
import { escapeHtml as esc } from "../ui/html.js";
import { formatStamp } from "../ui/time-format.js";
import { createModal } from "../ui/modal.js";
import { openRenameDialog } from "../ui/rename-dialog.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { agentOffers } from "./personal-agent-client.js";
import { canUpgrade, updateNote } from "./personal-agent-update.js";
import { createComputerQuotas } from "./queen-quotas.js";
import { installModelForm, modelGroupMarkup, presetFor } from "./personal-agent-model.js";
import {
  bindServiceList,
  listMatches,
  restoreKeys,
  searchSummary,
  serviceListMarkup,
  servicesHeading,
  showServices
} from "./search-services-view.js";
import {
  AVATAR_PRESETS,
  avatarMarkup,
  avatarSources,
  presetSources,
  selectedAvatar
} from "./personal-agent-avatar.js";

const row = (label, value) =>
  `<div class="settings-row"><span class="settings-row-label">${label}</span><span class="pa-settings-value">${value}</span></div>`;

/** The pages of the menu, top to bottom; a page needs its feature on the Agent, when it names one. */
const SECTIONS = [
  { id: "model", feature: "model", icon: "cpu", name: "模型" },
  { id: "search", feature: "search", icon: "search", name: "搜索" },
  { id: "devices", feature: "devices", icon: "monitor-smartphone", name: "设备" },
  { id: "connection", icon: "shield-check", name: "连接" },
  { id: "version", icon: "package", name: "版本" },
  { id: "profile", feature: "profile", icon: "palette", name: "个性化" },
  { id: "memory", feature: "memory", icon: "brain", name: "记忆" }
];

const USAGE_POLL_MS = 5_000;
const INSTRUCTIONS_LIMIT = 4000;
/** An uploaded picture is cut to a square this wide before it is sent. */
const AVATAR_SIZE = 256;
/** The longest data URL the Agent takes for a picture, as `agent/profile.ts` sets it. */
const AVATAR_LIMIT = 48 * 1024;

/** A picked file as a small square picture, centred, ready to send. */
async function avatarImage(file) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_SIZE;
  canvas.height = AVATAR_SIZE;
  canvas
    .getContext("2d")
    .drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_SIZE,
      AVATAR_SIZE
    );
  bitmap.close();
  for (const quality of [0.85, 0.7, 0.5]) {
    const url = canvas.toDataURL("image/webp", quality);
    if (url.length <= AVATAR_LIMIT) return url;
  }
  throw new Error(ui("这张图片压缩后仍然太大，换一张试试"));
}

/**
 * The personal Agent's settings page: a menu of its pages on the left and the
 * chosen one filling the rest. Its avatar and instructions, its memories, its
 * model, the devices paired with it, how this desktop reaches it and its
 * version are read from and written to the Agent over the link; its API key
 * is only ever sent, never shown.
 */
export function installPersonalAgentSettings({
  host,
  client,
  openPairing,
  onChanged,
  onProfile = () => {},
  version = () => ({}),
  upgrade = () => Promise.resolve(),
  /** The computer a paired device is, as this window reaches it. */
  computerOf = () => undefined,
  /** Asks the Formicand on a paired device. */
  askComputer,
  showToast
}) {
  const panel = document.querySelector('[data-settings-panel="personal-agent"]');
  const navItem = document.querySelector('[data-settings-section="personal-agent"]');
  if (!panel || !navItem) return { open: () => {} };
  navItem.hidden = !client.available;
  let generation = 0;
  let modelReading = 0;
  let section = SECTIONS[0].id;
  /** What the Agent last said; null where it has not answered yet. */
  let status = null;
  let devices = null;
  /** What each computer last said of its CPU, memory and disk, by device id. */
  const usage = new Map();
  const usagePoll = createVisiblePoll({
    // Leaving the page ends the reads; painting it again starts them.
    run: () =>
      panel.querySelector("[data-pa-device]")?.checkVisibility() ? readUsage() : usagePoll.setActive(false),
    intervalMs: USAGE_POLL_MS,
    active: false
  });
  const quotas = createComputerQuotas({ panel, ask: askComputer, showToast });
  /** The computers she can send jobs to whose Formicand can be asked now. */
  const askable = () =>
    offers("jobs") ? devices.devices.filter(({ id }) => computerOf(id)?.controllable) : [];
  /** Those whose numbers are on the page. */
  let asked = "";
  /** Undefined while reading, null if unavailable. */
  let model;
  let profile = null;
  let memory = null;
  /** The avatar and instructions as edited and not yet saved. */
  let profileDraft = null;
  /** Undefined while reading, null if unavailable. */
  let search;
  /** Keys typed on the search page and not yet saved, by service; a repaint puts them back. */
  let searchTyped = {};
  let searchSaving = false;
  /** Counts reads and saves of the search settings; an answer older than the last is dropped. */
  let searchReading = 0;
  /** The memory page: the search, the memory open in the editor and what is typed into it. */
  const memoryView = { query: "", editing: null };

  const confirmPanel = document.createElement("div");
  confirmPanel.className = "modal-backdrop app-dialog-backdrop";
  confirmPanel.hidden = true;
  confirmPanel.innerHTML = ui`<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="pa-confirm-title"><h2 id="pa-confirm-title" data-pa-confirm-title></h2><p class="skill-confirm-copy" data-pa-confirm-copy></p><div class="modal-actions dialog-actions"><button class="app-button is-secondary" type="button" data-pa-confirm-cancel>取消</button><button class="app-button is-danger" type="button" data-pa-confirm-ok></button></div></section>`;
  document.body.append(confirmPanel);
  const confirmModal = createModal(confirmPanel, confirmPanel.querySelector("[data-pa-confirm-cancel]"));
  let confirmAction;
  confirmPanel.querySelector("[data-pa-confirm-ok]").addEventListener("click", () => {
    const action = confirmAction;
    confirmAction = undefined;
    confirmModal.close();
    void action?.();
  });
  /** Ask before an action that cuts a device off, drops a pairing or deletes a memory. */
  function confirm({ title, copy, okLabel }, action) {
    confirmPanel.querySelector("[data-pa-confirm-title]").textContent = title;
    confirmPanel.querySelector("[data-pa-confirm-copy]").textContent = copy;
    confirmPanel.querySelector("[data-pa-confirm-ok]").textContent = okLabel;
    confirmAction = action;
    confirmModal.open();
    confirmPanel.querySelector("[data-pa-confirm-ok]").focus();
  }

  /* ---------------------------------------------------------------- pages */

  /** An Agent on another version is only asked about its version; one that has not said yet is asked everything. */
  function offers(feature) {
    const { agentStatus, mismatch } = version();
    return !mismatch && (!agentStatus || agentOffers(agentStatus, feature));
  }

  const shown = () => SECTIONS.filter((item) => !item.feature || offers(item.feature));

  function current() {
    const pages = shown();
    return pages.find((item) => item.id === section) ?? pages[0];
  }

  /** Each page's line under its name in the menu, and whether its dot is green or amber. */
  function summary(id) {
    const agent = status?.agent;
    if (id === "profile") return { sub: ui("头像 · 自定义提示词") };
    if (id === "memory") return { sub: memory ? ui`${memory.memories.length} 条` : "" };
    if (id === "devices") return { sub: devices ? ui`${devices.devices.length} 台设备` : "" };
    if (id === "search") return { sub: search ? searchSummary(search) : "" };
    if (id === "model") {
      const saved = model?.model;
      if (!model) return { sub: "" };
      if (!saved || !model.hasKey) return { sub: ui("尚未配置"), dot: "warn" };
      const provider = presetFor(saved.baseUrl)?.name;
      return { sub: [provider && ui(provider), saved.model].filter(Boolean).join(" · "), dot: "ok" };
    }
    if (id === "connection") {
      if (agent?.connected) return { sub: ui("已连接 · 端到端加密"), dot: "ok" };
      return { sub: agent?.closed ?? ui("未连接"), dot: "warn" };
    }
    const { agentStatus, mismatch, update } = version();
    if (!agentStatus) return { sub: "" };
    if (mismatch || update?.latest)
      return { sub: `${agentStatus.version} · ${mismatch ? ui("需要升级") : ui("有新版本")}`, dot: "warn" };
    return { sub: agentStatus.version };
  }

  function menuMarkup() {
    const open = current();
    return shown()
      .map((item) => {
        const { sub, dot } = summary(item.id);
        return `<li><button type="button" class="pa-menu-row" title="${esc(sub)}" data-pa-section="${item.id}" aria-current="${item === open}">${esc(ui(item.name))}<span class="sr-only">${esc(sub)}</span>${dot ? `<span class="provider-dot is-${dot}" aria-hidden="true"></span>` : ""}</button></li>`;
      })
      .join("");
  }

  /** A page's title row: its mark, name and one line, then its actions. */
  function detailHead(id, sub, actions = "", { live = false } = {}) {
    const item = SECTIONS.find((entry) => entry.id === id);
    const line = sub || live ? `<small${live ? ' role="status"' : ""}>${esc(sub ?? "")}</small>` : "";
    return `<div class="pa-detail-head"><span class="pa-detail-title"><h2>${esc(ui({ devices: "已配对设备", connection: "连接详情", version: "当前版本", profile: "显示", model: "可用模型", search: "联网搜索" }[id] ?? item.name))}</h2>${line}</span><span class="settings-row-spacer"></span>${actions}</div>`;
  }

  const muted = (text) => `<p class="pa-settings-muted">${esc(text)}</p>`;

  function connectionMarkup() {
    const agent = status.agent;
    return `${detailHead("connection", summary("connection").sub)}<div class="settings-group"><div class="settings-rows">${row(ui("主机地址"), `${esc(agent.host ?? "127.0.0.1")}:${esc(agent.port)}`)}${row(ui("主机指纹"), `<code>${esc(agent.fingerprint)}</code>`)}${row(ui("本机设备指纹"), `<code>${esc(status.device?.fingerprint ?? "")}</code>`)}${row(ui("配对时间"), esc(formatStamp(agent.pairedAt, "absolute")))}</div></div>${ui`<div class="settings-group"><div class="settings-rows"><div class="settings-row pa-danger-row"><span class="settings-row-copy"><span><strong>断开并取消配对</strong><small>请 Queen 移除这台设备，再删掉本机保存的配对。Queen 上的会话和数据不受影响。</small></span></span><button type="button" class="app-button is-danger" data-pa-forget>取消配对</button></div></div></div>`}`;
  }

  /** The Agent's version and its upgrades, as the conversation page last heard them. */
  function versionMarkup() {
    const { agentStatus, mismatch, update, upgrading } = version();
    if (!agentStatus) return `${detailHead("version")}${muted(ui("连上 Queen 后显示。"))}`;
    const chip = mismatch === "agent" ? `<span class="settings-chip is-warn">${ui("需要升级")}</span>` : "";
    let note = upgrading ? ui("正在升级，完成后自动重连") : updateNote(update);
    if (mismatch === "client") note = ui("这台电脑上的 Formicand 需要先升级");
    else if (!upgrading && update && !update.automatic && update.reason)
      note = [note, ui`它不能自己升级：${update.reason}`].filter(Boolean).join(" · ");
    const actions =
      update && !upgrading
        ? `<span class="pa-version-actions"><button type="button" class="app-button is-secondary" data-pa-update-check${update.state === "checking" || update.state === "downloading" ? " disabled" : ""}>${ui("检查更新")}</button>${canUpgrade(update) ? `<button type="button" class="app-button is-primary" data-pa-upgrade>${esc(ui`升级到 ${update.latest.version}`)}</button>` : ""}</span>`
        : "";
    const auto =
      update?.automatic && !mismatch
        ? `<div class="settings-row"><span class="settings-row-label" id="pa-update-auto-label">${ui("自动升级")}</span><button class="ui-switch" type="button" role="switch" data-pa-update-auto aria-checked="${update.auto}" aria-labelledby="pa-update-auto-label"></button></div>`
        : "";
    return `${detailHead("version", note, actions, { live: true })}<div class="settings-group" data-pa-version><div class="settings-rows">${row("Formicand Queen", `${esc(agentStatus.version)}${chip}`)}${auto}</div></div>`;
  }

  /** Whether a device is connected now; an older Queen does not say. */
  function presence(device) {
    if (typeof device.online !== "boolean") return "";
    return `<span class="pa-presence"><i class="pa-dot${device.online ? " is-online" : ""}" aria-hidden="true"></i>${ui(device.online ? "在线" : "离线")}</span>`;
  }

  function devicesMarkup() {
    if (!devices) return `${detailHead("devices")}${muted(ui("连上 Queen 后显示。"))}`;
    const self = status.device?.fingerprint;
    const listed = [...devices.devices].sort((left, right) => (right.id === self) - (left.id === self));
    const measured = offers("device-resources");
    const counted = new Set(askable().map(({ id }) => id));
    const named = offers("device-names");
    const rows = listed.map((device) => {
      const mine = device.id === self;
      const meta = `${mine ? `<span class="pa-device-self">${ui("当前设备")}</span> · ` : ""}${device.kind === "server" ? `${ui("服务器")} · ` : ""}<code>${esc(device.id)}</code> · ${esc(ui`配对于 ${formatStamp(device.pairedAt, "absolute")}`)}`;
      const revoke = mine
        ? ""
        : `<button type="button" class="app-button is-secondary pa-revoke" data-pa-revoke="${esc(device.id)}" data-pa-revoke-name="${esc(device.name)}">${ui("撤销")}</button>`;
      const rename = named
        ? `<button type="button" class="pa-rename" data-pa-rename="${esc(device.id)}" aria-label="${esc(ui`重命名 ${device.name}`)}" title="${esc(ui("重命名"))}">${icon("pencil")}</button>`
        : "";
      return `<div class="settings-row pa-device" data-pa-device="${esc(device.id)}"><span class="pa-device-mark">${deviceMark(device.id)}</span><span class="settings-row-copy"><span><strong>${esc(device.name)}${rename}${presence(device)}</strong><small>${meta}</small></span></span>${measured && device.online ? `<span class="pa-usage">${usageMarkup(usage.get(device.id))}</span>` : ""}${revoke}${counted.has(device.id) ? quotas.markup(device.id) : ""}</div>`;
    });
    return `${detailHead("devices", summary("devices").sub)}<div class="settings-group"><div class="settings-rows pa-devices">${rows.join("")}</div></div>`;
  }

  const deviceMark = (id) => systemMark(usage.get(id)?.system) || icon("laptop");

  /** Ask each computer online how busy it is, and change only its own figures as it answers. */
  async function readUsage() {
    if (!devices || !offers("device-resources")) return;
    const online = devices.devices.filter((device) => device.online);
    await Promise.allSettled(
      online.map(async ({ id }) => {
        try {
          usage.set(id, await client.request(`/devices/${encodeURIComponent(id)}/resources`));
          // eslint-disable-next-line no-restricted-syntax -- 读不到时这一行显示「—」，下一轮轮询再问
        } catch {
          // Old figures would pass for current ones; its system does not change.
          usage.set(id, { system: usage.get(id)?.system });
        }
        const row = panel.querySelector(`[data-pa-device="${CSS.escape(id)}"]`);
        const meters = row?.querySelector(".pa-usage");
        if (!meters) return;
        meters.innerHTML = usageMarkup(usage.get(id));
        row.querySelector(".pa-device-mark").innerHTML = deviceMark(id);
      })
    );
  }

  function modelMarkup() {
    if (model === undefined)
      return `${detailHead("model", "")}<div class="fetch-loading" role="status"><formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner>${esc(ui("正在读取模型列表…"))}</div>`;
    return modelGroupMarkup(model, {
      canList: offers("model-list"),
      head: (actions) => detailHead("model", summary("model").sub, actions)
    });
  }

  function searchMarkup() {
    if (search === undefined)
      return `${detailHead("search", "")}<div class="fetch-loading" role="status"><formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner>${esc(ui("正在读取搜索设置…"))}</div>`;
    if (!search) return `${detailHead("search")}${muted(ui("没能读取 Queen 的搜索设置。"))}`;
    const hint = ui(
      "搜索词会同时发给开着的服务。读网页先在本机读，读不到再交给它们。改动在当前一轮结束后生效。"
    );
    const master = `<span class="model-info" role="img" aria-label="${esc(hint)}" title="${esc(hint)}">${icon("info")}</span><button type="button" class="ui-switch" role="switch" data-pa-search-enabled aria-checked="${search.enabled}" aria-label="${esc(ui("联网搜索"))}"${search.managedByEnvironment ? " disabled" : ""}></button>`;
    const note = search.managedByEnvironment
      ? muted(ui("搜索服务由 Queen 的启动环境指定，请在那里修改。"))
      : "";
    return `${detailHead("search", servicesHeading(search), master)}${note}<div class="pa-search" data-pa-search>${serviceListMarkup(search.services, "pa-search")}</div>`;
  }

  /** Put the saved state and the typed keys into the search page, drawn now or before. */
  function showSearch() {
    const list = panel.querySelector("[data-pa-search]");
    if (!list || !search) return;
    const locked = searchSaving || search.managedByEnvironment;
    showServices(list, search, { locked });
    const master = panel.querySelector("[data-pa-search-enabled]");
    master.setAttribute("aria-checked", String(search.enabled));
    master.disabled = locked;
    panel.querySelector("[data-pa-detail] .pa-detail-head small").textContent = servicesHeading(search);
    restoreKeys(list, searchTyped);
  }

  function profileMarkup() {
    if (!profile) return `${detailHead("profile")}${muted(ui("连上 Queen 后显示。"))}`;
    const draft = profileDraft ?? profile;
    const selected = selectedAvatar(draft);
    const tile = (id, sources, label) =>
      `<button type="button" class="pa-avatar-tile" role="radio" aria-checked="${selected === id}" data-pa-avatar="${id}" aria-label="${esc(label)}" title="${esc(label)}">${avatarMarkup(sources)}</button>`;
    const tiles = [
      draft.image ? tile("image", { light: draft.image, dark: draft.image }, ui("上传的图片")) : "",
      ...AVATAR_PRESETS.map((id, index) =>
        tile(id, presetSources(id), index ? ui`蚂蚁 ${index}` : ui("Queen 默认头像"))
      )
    ].join("");
    const hint = ui("Queen 每次回复都会照这里写的做，比如怎么称呼你、回答的习惯、哪些事要先问你。");
    return ui`<form class="pa-profile" data-pa-profile novalidate>${detailHead("profile", "")}
      <details class="pa-avatar-field">
        <summary><span id="pa-avatar-label">头像</span><span class="pa-avatar-current">${avatarMarkup(avatarSources(draft))}</span>${icon("chevron-right")}</summary>
        <div class="pa-avatar-row">
          <div class="pa-avatar-grid" role="radiogroup" aria-labelledby="pa-avatar-label"><button type="button" class="pa-avatar-tile is-upload" data-pa-avatar-upload aria-label="上传图片" title="上传图片">${icon("image-plus")}</button>${tiles}</div>
          <input type="file" accept="image/png,image/jpeg,image/webp" data-pa-avatar-file hidden>
        </div>
      </details>
      <div class="settings-row pa-name-row"><span class="settings-row-label">名称</span><span class="pa-settings-value">Queen</span></div>
      <div class="pa-field">
        <div class="pa-field-title-row"><label class="pa-field-title" for="pa-instructions">自定义提示词</label><span class="model-info" role="img" aria-label="${esc(hint)}" title="${esc(hint)}">${icon("info")}</span></div>
        <div class="pa-instructions">
          <textarea id="pa-instructions" data-pa-instructions maxlength="${INSTRUCTIONS_LIMIT}" spellcheck="false">${esc(draft.instructions)}</textarea>
          <small class="pa-count" data-pa-count>${draft.instructions.length} / ${INSTRUCTIONS_LIMIT}</small>
        </div>
      </div>
      <button type="submit" class="app-button is-primary" data-pa-profile-save>保存</button>
    </form>`;
  }

  function memoryRows() {
    if (!memory) return `<li class="skill-empty">${esc(ui("正在读取…"))}</li>`;
    const query = memoryView.query.trim().toLowerCase();
    const listed = memory.memories.filter(
      (entry) => !query || entry.name.includes(query) || entry.description.toLowerCase().includes(query)
    );
    if (!listed.length)
      return `<li class="skill-empty">${esc(query ? ui("没有找到") : ui("还没有记忆"))}</li>`;
    const open = memoryView.editing?.saved;
    return listed
      .map(
        (entry) =>
          `<li><button type="button" class="pa-memory-row" data-pa-memory="${esc(entry.name)}" aria-current="${entry.name === open}"><span class="pa-memory-row-top"><span class="pa-memory-desc">${esc(entry.description)}</span><span class="pa-memory-date">${esc(formatStamp(entry.updatedAt))}</span></span><span class="pa-memory-name">${esc(entry.name)}</span></button></li>`
      )
      .join("");
  }

  function memoryEditor() {
    const editing = memoryView.editing;
    if (!editing) return "";
    if (editing.loading) return muted(ui("正在读取…"));
    const saved = editing.saved && memory?.memories.find((entry) => entry.name === editing.saved);
    const title = editing.saved
      ? `<h3 class="pa-memory-title">${esc(editing.saved)}</h3>${saved ? `<span class="skill-tag">${esc(formatStamp(saved.updatedAt, "absolute"))}</span>` : ""}`
      : `<input class="pa-memory-name-input" data-pa-memory-name aria-label="${esc(ui("名称"))}" placeholder="${esc(ui("名称：小写字母、数字和连字符"))}" maxlength="64" spellcheck="false" autocomplete="off" value="${esc(editing.name)}">`;
    return ui`<form class="agent-form pa-memory-form" data-pa-memory-form novalidate>
      <div class="pa-memory-head">${title}<span class="settings-row-spacer"></span>${editing.saved ? `<button type="button" class="app-button is-danger" data-pa-memory-delete>${icon("trash")}<span>${ui("删除")}</span></button>` : ""}<button type="submit" class="app-button is-primary">${ui("保存")}</button></div>
      <div class="mcp-field"><label for="pa-memory-description">一句话说明</label><input id="pa-memory-description" data-pa-memory-description maxlength="150" autocomplete="off" value="${esc(editing.description)}"></div>
      <div class="mcp-field pa-memory-body"><label for="pa-memory-body">正文</label><textarea id="pa-memory-body" data-pa-memory-body maxlength="4000">${esc(editing.body)}</textarea></div>
    </form>`;
  }

  function memoryMarkup() {
    const sub = memory ? ui`${memory.memories.length} / ${memory.limit} 条` : "";
    const actions = `<label class="skill-search pa-memory-search">${icon("search")}<input type="search" data-pa-memory-search placeholder="${esc(ui("搜索记忆"))}" aria-label="${esc(ui("搜索记忆"))}" value="${esc(memoryView.query)}"></label><button type="button" class="app-button is-secondary" data-pa-memory-new>${icon("plus")}<span>${ui("新建")}</span></button>`;
    return `${detailHead("memory", sub, actions)}<div class="pa-memory"><ul class="pa-memory-list" data-pa-memory-list aria-label="${esc(ui("记忆列表"))}">${memoryRows()}</ul><div class="pa-memory-editor" data-pa-memory-editor>${memoryEditor()}</div></div>`;
  }

  const DETAILS = {
    profile: profileMarkup,
    memory: memoryMarkup,
    model: modelMarkup,
    search: searchMarkup,
    devices: devicesMarkup,
    connection: connectionMarkup,
    version: versionMarkup
  };

  /* ---------------------------------------------------------------- paint */

  function head() {
    return '<h1 class="settings-page-title pa-settings-head">Queen</h1>';
  }

  function connection() {
    const agent = status.agent;
    const name = agent.host || ui("本机");
    return `<div class="pa-identity">${avatarMarkup(avatarSources(profile), "pa-settings-avatar")}<div><strong>${esc(name)}</strong><small>Queen · ${esc(agent.connected ? ui("已连接") : ui("未连接"))}</small></div></div>`;
  }

  function paint() {
    panel.innerHTML = `${head()}<div class="pa-settings-body"><nav aria-label="${esc(ui("Queen 设置"))}"><ul data-pa-menu>${menuMarkup()}</ul></nav>${connection()}<div class="pa-detail" data-pa-detail>${DETAILS[current().id]()}</div></div>`;
    if (current().id === "model") modelForm.shown();
    if (current().id === "search") showSearch();
    watchUsage();
  }

  function watchUsage() {
    if (current().id !== "devices" || !devices) return;
    // Starting it again asks at once, so a computer that just came online has its figures.
    usagePoll.setActive(false);
    usagePoll.setActive(true);
    const ids = askable().map(({ id }) => id);
    asked = ids.join();
    quotas.watch(ids);
  }
  /** A computer that can be asked now, or no longer, gains or loses its numbers. */
  function computersChanged() {
    if (!devices || panel.hidden || !status?.agent || current().id !== "devices") return;
    if (
      asked !==
      askable()
        .map(({ id }) => id)
        .join()
    )
      paintDetail();
  }

  function paintMenu() {
    const menu = panel.querySelector("[data-pa-menu]");
    if (!menu) return;
    const focused = menu.contains(document.activeElement);
    menu.innerHTML = menuMarkup();
    if (focused) menu.querySelector('[aria-current="true"]')?.focus();
  }

  function paintDetail() {
    const detail = panel.querySelector("[data-pa-detail]");
    if (!detail) return;
    detail.innerHTML = DETAILS[current().id]();
    panel.querySelector(".pa-identity").outerHTML = connection();
    if (current().id === "model") modelForm.shown();
    if (current().id === "search") showSearch();
    watchUsage();
  }

  function paintMemory({ list = true, editor = true } = {}) {
    if (current().id !== "memory") return;
    if (list) {
      const rows = panel.querySelector("[data-pa-memory-list]");
      if (rows) rows.innerHTML = memoryRows();
    }
    if (editor) {
      const box = panel.querySelector("[data-pa-memory-editor]");
      if (box) box.innerHTML = memoryEditor();
    }
  }

  function unpaired() {
    if (status.problem)
      return ui`<div class="settings-group"><div class="pa-settings-problem" role="alert">${icon("triangle-alert")}<span>${esc(status.problem)}</span></div><div class="settings-rows"><div class="settings-row pa-danger-row"><span class="settings-row-copy"><span><strong>重置这台设备的配对</strong><small>旧的配对记录改名留作备份，这台设备会生成新的密钥。Queen 上的旧设备需要在那边移除。</small></span></span><button type="button" class="app-button is-danger" data-pa-reset>重置</button></div></div></div>`;
    return ui`<div class="settings-group pa-settings-empty"><p>Queen 是你的常驻个人助手，换台设备也能接着聊。</p><button type="button" class="app-button is-primary" data-pa-pair>${icon("plus")}接入 Queen</button></div>`;
  }

  /* ---------------------------------------------------------------- data */

  async function loadMemory() {
    const mine = generation;
    const read = await client.request("/memory");
    if (mine !== generation) return;
    memory = read;
    if (!memoryView.editing && memory.memories.length) void openMemory(memory.memories[0].name);
  }

  async function loadModel({ repaint = false } = {}) {
    const mine = ++modelReading;
    model = undefined;
    try {
      const saved = await client.request("/model");
      if (mine !== modelReading) return;
      model = saved;
    } catch (error) {
      if (mine !== modelReading) return;
      model = null;
      showToast(error.message);
    }
    if (repaint) {
      paintMenu();
      if (current().id === "model") paintDetail();
    }
  }

  async function loadSearch() {
    const mine = ++searchReading;
    search = undefined;
    try {
      const read = await client.request("/search");
      if (mine === searchReading) search = read;
    } catch (error) {
      if (mine !== searchReading) return;
      search = null;
      throw error;
    }
  }

  /** Show the search settings as they are now, as the page opens again: a service may be resting. */
  async function refreshSearch() {
    if (searchSaving) return;
    const mine = ++searchReading;
    try {
      const read = await client.request("/search");
      if (mine !== searchReading) return;
      search = read;
    } catch (error) {
      if (mine === searchReading) showToast(error.message);
      return;
    }
    repaintSearch();
  }

  /** The menu's line, and the page in place when its rows are already there, so open rows stay open. */
  function repaintSearch() {
    paintMenu();
    if (current().id !== "search") return;
    const list = panel.querySelector("[data-pa-search]");
    if (list && search && listMatches(list, search.services)) showSearch();
    else paintDetail();
  }

  /** One change from the search page; it lands when the brain starts its next turn. */
  async function saveSearch(input, done) {
    if (searchSaving || !search || search.managedByEnvironment) return;
    searchSaving = true;
    // A read already on its way may answer from before this save.
    searchReading++;
    const mine = generation;
    showSearch();
    try {
      const saved = await client.request("/search", { method: "PUT", body: input });
      if (mine !== generation) return;
      search = saved;
      // A saved or cleared key leaves its field.
      for (const [id, change] of Object.entries(input.services ?? {}))
        if (change.apiKey !== undefined || change.clearApiKey) delete searchTyped[id];
      done?.();
    } catch (error) {
      if (mine !== generation) return;
      showToast(error.message);
    } finally {
      if (mine === generation) {
        searchSaving = false;
        repaintSearch();
      }
    }
  }

  function showUnpaired() {
    usagePoll.setActive(false);
    quotas.reset();
    usage.clear();
    devices = null;
    profile = null;
    memory = null;
    search = undefined;
    searchTyped = {};
    profileDraft = null;
    memoryView.editing = null;
    panel.innerHTML = `${head()}<div class="pa-settings-plain">${unpaired()}</div>`;
  }

  async function render() {
    const mine = ++generation;
    // A save or a read still on its way belongs to the page drawn before; this one reads anew.
    searchSaving = false;
    searchReading++;
    modelReading++;
    model = undefined;
    if (panel.querySelector("[data-pa-model]")) paintDetail();
    try {
      const next = await client.status();
      if (mine !== generation) return;
      status = next;
    } catch (error) {
      if (mine !== generation) return;
      panel.innerHTML = `${head()}<div class="pa-settings-plain"><p class="dialog-error" role="alert">${esc(error.message)}</p></div>`;
      return;
    }
    if (!status.agent) {
      showUnpaired();
      return;
    }
    paint();
    /** One part of the page; an answer for a page drawn before this one is dropped. */
    const load = (path, keep) =>
      client.request(path).then((value) => {
        if (mine === generation) keep(value);
      });
    const results = await Promise.allSettled([
      offers("devices") ? load("/devices", (value) => (devices = value)) : null,
      offers("model") ? loadModel() : null,
      offers("search") ? loadSearch() : null,
      offers("profile") ? load("/profile", (value) => (profile = value)) : null,
      offers("memory") ? loadMemory() : null
    ]);
    if (mine !== generation) return;
    const refreshed = await client.status();
    if (mine !== generation) return;
    status = refreshed;
    // The pairing can be removed elsewhere while the pages load.
    if (!status.agent) {
      showUnpaired();
      return;
    }
    // The owner may already be editing a freshly loaded model while other pages finish loading.
    if (current().id === "model" && panel.querySelector("[data-pa-model]")) paintMenu();
    else paint();
    const failed = results.find((result) => result.status === "rejected");
    if (failed) showToast(failed.reason.message);
  }

  async function openMemory(name) {
    memoryView.editing = { saved: name, loading: true };
    paintMemory();
    try {
      const { memory: record } = await client.request(`/memory/${encodeURIComponent(name)}`);
      if (memoryView.editing?.saved !== name) return;
      memoryView.editing = { saved: name, name, description: record.description, body: record.body };
    } catch (error) {
      if (memoryView.editing?.saved !== name) return;
      memoryView.editing = null;
      showToast(error.message);
    }
    paintMemory();
  }

  async function saveMemory(form) {
    const editing = memoryView.editing;
    const name = editing.saved ?? editing.name.trim();
    if (!name) {
      showToast(ui("先给记忆起个名称"));
      form.querySelector("[data-pa-memory-name]")?.focus();
      return;
    }
    try {
      await client.request(`/memory/${encodeURIComponent(name)}`, {
        method: "PUT",
        body: { description: editing.description, body: editing.body }
      });
      memoryView.editing = { ...editing, saved: name, name };
      memory = await client.request("/memory");
      paintMenu();
      paintDetail();
      showToast(ui("已保存，Queen 下次启动时读到"), { tone: "success" });
    } catch (error) {
      showToast(error.message);
    }
  }

  async function saveProfile() {
    const draft = profileDraft ?? profile;
    const body = { avatar: draft.avatar, instructions: draft.instructions };
    if (draft.image && draft.image !== profile.image) body.image = draft.image;
    const button = panel.querySelector("[data-pa-profile-save]");
    if (button) button.disabled = true;
    try {
      const instructionsChanged = draft.instructions.trim() !== profile.instructions;
      profile = await client.request("/profile", { method: "PUT", body });
      profileDraft = null;
      onProfile(profile);
      paint();
      showToast(instructionsChanged ? ui("已保存，提示词在当前一轮结束后生效") : ui("已保存"), {
        tone: "success"
      });
    } catch (error) {
      showToast(error.message);
    } finally {
      if (button?.isConnected) button.disabled = false;
    }
  }

  /** Repaint what follows the version as updates move: the menu's line and the version page. */
  function refreshVersion() {
    if (panel.hidden || !status?.agent) return;
    paintMenu();
    if (current().id === "version") paintDetail();
  }

  /** The devices as they come and go; before the page has read them there is nothing to update. */
  function setDevices(list) {
    if (!devices) return;
    devices = { ...devices, devices: list };
    if (panel.hidden || !status?.agent) return;
    paintMenu();
    if (current().id === "devices") paintDetail();
  }

  async function updateAction(path, method, body) {
    try {
      await client.request(path, { method, body });
      onChanged();
    } catch (error) {
      showToast(error.message);
    }
  }

  const modelForm = installModelForm(panel, {
    client,
    showToast,
    onSaved: async () => {
      await render();
      onChanged();
    }
  });

  /* ---------------------------------------------------------------- events */

  bindServiceList(panel, {
    save: (input, done) => void saveSearch(input, done),
    status: () => search,
    onKeySaved: (label) => {
      showToast(ui`${label} 的密钥已保存，当前一轮结束后生效`, { tone: "success" });
    }
  });

  panel.addEventListener("input", (event) => {
    const target = event.target;
    if (target.matches("[data-pa-instructions]")) {
      profileDraft = { ...(profileDraft ?? profile), instructions: target.value };
      panel.querySelector("[data-pa-count]").textContent = `${target.value.length} / ${INSTRUCTIONS_LIMIT}`;
    } else if (target.matches("[data-pa-memory-search]")) {
      memoryView.query = target.value;
      paintMemory({ editor: false });
    } else if (target.matches("[data-pa-search] [data-service-key]")) {
      searchTyped[target.closest("[data-service]").dataset.service] = target.value;
    } else if (memoryView.editing && target.closest("[data-pa-memory-form]")) {
      if (target.matches("[data-pa-memory-name]")) memoryView.editing.name = target.value;
      if (target.matches("[data-pa-memory-description]")) memoryView.editing.description = target.value;
      if (target.matches("[data-pa-memory-body]")) memoryView.editing.body = target.value;
    }
  });

  panel.addEventListener("change", (event) => {
    const input = event.target.closest("[data-pa-avatar-file]");
    const file = input?.files?.[0];
    if (!file) return;
    input.value = "";
    avatarImage(file)
      .then((image) => {
        profileDraft = { ...(profileDraft ?? profile), avatar: "image", image };
        paintDetail();
      })
      .catch((error) => showToast(error.message || ui("没能读取这张图片")));
  });

  panel.addEventListener("submit", (event) => {
    if (event.target.closest("[data-pa-profile]")) {
      event.preventDefault();
      void saveProfile();
    } else if (event.target.closest("[data-pa-memory-form]")) {
      event.preventDefault();
      void saveMemory(event.target);
    }
  });

  panel.addEventListener("click", (event) => {
    const searchSwitch = event.target.closest("[data-pa-search-enabled]");
    if (searchSwitch) {
      const on = searchSwitch.getAttribute("aria-checked") !== "true";
      searchSwitch.setAttribute("aria-checked", String(on));
      void saveSearch({ enabled: on });
      return;
    }
    const page = event.target.closest("[data-pa-section]");
    if (page) {
      section = page.dataset.paSection;
      if (section === "model") void loadModel({ repaint: true });
      if (section === "search" && search !== undefined) void refreshSearch();
      selectListRow(page.closest("[data-pa-menu]"), page);
      paintDetail();
      return;
    }
    if (event.target.closest("[data-pa-avatar-upload]")) {
      panel.querySelector("[data-pa-avatar-file]").click();
      return;
    }
    const avatar = event.target.closest("[data-pa-avatar]");
    if (avatar) {
      profileDraft = { ...(profileDraft ?? profile), avatar: avatar.dataset.paAvatar };
      for (const tile of panel.querySelectorAll("[data-pa-avatar]"))
        tile.setAttribute("aria-checked", String(tile === avatar));
      panel.querySelector(".pa-avatar-current").innerHTML = avatarMarkup(avatarSources(profileDraft));
      return;
    }
    const remembered = event.target.closest("[data-pa-memory]");
    if (remembered) {
      void openMemory(remembered.dataset.paMemory);
      return;
    }
    if (event.target.closest("[data-pa-memory-new]")) {
      memoryView.editing = { saved: null, name: "", description: "", body: "" };
      paintMemory();
      panel.querySelector("[data-pa-memory-name]")?.focus();
      return;
    }
    if (event.target.closest("[data-pa-memory-delete]")) {
      const name = memoryView.editing.saved;
      confirm(
        {
          title: ui`删除记忆 ${name}？`,
          copy: ui("删除后 Queen 不再记得这件事，无法恢复。"),
          okLabel: ui("删除")
        },
        async () => {
          try {
            await client.request(`/memory/${encodeURIComponent(name)}`, { method: "DELETE" });
            memoryView.editing = null;
            await loadMemory();
            paintMenu();
            paintDetail();
            showToast(ui("已删除"));
          } catch (error) {
            showToast(error.message);
          }
        }
      );
      return;
    }
    if (event.target.closest("[data-pa-pair]")) {
      openPairing();
      return;
    }
    if (event.target.closest("[data-pa-update-check]")) {
      void updateAction("/update/check", "POST");
      return;
    }
    const autoSwitch = event.target.closest("[data-pa-update-auto]");
    if (autoSwitch) {
      const auto = autoSwitch.getAttribute("aria-checked") !== "true";
      autoSwitch.setAttribute("aria-checked", String(auto));
      void updateAction("/update", "PUT", { auto });
      return;
    }
    if (event.target.closest("[data-pa-upgrade]")) {
      if (version().busy)
        confirm(
          {
            title: ui("现在升级 Queen？"),
            copy: ui("它正在处理的这一轮会被打断，升级后自动重启。"),
            okLabel: ui("打断并升级")
          },
          () => upgrade({ confirmed: true })
        );
      else void upgrade({ confirmed: true });
      return;
    }
    const rename = event.target.closest("[data-pa-rename]");
    if (rename) {
      const { id, name, hostName = name } = devices.devices.find(({ id }) => id === rename.dataset.paRename);
      openRenameDialog({
        title: ui("重命名设备"),
        label: ui("设备名称"),
        value: name,
        maxLength: 64,
        placeholder: hostName,
        async save(to) {
          await client.request(`/devices/${encodeURIComponent(id)}/name`, {
            method: "PUT",
            body: { name: to }
          });
          await render();
        }
      });
      return;
    }
    const revoke = event.target.closest("[data-pa-revoke]");
    if (revoke) {
      confirm(
        {
          title: ui`撤销 ${revoke.dataset.paRevokeName}？`,
          copy: ui("这台设备会立刻断开，之后要用新的配对码重新配对。"),
          okLabel: ui("撤销")
        },
        async () => {
          try {
            await client.request(`/devices/${encodeURIComponent(revoke.dataset.paRevoke)}`, {
              method: "DELETE"
            });
            await render();
          } catch (error) {
            showToast(error.message);
          }
        }
      );
      return;
    }
    if (event.target.closest("[data-pa-forget]")) {
      confirm(
        {
          title: ui("取消和 Queen 的配对？"),
          copy: ui("Queen 会移除这台设备，本机保存的配对也会删除。之后要用新的配对码重新配对。"),
          okLabel: ui("取消配对")
        },
        async () => {
          try {
            const { removed } = await client.forget();
            if (!removed) showToast(ui("已取消配对"), { detail: ui("Queen 上线后会自动移除这台设备") });
            model = null;
            onChanged();
            await render();
          } catch (error) {
            showToast(error.message);
          }
        }
      );
      return;
    }
    if (event.target.closest("[data-pa-reset]")) {
      confirm(
        {
          title: ui("重置这台设备的配对？"),
          copy: ui("旧的配对记录改名留作备份，这台设备会生成新的密钥。"),
          okLabel: ui("重置")
        },
        async () => {
          try {
            await client.reset();
            onChanged();
            await render();
          } catch (error) {
            showToast(error.message);
          }
        }
      );
    }
  });

  host.onSection("personal-agent", () => void render());

  return {
    open: (id = SECTIONS[0].id) => {
      section = id;
      host.open("personal-agent");
    },
    refresh: () => {
      if (!panel.hidden) void render();
    },
    refreshVersion,
    setDevices,
    computersChanged
  };
}
