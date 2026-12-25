import { formatArtifactSize as size } from "../artifacts.js";
import { createConfirm } from "../ui/confirm-dialog.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { formatStamp } from "../ui/time-format.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { LOCAL } from "./computers.js";
import { truncate } from "./work-title.js";

/**
 * Settings → Storage.
 *
 * What the connected backend's data takes, and the conversations whose Agents
 * left the most files behind, each with a button that deletes those files
 * after a question. Messages and delivered files stay.
 */
const SHOWN = 6;
const PARTS = [
  ["work", "工作文件"],
  ["conversations", "聊天和运行记录"],
  ["cache", "缓存"],
  ["other", "其他"]
];

/** Why the data cannot go to the folder that was picked, by the host's name for it. */
const REFUSALS = {
  same: "数据已经在这个位置了",
  inside: "不能放进数据文件夹自己里面，请选别的位置",
  program: "不能放进 Formicand 的安装文件夹，更新时会被清掉",
  synchronized: "不能放进会自动同步的文件夹（如 iCloud、OneDrive），数据会损坏",
  taken: "这里已经有叫 Formicand 的文件夹了，请选别的位置",
  readonly: "没有权限在这里新建文件夹，请选别的位置",
  network: "不能放到网络磁盘，断网时 Formicand 会打不开",
  removable: "不能放到 U 盘，请选本机磁盘或移动硬盘",
  working: "还有任务在进行，结束后再移动",
  cleaning: "上次移动后，旧位置的数据还没删完，请稍后再试"
};

