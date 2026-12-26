import { agentDisplayName } from "./agent-names.js";
import { article, countText, english, firstString, join, list, rows, shortDate } from "./tool-content.js";
import { ui } from "./ui/language.js";
import { record } from "./tool-diagnostics.js";

const live = new Set([
  "queued",
  "leased",
  "running",
  "waiting",
  "pending",
  "working",
  "in_progress",
  "starting",
  "sending"
]);
const done = new Set(["succeeded", "completed", "done", "finished"]);
const bad = new Set(["failed", "timed_out", "error"]);
const tone = (status) => (live.has(status) ? "live" : bad.has(status) ? "bad" : "");
const statusText = (value) => {
  if (done.has(value)) return ui("完成");
  if (value === "timed_out") return ui("超时");
  if (bad.has(value)) return ui("失败");
  if (value === "unpaired") return ui("已取消配对");
  if (value === "undelivered") return ui("未送达");
  if (value === "gone") return ui("任务已删除");
  if (value === "queued") return ui("排队中");
  if (value === "paused") return ui("已暂停");
  if (value === "cancelled") return ui("已取消");
  if (value === "stopped") return ui("已停止");
  if (value === "waiting" || value === "needs_input" || value === "asking") return ui("等待中");
  return live.has(value) ? ui("进行中") : ui("状态未知");
};

function displayName(entry, detail) {
  const id = firstString(entry.agentId, entry.targetAgentId);
  const callId = firstString(entry.callId, entry.targetCallId);
  const known = [...list(detail?.progress?.agents), ...list(detail?.coordination?.calls)].find((agent) =>
    callId ? agent.callId === callId : id && agent.agentId === id
  );
  const agentId = id || firstString(known?.agentId);
  return firstString(
    entry.name,
    entry.agentName,
    known?.name,
    agentId && agentDisplayName(agentId),
    ui("子助手")
  );
}

function elapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.floor(ms / 1000);
  const mins = Math.floor(seconds / 60);
  return english
    ? `${mins ? mins + "m " : ""}${seconds % 60}s`
    : (mins ? `${mins} 分 ` : "") + `${seconds % 60} 秒`;
}

function agentRows(items, ctx, waiting) {
  if (!ctx.includeDetails) return;
  // Preserve the recorded order within each group. Do not sort the live model.
  const priority = (agent) =>
    live.has(agent.status) || agent.callbackPending === true ? 0 : bad.has(agent.status) ? 1 : 2;
  return rows(
    items
      .slice()
      .sort((a, b) => priority(a) - priority(b))
      .map((agent) => {
        const role = agent.role === "reviewer" ? ui("审查") : agent.role === "executor" ? ui("执行") : "";
        const time = elapsed(agent.elapsedMs);
        const running = live.has(agent.status);
        const description = bad.has(agent.status)
          ? firstString(agent.error, agent.reason, agent.task)
          : waiting
            ? firstString(agent.task, agent.result)
            : running
              ? firstString(agent.lastActivity, agent.task)
              : "";
        const side =
          agent.callbackPending === true
            ? ui("结果待接收")
            : !waiting && time && (done.has(agent.status) || agent.status === "running")
              ? running
                ? time
                : english
                  ? `Took ${time}`
                  : `用时 ${time}`
              : statusText(agent.status);
        return {
          agentId: firstString(agent.agentId),
          taskId: ctx.taskId,
          icon: "bot",
          title: displayName(agent, ctx.detail),
          note: join(role, Number.isSafeInteger(agent.turns) && countText(agent.turns, "轮", "turn")),
          side,
          tone: tone(agent.status),
          description
        };
      }),
    { limit: 4, unit: "个", noun: "subagent" }
  );
}

function progressCounts(items, summary) {
  const count = (key, fallback) => (Number.isSafeInteger(summary?.[key]) ? summary[key] : fallback);
  const running =
    count("running", items.filter((item) => live.has(item.status) && item.status !== "queued").length) +
    count("queued", items.filter((item) => item.status === "queued").length);
  const failed =
    count("failed", items.filter((item) => item.status === "failed").length) +
    count("timedOut", items.filter((item) => item.status === "timed_out").length);
  const completed = count("succeeded", items.filter((item) => done.has(item.status)).length);
  const cancelled = count("cancelled", items.filter((item) => item.status === "cancelled").length);
  return join(
    running && (english ? `${running} active` : `${running} 个进行中`),
    failed && (english ? `${failed} failed` : `${failed} 个失败`),
    completed && (english ? `${completed} completed` : `${completed} 个完成`),
    cancelled && (english ? `${cancelled} cancelled` : `${cancelled} 个已取消`)
  );
}

function progress(ctx) {
  const { name, result, detail, hint, status, statusLabel } = ctx;
  const data = result.data;
  const waiting = name === "wait_for_subagents";
  const team = name === "get_subagent_status";
  const coordination = name === "get_task_status" ? data.coordination : data;
  const entries = team ? data.agents : coordination?.calls;
  const items = list(entries);
  if (waiting) {
    const pending = Array.isArray(data.pending) ? data.pending : [];
    const pendingCall = items.find((call) => pending.includes(call.callId));
    const active = firstString(
      hint?.pendingName,
      pendingCall && displayName(pendingCall, detail),
      pending.length === 1 && displayName({ callId: pending[0] }, detail)
    );
    const subject =
      status === "waiting" && pending.length === 1 && active
        ? english
          ? `${active} is still working`
          : `${active} 仍在进行`
        : status === "waiting" && pending.length
          ? english
            ? `${pending.length} still active`
            : `${pending.length} 个仍在进行`
          : statusLabel;
    if (!ctx.completed && !items.length) return;
    return { subject, hasDetails: items.length > 0, sections: [agentRows(items, ctx, true)] };
  }
  if (!Array.isArray(entries) && !hint?.progress && !data.task?.status && !hint?.taskStatus) return;
  const counts = progressCounts(items, data.summary ?? hint?.progress);
  const subject = team
    ? counts || (items.length ? countText(items.length, "个", "subagent") : ui("没有子助手"))
    : join(statusText(data.task?.status ?? hint?.taskStatus), counts);
  return { subject, hasDetails: items.length > 0, sections: [agentRows(items, ctx, false)] };
}

