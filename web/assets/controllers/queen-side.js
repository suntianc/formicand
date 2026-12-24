import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { animateLayout } from "../ui/motion.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { sessionDate } from "../ui/time-format.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { cardAction, fileSymbol } from "../ui/attachment-cards.js";
import { byDay, jobCourse, jobDuration, jobMark, jobMeta, jobPlace, jobStage } from "../ui/queen-jobs.js";
import { formatArtifactSize } from "../artifacts.js";
import { renderMarkdown } from "../markdown.js";
import { computerIcon } from "../ui/computer-usage.js";

const CLOSED_KEY = "formicand.queen-pane-closed";
/** Durations count in minutes. */
const TICK_MS = 30_000;
/** How often the words of a job being worked on are read again while it is open. */
const REPLY_MS = 15_000;

const newest = (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

/**
 * The panel beside Queen's conversation: what she has going on the owner's
 * computers, and the files she made. A job opens to its course and to what
 * Maestro last said; doing something about it happens in its own session, on
 * its own computer.
 *
 * On a wide window the panel is a column and stays as the owner left it; on a
 * narrower one it is a drawer that starts closed.
 */
export function createQueenSide({
  pane,
  toggle,
  layout,
  request,
  /** What this window knows of a paired computer, by device id; undefined for one no longer paired. */
  computerOf,
  /** Go to a job's session, on whichever computer it is. */
  openSession,
  /** Bring previews and thumbnails to markup just drawn. */
  hydrate = () => {},
  storage = globalThis.localStorage
}) {
  const wide = window.matchMedia("(min-width: 1280px)");
  const head = pane.querySelector("[data-queen-head]");
  const body = pane.querySelector("[data-queen-body]");
  const foot = pane.querySelector("[data-queen-foot]");
  let jobs = new Map();
  let outputs = [];
  let offered = { jobs: false, outputs: false };
  let tab = "jobs";
  /** The job open in the panel, and what Maestro last said in it. */
  let detail = null;
  let visible = false;
  let drawer = false;
  let opener;
  let closed = false;
  try {
    closed = storage?.getItem(CLOSED_KEY) === "1";
    // eslint-disable-next-line no-restricted-syntax -- 受限浏览器读取 localStorage 会抛出，右侧栏按默认展开
  } catch {
    /* The panel starts open. */
  }

  const away = (job) => !computerOf(job.computer)?.online;
  const mark = (job) => computerIcon(computerOf(job.computer) ?? {});
  const available = () => offered.jobs || offered.outputs;
  const isOpen = () => visible && available() && (wide.matches ? !closed : drawer);
  const asking = () => [...jobs.values()].filter((job) => jobStage(job) === "asking").length;

  /* ---------------------------------------------------------------- markup */

  function row(job) {
    const gone = away(job);
    return `<button type="button" class="queen-side-row" data-queen-job="${esc(job.id)}" data-view-key="job:${esc(job.id)}">${jobMark(job, { away: gone })}<span class="queen-job-copy"><strong>${esc(job.title)}</strong>${jobPlace(job, mark(job))}</span><span class="queen-side-meta">${esc(jobMeta(job, { away: gone }))}</span></button>`;
  }

  const question = (job) => job.questions?.[0]?.parts[0]?.question ?? "";

  function waiting(job) {
    const go = canGo(job)
      ? `<button type="button" class="app-button is-primary" data-queen-go="${esc(job.id)}">${ui("去处理")}${icon("arrow-up-right")}</button>`
      : "";
    return `<div class="queen-ask" data-view-key="job:${esc(job.id)}"><button type="button" class="queen-ask-open" data-queen-job="${esc(job.id)}"><strong>${esc(job.title)}</strong><time>${esc(jobMeta(job))}</time>${jobPlace(job, mark(job))}</button><div class="queen-ask-foot"><span>${esc(question(job))}</span>${go}</div></div>`;
  }

  const group = (name, inside, key = name) =>
    `<section class="queen-side-group" data-view-key="group:${esc(key)}"><h3>${esc(name)}</h3>${inside}</section>`;
  const nothing = (symbol, text) => `<div class="queen-side-empty">${icon(symbol)}<p>${esc(text)}</p></div>`;

  function jobsMarkup() {
    const listed = [...jobs.values()];
    if (!listed.length) return nothing("activity", ui("还没有派出去的活"));
    const of = (stage) => listed.filter((job) => jobStage(job) === stage);
    const ask = of("asking").sort(newest);
    const running = of("running");
    // Those in line come after those at work, in the order they will start.
    const line = (job) => (job.state === "queued" ? (job.position ?? Infinity) : 0);
    running.sort((left, right) => line(left) - line(right) || newest(left, right));
    const ended = byDay(of("ended").sort(newest), (job) => job.updatedAt);
    return [
      ask.length ? group(ui("等你处理"), ask.map(waiting).join(""), "asking") : "",
      running.length ? group(ui("进行中"), running.map(row).join(""), "running") : "",
      ...ended.map(({ name, entries }) =>
        group(name === ui("今天") ? ui("今天结束") : name, entries.map(row).join(""), name)
      )
    ].join("");
  }

  function outputsMarkup() {
    if (!outputs.length) return nothing("file-text", ui("她做好的文件会出现在这里"));
    return byDay(outputs, (file) => file.at)
      .map(({ name, entries }) =>
        group(
          name,
          entries
            .map((file) => {
              const { tag, attrs } = cardAction(file, true);
              const hint = file.path ? file.name : ui("超过 20 MB，请到 Queen 所在的电脑上打开");
              return `<${tag} class="queen-side-row queen-output" title="${esc(hint)}" data-view-key="file:${esc(file.path ?? file.name)}" ${attrs}>${fileSymbol(file)}<span class="queen-job-copy"><strong>${esc(file.name)}</strong><small>${esc(formatArtifactSize(file.size))}</small></span><span class="queen-side-meta">${esc(clock(file.at, name))}</span></${tag}>`;
            })
            .join("")
        )
      )
      .join("");
  }
  /** Under a day's name the hour says more than the day again. */
  function clock(at, group) {
    const date = new Date(at);
    if (group !== ui("昨天")) return sessionDate(at);
    return sessionDate(at, date);
  }

  /** Whether there is a session to go to, on a computer that is still the owner's. */
  const canGo = (job) => Boolean(job.taskId && computerOf(job.computer) && job.state !== "gone");

  function detailMarkup(job) {
    const asked = (job.questions ?? [])
      .flatMap(({ parts }) => parts)
      .map(
        ({ question, context }) =>
          `<div class="queen-asked"><strong>${esc(question)}</strong>${context ? `<p>${esc(context)}</p>` : ""}</div>`
      )
      .join("");
    const took = jobDuration(job);
    const said = detail.error
      ? `<p class="queen-side-problem">${icon("circle-alert")}${esc(detail.error)}</p>`
      : detail.reply
        ? `<section class="queen-reply" data-view-key="reply"><h3>${esc(ui("Maestro 说"))}</h3><div class="markdown-body">${renderMarkdown(detail.reply, { linkify: true })}</div></section>`
        : "";
    return `<div class="queen-detail" data-view-key="detail:${esc(job.id)}"><p class="queen-detail-place">${jobPlace(job, mark(job))}${took ? `<i aria-hidden="true">·</i><span>${esc(took)}</span>` : ""}</p>${asked}${jobCourse(job, { away: away(job) })}${said}</div>`;
  }

  function goMarkup(job) {
    if (!canGo(job)) return "";
    const computer = computerOf(job.computer);
    if (!computer.online)
      return `<button type="button" class="app-button is-primary" disabled>${esc(ui`${computer.name} 不在线`)}</button>`;
    const ask = job.state === "asking";
    const label = computer.local
      ? ask
        ? ui("去处理")
        : ui("打开会话")
      : ask
        ? ui("去{name}处理").replace("{name}", () => computer.name)
        : ui("在{name}打开").replace("{name}", () => computer.name);
    return `<button type="button" class="app-button is-primary" data-queen-go="${esc(job.id)}">${esc(label)}${icon("arrow-up-right")}</button>`;
  }

  /* ---------------------------------------------------------------- paint */

  function tabButton(id, name, count = 0) {
    const chosen = tab === id;
    return `<button type="button" role="tab" id="queen-tab-${id}" data-queen-tab="${id}" data-view-key="tab:${id}" aria-selected="${chosen}" aria-controls="queen-pane-body" tabindex="${chosen ? 0 : -1}">${esc(name)}${count ? `<span class="queen-tab-count" aria-label="${esc(ui`${count} 等你处理`)}">${count}</span>` : ""}</button>`;
  }

  function paint() {
    const open = isOpen();
    toggle.hidden = !visible || !available();
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("has-news", !open && asking() > 0);
    const label = open ? ui("收起右侧栏") : ui("展开右侧栏");
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
    layout.toggleAttribute("data-queen-pane", open);
    pane.inert = !open;
    follow();
    if (!open) return;
    if (!offered[tab]) tab = offered.jobs ? "jobs" : "outputs";
    const job = detail && jobs.get(detail.id);
    if (!job) detail = null;
    pane.classList.toggle("is-detail", Boolean(job));
    const close = `<button type="button" class="requirement-panel-close" data-queen-close data-view-key="close" aria-label="${esc(ui("收起右侧栏"))}" title="${esc(ui("收起右侧栏"))}">${icon("close")}</button>`;
    reconcileMarkup(
      head,
      job
        ? `<button type="button" class="queen-back" data-queen-back data-view-key="back" aria-label="${esc(ui("返回"))}" title="${esc(ui("返回"))}">${icon("chevron-left")}</button><h2 data-view-key="title" title="${esc(job.title)}">${esc(job.title)}</h2>${close}`
        : `<div class="ui-segmented queen-tabs" role="tablist" data-view-key="tabs" aria-label="${esc(ui("Queen 右侧栏"))}">${offered.jobs ? tabButton("jobs", ui("动态"), asking()) : ""}${offered.outputs ? tabButton("outputs", ui("产出")) : ""}</div>${close}`
    );
    if (job) body.removeAttribute("aria-labelledby");
    else body.setAttribute("aria-labelledby", `queen-tab-${tab}`);
    reconcileMarkup(body, job ? detailMarkup(job) : tab === "jobs" ? jobsMarkup() : outputsMarkup());
    const go = job ? goMarkup(job) : "";
    foot.hidden = !go;
    reconcileMarkup(foot, go);
    if (!job && tab === "outputs") hydrate(body);
  }

  /* ---------------------------------------------------------------- opening */

  function setOpen(open, { animate = true } = {}) {
    if (open === isOpen()) return;
    const change = () => {
      if (wide.matches) {
        closed = !open;
        try {
          storage?.setItem(CLOSED_KEY, closed ? "1" : "0");
          // eslint-disable-next-line no-restricted-syntax -- 存储被禁用或配额耗尽时，开合只保留在本次会话
        } catch {
          /* Keep the choice for this session only. */
        }
      } else drawer = open;
      paint();
    };
    const inside = pane.contains(document.activeElement);
    if (open) opener = document.activeElement;
    if (animate && wide.matches) animateLayout(change, { part: "queen" });
    else change();
    if (open && !wide.matches) focusFirst();
    else if (!open && inside)
      (opener?.isConnected && opener !== document.body ? opener : toggle).focus({ preventScroll: true });
  }
  const focusFirst = () => head.querySelector('button:not([tabindex="-1"])')?.focus({ preventScroll: true });

  toggle.addEventListener("click", () => setOpen(!isOpen()));
  const floating = () => !wide.matches && isOpen();
  document.addEventListener("pointerdown", (event) => {
    if (
      floating() &&
      !event.target.closest(
        '#queen-pane, #queen-pane-toggle, [data-queen-job], dialog[open], [role="dialog"], .modal-backdrop'
      )
    )
      setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !floating()) return;
    if (!pane.contains(event.target)) return;
    event.preventDefault();
    setOpen(false);
  });
  wide.addEventListener("change", () => {
    drawer = false;
    paint();
  });

  /* ---------------------------------------------------------------- a job */

  async function readReply() {
    const mine = detail;
    const job = mine && jobs.get(mine.id);
    // What an offline computer said last cannot be asked for; what was read stays.
    if (!job || away(job)) return;
    // How the job stood when it was asked; a later question's answer is the one that counts.
    mine.readAt = job.updatedAt;
    const reading = (mine.reading = {});
    const current = () => mine === detail && mine.reading === reading;
    try {
      const { reply } = await request(`/jobs/${encodeURIComponent(job.id)}/reply`);
      if (!current()) return;
      detail.reply = reply ?? "";
      detail.error = "";
    } catch (error) {
      if (!current()) return;
      // One that has been read stays; it is read again soon.
      if (!detail.reply) detail.error = error.message;
    }
    paint();
  }
  const replies = createVisiblePoll({ run: readReply, intervalMs: REPLY_MS, active: false });
  const ticks = createVisiblePoll({ run: paint, intervalMs: TICK_MS, active: false });
  /** Read and count only while someone can see it. */
  function follow() {
    const open = isOpen();
    const job = open && detail && jobs.get(detail.id);
    replies.setActive(Boolean(job) && jobStage(job) !== "ended");
    if (job) {
      // Read anew once it stands otherwise than when it was read, or its computer is back.
      if (away(job)) detail.readAt = undefined;
      else if (detail.readAt !== job.updatedAt) void readReply();
    }
    ticks.setActive(open && [...jobs.values()].some((entry) => jobStage(entry) === "running"));
  }

  function show(id) {
    if (!jobs.has(id)) return;
    const back = detail === null ? body.scrollTop : detail.back;
    detail = { id, reply: "", error: "", back };
    if (isOpen()) paint();
    else setOpen(true);
    body.scrollTop = 0;
    head.querySelector("[data-queen-back]")?.focus({ preventScroll: true });
  }
  function back() {
    const { id, back: top } = detail;
    detail = null;
    paint();
    body.scrollTop = top;
    body.querySelector(`[data-queen-job="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }

  function choose(next) {
    tab = next;
    paint();
    body.scrollTop = 0;
    head.querySelector(`[data-queen-tab="${next}"]`)?.focus({ preventScroll: true });
  }

  pane.addEventListener("click", (event) => {
    const to = (name) => event.target.closest(`[data-queen-${name}]`);
    if (to("close")) setOpen(false);
    else if (to("back")) back();
    else if (to("go")) void openSession(jobs.get(to("go").dataset.queenGo));
    else if (to("tab")) choose(to("tab").dataset.queenTab);
    else if (to("job")) show(to("job").dataset.queenJob);
  });
  head.addEventListener("keydown", (event) => {
    if (!event.target.closest('[role="tab"]') || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const next = ["jobs", "outputs"].find((id) => id !== tab && offered[id]);
    if (!next) return;
    event.preventDefault();
    choose(next);
  });

  return {
    /** Draw it again: what it shows of the computers may have changed. */
    paint,
    /** Whether Queen's conversation is on screen. */
    setVisible(next) {
      visible = next;
      drawer = false;
      if (!next) detail = null;
      paint();
    },
    /** What this Queen offers; an older one has no such panel. */
    setOffered(next) {
      offered = next;
      paint();
    },
    /** Take one of her events; answers whether the jobs changed. */
    event(value) {
      if (value.type === "jobs") jobs = new Map(value.jobs.map((job) => [job.id, job]));
      else if (value.type === "job") jobs.set(value.job.id, value.job);
      else if (value.type === "job-gone") jobs.delete(value.job);
      else if (value.type === "outputs") outputs = value.outputs;
      else return false;
      paint();
      return value.type !== "outputs";
    },
    reset() {
      jobs = new Map();
      outputs = [];
      detail = null;
      offered = { jobs: false, outputs: false };
      paint();
    },
    show,
    asking,
    running: () => [...jobs.values()].some((job) => jobStage(job) === "running"),
    /** The jobs with these ids that are still kept, and how to show them. */
    pick: (ids) => ids.map((id) => jobs.get(id)).filter(Boolean),
    look: () => ({ mark, away, now: Date.now() })
  };
}