export function createStorageSettings({ panel, api, identity, computer, onSection, showToast }) {
  /** Only the app on this computer can move this computer's data. */
  const place = window.formicandDesktop?.dataPlace;
  const hint = ui("Agent 干活时下载、安装和生成的文件。清理后聊天和交付的文件都在，接着做时可能要重新下载。");
  panel.innerHTML = ui`<h1 class="settings-page-title">存储空间</h1>
    <div class="settings-panel-body">
      <div class="settings-group"><div class="settings-rows"><div class="space-total" data-space-total></div>
        <div class="settings-row space-place" data-space-place hidden><span class="settings-row-text"><span class="settings-row-name">数据位置</span><span class="settings-row-meta" data-space-path></span></span><button class="settings-outline-button" type="button" data-space-move aria-label="更改数据位置">更改</button></div></div></div>
      <div class="settings-group" data-space-work hidden>
        <div class="settings-group-head"><h2 class="settings-group-title space-head">工作文件<span class="model-info" role="img" aria-label="${esc(hint)}" title="${esc(hint)}">${icon("info")}</span></h2></div>
        <div class="settings-rows" data-space-list></div>
        <p class="list-empty" data-space-empty hidden>没有可清理的文件</p>
      </div>
    </div>`;
  const $ = (selector) => panel.querySelector(selector);
  const confirm = createConfirm();
  let backend;
  let shownComputer;
  /** The data is about to move, from picking a folder until the app has closed. */
  let moving = false;
  let data;
  let failure = "";
  let expanded = false;
  let latest = 0;
  /** The one conversation being checked, asked about or handed over for clearing. */
  let asking;
  /** What was agreed to be deleted, by conversation, until it is said how that ended. */
  const agreedBytes = new Map();
  const painted = new Map();

  const titleOf = (session) => truncate(session.title, 48) || ui("新的对话");
  const path = (taskId = "") => `/api/storage-space${taskId && `/${encodeURIComponent(taskId)}`}`;
  const poll = createVisiblePoll({ run: () => load(), intervalMs: 1000, active: false });

  /**
   * Another computer's figures never show here, and nothing is asked while
   * none is connected. A connection that is only being made again keeps what
   * is on the page, an open question included.
   */
  function follow() {
    const owner = identity();
    if (computer() !== shownComputer || (owner && owner !== backend)) {
      shownComputer = computer();
      backend = owner;
      data = undefined;
      failure = "";
      expanded = false;
      asking = undefined;
      agreedBytes.clear();
      confirm.close();
      poll.setActive(false);
      renderMove();
    }
    return Boolean(owner);
  }

  async function load({ count = false } = {}) {
    if (!follow() || !panel.checkVisibility()) return poll.setActive(false);
    const owner = backend;
    const request = ++latest;
    const current = () => request === latest && owner === backend && panel.checkVisibility();
    try {
      const next = await api(`${path()}${count ? "?count=1" : ""}`);
      if (!current()) return;
      data = next;
      failure = next.error ?? "";
      report();
    } catch (error) {
      if (!current()) return;
      // Whatever was under way is unknown now, until the person looks again.
      if (data) data.measuring = false;
      failure = error?.message || ui("读取失败");
    }
    render();
    poll.setActive(!failure && (data.measuring || data.sessions.some(({ state }) => state === "clearing")));
  }

  /** Say how much each clearing that has ended took away. */
  function report() {
    for (const [taskId, bytes] of agreedBytes) {
      const session = data.sessions.find((entry) => entry.taskId === taskId);
      if (session?.state === "clearing") continue;
      agreedBytes.delete(taskId);
      if (session && !session.left) showToast(ui`已清理 ${size(Math.max(0, bytes - (session.bytes ?? 0)))}`);
    }
  }

  /** Write only what changed, so a look every second neither redraws nor is read aloud again. */
  function paint(selector, html) {
    if (painted.get(selector) === html) return;
    painted.set(selector, html);
    $(selector).innerHTML = html;
  }

  function renderTotal() {
    const { usage, freeBytes } = data ?? {};
    const free = freeBytes === undefined ? "" : `<span>${ui`磁盘剩余 ${size(freeBytes)}`}</span>`;
    const failed = failure
      ? `<div><span class="space-failure">${esc(failure)}</span><button class="settings-outline-button" type="button" data-space-retry>${esc(ui("重试"))}</button></div>`
      : "";
    if (!usage) {
      const head = failure ? ui("没能统计大小") : ui("正在统计…");
      return paint("[data-space-total]", `<div><strong>${esc(head)}</strong>${free}</div>${failed}`);
    }
    const parts = PARTS.map(([key, name]) => ({ key, name: ui(name), bytes: usage[key] }));
    const total = parts.reduce((sum, { bytes }) => sum + bytes, 0);
    paint(
      "[data-space-total]",
      `<div><strong><small>${esc(ui("已用"))}</small>${size(total)}</strong>${free}</div>
      <div class="space-bar" aria-hidden="true">${parts.map(({ key, bytes }) => `<i data-part="${key}" style="flex-grow:${bytes}"></i>`).join("")}</div>
      <div class="space-key">${parts.map(({ key, name, bytes }) => `<span data-part="${key}">${esc(name)}<b>${size(bytes)}</b></span>`).join("")}</div>${failed}`
    );
  }

  function action(session) {
    if (session.state === "working") return `<span class="space-busy">${esc(ui("进行中"))}</span>`;
    const asked = asking?.taskId === session.taskId;
    const label =
      session.state === "clearing" || (asked && asking.agreed)
        ? ui("清理中…")
        : asked
          ? ui("检查中…")
          : ui("清理");
    // One question at a time: a second one would take the place of the first under the pointer.
    return `<button class="settings-outline-button" type="button" data-space-clear aria-label="${esc(`${label} ${titleOf(session)}`)}"${asking || moving || session.state === "clearing" ? " disabled" : ""}>${esc(label)}</button>`;
  }

  function row(session, format) {
    const meta = [
      session.projectName,
      formatStamp(session.updatedAt, format),
      session.archived && ui("已归档")
    ]
      .filter(Boolean)
      .join(" · ");
    const left = session.left?.held
      ? ui("有 {count} 个文件夹正被别的程序占用，没有清理").replace("{count}", session.left.held)
      : session.left && ui`没有清理完：${session.left.error}`;
    return `<div class="settings-row" data-space-task="${esc(session.taskId)}"><span class="settings-row-text"><span class="settings-row-name" title="${esc(session.title)}">${esc(titleOf(session))}</span><span class="settings-row-meta">${esc(meta)}</span>${
      left ? `<span class="space-failure">${esc(left)}</span>` : ""
    }</span><span class="space-size">${size(session.bytes)}</span>${action(session)}</div>`;
  }

  function render() {
    renderTotal();
    renderMove();
    $("[data-space-work]").hidden = !data?.usage;
    if (!data?.usage) return;
    const format = window.formicandPreferences?.format() ?? "relative";
    const sessions = data.sessions
      .filter(({ bytes, state, left }) => bytes || state === "clearing" || left)
      .sort((a, b) => b.bytes - a.bytes);
    // A single one is as short as the row that would stand for it.
    const shown = expanded || sessions.length <= SHOWN + 1 ? sessions : sessions.slice(0, SHOWN);
    const rest = sessions.slice(shown.length);
    const focused = panel.contains(document.activeElement)
      ? document.activeElement.closest("[data-space-task]")?.dataset.spaceTask
      : undefined;
    $("[data-space-empty]").hidden = Boolean(sessions.length);
    $("[data-space-list]").hidden = !sessions.length;
    paint(
      "[data-space-list]",
      shown.map((session) => row(session, format)).join("") +
        (rest.length
          ? `<div class="settings-row"><span class="space-more">${esc(ui("其余 {count} 个会话").replace("{count}", rest.length))}</span><span class="space-size">${size(rest.reduce((sum, { bytes }) => sum + bytes, 0))}</span><button class="settings-outline-button" type="button" data-space-expand>${esc(ui("展开"))}</button></div>`
          : "")
    );
    if (focused && document.activeElement === document.body) focusRow(focused);
  }

  const movable = () => Boolean(place) && computer() === LOCAL;
  /** The size decides which disks have room, so a first count comes before the choice. */
  const renderMove = () => {
    const counting = !failure && !data?.usage && (!data || data.measuring);
    $("[data-space-place]").hidden = !movable();
    $("[data-space-move]").disabled = moving || Boolean(asking) || counting;
  };
  async function showPlace() {
    renderMove();
    if (!movable()) return;
    const text = $("[data-space-path]");
    text.textContent = text.title = await place.current();
  }

  function refusal({ refused, detail }) {
    if (refused === "space") return ui`这个磁盘只剩 ${size(detail)}，放不下`;
    if (refused === "format") return ui`这个磁盘的格式（${detail || "—"}）存不了 Formicand 的数据`;
    return ui(REFUSALS[refused]);
  }

  async function changePlace(button) {
    if (moving || asking) return;
    moving = true;
    render();
    let closing = false;
    const here = () => panel.checkVisibility() && movable();
    try {
      const bytes = data?.usage ? Object.values(data.usage).reduce((sum, part) => sum + part, 0) : 0;
      const choice = await place.choose(bytes);
      if (choice.refused) return showToast(refusal(choice));
      if (!choice.target || !here()) return;
      const agreed = await confirm.ask({
        title: ui`把数据移到「${choice.target}」？`,
        copy: bytes
          ? ui`共 ${size(bytes)}。Formicand 会先关闭再移动，移完自动打开。中途断电或出错，数据仍在原来的位置。`
          : ui("Formicand 会先关闭再移动，移完自动打开。中途断电或出错，数据仍在原来的位置。"),
        okLabel: ui("移动并重新打开"),
        harmless: true
      });
      if (!agreed || !here()) return;
      const answer = await place.move(choice.target);
      // The app closes now; nothing here may be asked of it any more.
      closing = !answer.refused;
      if (!closing) showToast(refusal(answer));
    } catch (error) {
      showToast(error?.message || ui("没能移动数据"));
    } finally {
      if (!closing) {
        moving = false;
        render();
        if (document.activeElement === document.body && panel.checkVisibility())
          button.focus({ preventScroll: true });
      }
    }
  }

  const focusRow = (taskId) =>
    (
      $(`[data-space-task="${CSS.escape(taskId)}"] button:enabled`) ?? $("[data-space-list] button:enabled")
    )?.focus({ preventScroll: true });

  async function clear(taskId) {
    const session = data?.sessions.find((entry) => entry.taskId === taskId);
    if (!session || asking || moving) return;
    const owner = backend;
    const mine = { taskId, agreed: false };
    asking = mine;
    const current = () => asking === mine && owner === backend;
    render();
    try {
      const { bytes, unsaved, unchecked } = await api(path(taskId));
      if (!current() || !panel.checkVisibility()) return;
      const warning = [
        unsaved &&
          ui("里面有 {count} 份代码副本带着没保存的改动，删掉后找不回来。").replace("{count}", unsaved),
        unchecked && ui("没法确认 {count} 份代码副本的改动是否都保存过。").replace("{count}", unchecked)
      ]
        .filter(Boolean)
        .join(" ");
      const agreed = await confirm.ask({
        title: ui`清理「${titleOf(session)}」？`,
        copy: ui`会永久删除 Agent 在这个会话里下载和生成的 ${size(bytes)} 文件。聊天和交付的文件都会留下，但聊天里直接指向这些文件的链接会打不开。`,
        warning,
        cautious: Boolean(warning),
        okLabel: ui`清理 ${size(bytes)}`
      });
      if (!agreed || !current()) return;
      mine.agreed = true;
      render();
      await api(path(taskId), { method: "POST", json: { unsaved, unchecked } });
      if (current()) agreedBytes.set(taskId, bytes);
    } catch (error) {
      if (current()) showToast(error?.message || ui("清理失败"));
    } finally {
      if (current()) {
        asking = undefined;
        await load();
        // The button was disabled meanwhile, which let go of the focus.
        if (document.activeElement === document.body && panel.checkVisibility()) focusRow(taskId);
      }
    }
  }

  panel.addEventListener("click", (event) => {
    if (event.target.closest("[data-space-expand]")) {
      expanded = true;
      render();
      $("[data-space-list]").children[SHOWN].querySelector("button")?.focus({ preventScroll: true });
    } else if (event.target.closest("[data-space-move]")) {
      void changePlace(event.target.closest("[data-space-move]"));
    } else if (event.target.closest("[data-space-retry]")) {
      failure = "";
      render();
      void load({ count: true });
    } else if (event.target.closest("[data-space-clear]"))
      void clear(event.target.closest("[data-space-task]").dataset.spaceTask);
  });
  onSection("storage", () => {
    follow();
    expanded = false;
    render();
    void showPlace().catch((error) => console.warn("Could not read where the data is", error));
    void load({ count: true });
  });
  return {
    dispose() {
      confirm.close();
      poll.dispose();
    }
  };
}