function review({ name, args, result }) {
  const data = result.data;
  if (data.submitted !== true) return;
  if (name === "submit_review") {
    const findings = list(args.findings);
    const required = data.blocking ?? findings.filter((item) => item.blocking).length;
    const verdict = firstString(data.verdict, args.verdict);
    return {
      subject:
        verdict === "pass" ? ui("通过") : verdict === "changes_requested" ? ui("需要修改") : ui("已提交"),
      summary: required ? (english ? `${required} must be fixed` : `${required} 项必须改`) : "",
      sections: [
        article(args.summary),
        rows(
          findings.map((item) => ({
            title: firstString(item.title, item.location),
            description: firstString(item.evidence, item.description),
            full: true,
            location: item.location,
            icon: item.blocking ? "circle-alert" : "info",
            side: item.blocking ? ui("必须改") : ui("建议"),
            tone: item.blocking ? "bad" : ""
          }))
        )
      ]
    };
  }
  const criteria = list(args.criteria);
  const met = data.met ?? criteria.filter((entry) => entry.met).length;
  const notMet = data.notMet ?? criteria.filter((entry) => entry.met === false).length;
  return {
    subject: english ? `${met} met · ${notMet} unmet` : `${met} 项达成 · ${notMet} 项未达成`,
    sections: [
      article(args.summary),
      rows(
        criteria.map((item) => ({
          icon: item.met ? "check" : "close",
          title: firstString(item.evidence, item.title),
          side: item.met ? ui("达成") : ui("未达成"),
          tone: item.met ? "good" : "bad"
        })),
        { compact: true }
      )
    ]
  };
}

function queen({ name, args, result, hint }) {
  const data = result.data;
  if (name === "list_nodes" && (Array.isArray(data.nodes) || hint?.online != null)) {
    const nodes = list(data.nodes);
    const count = hint?.online ?? nodes.filter((node) => node.online).length;
    return {
      subject: english ? `${count} online` : `${count} 台在线`,
      sections: [
        rows(
          nodes.map((node) => {
            const seen = shortDate(node.lastSeenAt, true);
            return {
              title: firstString(node.name, ui("电脑")),
              online: node.online === true,
              note: list(node.projects)
                .map((p) => p.name)
                .filter(Boolean)
                .join(english ? ", " : "、"),
              side: node.online
                ? ui("在线")
                : seen
                  ? english
                    ? `Last seen ${seen}`
                    : `${seen} 在线过`
                  : ui("离线")
            };
          }),
          { compact: true }
        )
      ]
    };
  }
  if (name === "read_jobs" && (Array.isArray(data.jobs) || hint?.jobsRunning != null)) {
    const jobs = list(data.jobs);
    const running = hint?.jobsRunning ?? jobs.filter((job) => live.has(job.state)).length;
    return {
      subject: running
        ? english
          ? `${running} active`
          : `${running} 个进行中`
        : countText(hint?.items ?? jobs.length, "个任务", "task"),
      sections: [
        rows(
          jobs.map((job) => ({
            icon: "laptop",
            title: firstString(job.title, ui("任务")),
            note: join(job.computerName, job.projectName),
            side: statusText(job.state),
            tone: tone(job.state)
          })),
          { compact: true }
        )
      ]
    };
  }
  if (["read_jobs", "message_job", "answer_job", "stop_job"].includes(name) && data.title) {
    const answers = Array.isArray(args.answers)
      ? args.answers.filter((v) => typeof v === "string").join("\n\n")
      : "";
    const body = firstString(args.message, answers, data.reply, data.lastReply, data.result);
    return { subject: data.title, summary: body ? "" : statusText(data.state), sections: [article(body)] };
  }
}

export function collaborationContent(ctx) {
  const { name, args, result, failed, detail } = ctx;
  if (failed) return;
  const data = result.data;
  if (["wait_for_subagents", "get_subagent_status", "get_task_status"].includes(name)) return progress(ctx);
  if (["send_subagent_message", "send_peer_message", "cancel_subagent"].includes(name)) {
    const agent = displayName({ ...args, ...data }, detail);
    if (name === "cancel_subagent" && (data.status || args.reason))
      return {
        subject: agent,
        summary: join(data.status && data.status !== "cancelled" && statusText(data.status), args.reason),
        sections: [],
        flat: true
      };
    if (!args.message) return;
    return {
      subject: english ? `To ${agent}` : `发给 ${agent}`,
      summary: ctx.status === "interrupted" ? ctx.statusLabel : "",
      sections: [article(args.message)]
    };
  }
  if (name === "submit_review" || name === "submit_report") return review(ctx);
  if (name === "ask_main" && args.question && data.status) {
    const answer = record(data.answer) ? data.answer.text : data.answer;
    return {
      subject: data.status === "answered" ? ui("已答复") : statusText(data.status),
      sections: [article(args.question), article(firstString(answer, args.assumption))]
    };
  }
  return queen(ctx);
}
