import { icon } from "./icons.js";
import { ui } from "./language.js";
import { escapeHtml as esc } from "./html.js";
import { replyTime } from "./time-format.js";

const MINUTE = 60_000;
const RUNNING = new Set(["sending", "queued", "starting", "working", "unknown"]);

/** Which part of the list a job belongs to: it waits for the owner, it is under way, or it is over. */
export const jobStage = ({ state }) =>
  state === "asking" ? "asking" : RUNNING.has(state) ? "running" : "ended";

const minutes = (ms) => {
  const total = Math.max(1, Math.floor(ms / MINUTE));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return [hours && ui`${hours} 小时`, (rest || !hours) && ui`${rest} 分钟`].filter(Boolean).join(" ");
};

const ENDED = {
  done: "已完成",
  failed: "没做完",
  stopped: "已停止",
  undelivered: "没送到",
  gone: "会话已删除"
};

/**
 * How long a job has been worked on, or took the last time: from when it was
 * taken up after its sending, its wait in line or its last end. A question in
 * the middle does not start it anew.
 */
export function jobDuration(job, now = Date.now()) {
  if (!job.steps.some((step) => step.what === "working")) return "";
  let at = job.createdAt;
  let anew = false;
  for (const step of job.steps) {
    const breaks = ["sent", "queued"].includes(step.what) || Object.hasOwn(ENDED, step.what);
    if (anew && !breaks) ({ at } = step);
    anew = breaks;
  }
  return minutes((jobStage(job) === "ended" ? Date.parse(job.updatedAt) : now) - Date.parse(at));
}

const time = (at) => replyTime(Date.parse(at)).short;

/** One job's state in a few words; `away` when its computer cannot be asked now. */
export function jobStatus(job, { away = false, now = Date.now() } = {}) {
  if (job.state === "asking") return ui("等你处理");
  if (ENDED[job.state]) return ui(ENDED[job.state]);
  if (away) return ui("电脑不在线");
  if (job.state === "sending") return ui("正在送达");
  if (job.state === "queued") return job.position ? ui`排队第 ${job.position}` : ui("排队中");
  if (job.state === "unknown") return ui("读不到状态");
  const took = jobDuration(job, now);
  return took ? ui`进行中 · ${took}` : ui("正在开始");
}

/** The same at the end of a narrow row, where the mark before it already says which kind it is. */
export function jobMeta(job, { away = false, now = Date.now() } = {}) {
  if (jobStage(job) === "asking")
    return time(job.steps.findLast((step) => step.what === "asking")?.at ?? job.updatedAt);
  if (job.state === "done") return time(job.updatedAt);
  const took = !away && job.state === "working" && jobDuration(job, now);
  if (took) return took;
  return jobStatus(job, { away, now });
}

const spinner =
  '<formicand-spinner class="ui-spinner" data-state="running" aria-hidden="true"></formicand-spinner>';
const dot = '<i class="queen-job-dot"></i>';

export function jobMark(job, { away = false } = {}) {
  const inside =
    job.state === "asking"
      ? dot
      : job.state === "done"
        ? icon("circle-check")
        : ["failed", "undelivered"].includes(job.state)
          ? icon("circle-alert")
          : ["stopped", "gone"].includes(job.state)
            ? icon("ban")
            : job.state === "queued" || job.state === "unknown" || away
              ? icon("clock")
              : spinner;
  return `<span class="queen-job-mark is-${esc(job.state)}" aria-hidden="true">${inside}</span>`;
}

/** The computer a job is on and the project it is in. */
export const jobPlace = (job, mark) =>
  `<span class="queen-job-place">${mark}<span>${esc(job.computerName)}</span><i aria-hidden="true">·</i><span>${esc(job.projectName)}</span></span>`;

/** The jobs a turn sent out, under what Queen said about them; each opens in the side panel. */
export function jobsCard(jobs, { mark, away, now }) {
  if (!jobs.length) return "";
  return `<div class="queen-jobs">${jobs
    .map((job) => {
      const gone = away(job);
      return `<button type="button" class="queen-job-row" data-queen-job="${esc(job.id)}" data-view-key="job:${esc(job.id)}">${jobMark(job, { away: gone })}<span class="queen-job-copy"><strong>${esc(job.title)}</strong>${jobPlace(job, mark(job))}</span><span class="queen-job-state is-${esc(job.state)}">${esc(jobStatus(job, { away: gone, now }))}</span>${icon("chevron-right")}</button>`;
    })
    .join("")}</div>`;
}

/** What happened at a step, as a line of the job's course. */
export function stepLine(step, job, first) {
  const { what, text = "" } = step;
  if (what === "sent") return ui("派给{name}").replace("{name}", () => job.computerName);
  if (what === "queued") return ui("排队等空位");
  if (what === "working") return first ? ui("开始做") : ui("继续做");
  if (what === "asking") return ui`提问：${text}`;
  if (what === "answered") return ui`Queen 回答：${text}`;
  if (what === "message") return ui`Queen 补充：${text}`;
  if (what === "unknown") return ui("读不到状态");
  const ended = ui(ENDED[what]);
  return text ? ui`${ended}：${text}` : ended;
}

/** The course of a job, oldest first; the last line is where it stands. */
export function jobCourse(job, { away = false } = {}) {
  const first = job.steps.findIndex((step) => step.what === "working");
  return `<ol class="queen-course">${job.steps
    .map((step, index) => {
      const last = index === job.steps.length - 1;
      const now = last && jobStage(job) !== "ended";
      const failed = ["failed", "undelivered"].includes(step.what);
      const mark = now
        ? jobMark(job, { away })
        : `<span class="queen-job-mark ${failed ? "is-failed" : "is-past"}" aria-hidden="true">${icon(failed ? "circle-alert" : ["stopped", "gone"].includes(step.what) ? "ban" : "check")}</span>`;
      return `<li data-view-key="step:${esc(step.at)}:${index}"${now ? ' aria-current="step"' : ""}>${mark}<span><strong>${esc(stepLine(step, job, index === first))}</strong><time datetime="${esc(step.at)}">${esc(time(step.at))}</time></span></li>`;
    })
    .join("")}</ol>`;
}

const day = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());

/** Entries, newest first, under the day they belong to. */
export function byDay(entries, atOf, now = new Date()) {
  const groups = [];
  for (const entry of entries) {
    const days = (day(now) - day(new Date(atOf(entry)))) / 86_400_000;
    const name = days <= 0 ? ui("今天") : days === 1 ? ui("昨天") : days < 7 ? ui("最近 7 天") : ui("更早");
    if (groups.at(-1)?.name === name) groups.at(-1).entries.push(entry);
    else groups.push({ name, entries: [entry] });
  }
  return groups;
}
