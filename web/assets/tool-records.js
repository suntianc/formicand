import { noteHeading } from "../../src/kit/tool-text.js";
import {
  article,
  countText,
  english,
  fileRow,
  firstString,
  join,
  list,
  rows,
  shortDate
} from "./tool-content.js";
import { ui } from "./ui/language.js";
import { record } from "./tool-diagnostics.js";

const names = (values) =>
  Array.isArray(values)
    ? values.filter((item) => typeof item === "string" && item).join(english ? ", " : "、")
    : "";
const flat = (subject, summary = "", title) => ({ title, subject, summary, flat: true, sections: [] });

function requirementRows(items, catalog = []) {
  return rows(
    items.map((item) => {
      const kind = item.kind || catalog.find((entry) => entry.requirementId === item.requirementId)?.kind;
      const matches = names(item.matched);
      return {
        icon: "list-checks",
        title: item.title,
        side: kind === "feature" ? ui("功能") : kind === "misc" ? ui("其他") : "",
        description: matches
          ? (english ? "Matched " : "命中：") + matches
          : firstString(item.summary, item.description)
      };
    })
  );
}

const developmentActions = {
  direct: ui("准备临时工作树"),
  preview_direct: ui("改动预览"),
  promote_direct: ui("转入正式开发"),
  create: ui("登记开发"),
  get: ui("查看开发记录"),
  query: ui("列出开发记录"),
  update: ui("更新开发记录"),
  pause: ui("暂停开发"),
  resume: ui("恢复开发"),
  withdraw: ui("撤回开发"),
  freeze_candidate: ui("冻结候选提交"),
  attach_reviewer: ui("关联 Reviewer"),
  complete_review: ui("完成审查"),
  request_merge: ui("申请合入"),
  apply_merge: ui("执行合入")
};

export function developmentTitle(action) {
  return Object.hasOwn(developmentActions, action) ? developmentActions[action] : undefined;
}

const developmentStates = {
  merged: ui("已合入"),
  active: ui("开发中"),
  paused: ui("已暂停"),
  withdrawn: ui("已撤回"),
  completed: ui("完成"),
  failed: ui("失败")
};
const reviewStates = {
  in_review: ui("审查中"),
  passed: ui("独立审查通过"),
  failed: ui("审查未通过"),
  drifted: ui("候选提交已变化")
};
const mergeStates = {
  waiting: ui("待合入"),
  applying: ui("合入中"),
  merged: ui("已合入"),
  conflict: ui("合入冲突"),
  check_failed: ui("合入检查未通过"),
  failed: ui("合入失败")
};
const stateText = (labels, key) => (Object.hasOwn(labels, key) ? labels[key] : "");

function developmentRows(value) {
  return rows(
    list(value)
      .slice()
      .sort((a, b) => Number(b.status === "active") - Number(a.status === "active"))
      .map((item) => {
        const merged = item.status === "merged";
        const state = stateText(developmentStates, item.status) || firstString(item.status);
        return {
          icon: merged ? "check" : "git-branch",
          title: firstString(item.goal, item.title, item.requirementTitle),
          side: join(state, merged && shortDate(item.mergedAt ?? item.updatedAt)),
          tone: item.status === "active" ? "live" : item.status === "failed" ? "bad" : ""
        };
      }),
    { compact: true }
  );
}

function reviewContent(data, hint, args) {
  const review = data.review;
  const state = review?.state ?? hint?.reviewState;
  const commit = firstString(review?.commit, review?.candidate?.commit, hint?.commit);
  const verdict = review?.reviewer?.verdict ?? review?.reviewer?.conclusion?.verdict ?? hint?.reviewerVerdict;
  // A reviewer can respond before the review itself reaches a final state.
  const decision =
    verdict === "pass"
      ? ui("Reviewer 建议通过")
      : verdict === "changes_requested"
        ? ui("Reviewer 要求修改")
        : "";
  const summary =
    state && state !== "in_review"
      ? stateText(reviewStates, state)
      : decision || stateText(reviewStates, state);
  const subject = firstString(data.development?.requirementTitle, hint?.developmentTitle, commit.slice(0, 8));
  if (!summary && !subject) return;
  const sections = [
    article(firstString(review?.verdict?.summary, args.summary)),
    rows(
      list(review?.findings).map((item) => ({
        icon: "list-checks",
        title: item.title,
        note: firstString(item.location),
        description: item.detail
      }))
    )
  ];
  return { subject, summary, sections, flat: !hint?.reviewDetails && !sections.some(Boolean) };
}

function mergeContent(data, hint) {
  const entries = list(data.merges);
  const total = Array.isArray(data.merges) ? entries.length : hint?.merges;
  if (total === 0) return flat(ui("没有待合入的改动"));
  if (total > 1) {
    const merged = hint?.merged ?? entries.filter((entry) => entry.state === "merged").length;
    return {
      subject: english ? `${merged} of ${total} merged` : `${total} 项中已合入 ${merged} 项`,
      sections: [
        rows(
          entries.map((entry) => ({
            icon: "git-branch",
            title: entry.targetBranch,
            side: stateText(mergeStates, entry.state),
            description: firstString(entry.detail, names(entry.failedChecks))
          }))
        )
      ]
    };
  }
  const merge = entries[0] ?? data.merge;
  const branch = firstString(merge?.targetBranch, hint?.targetBranch);
  if (data.pending || hint?.mergePending) {
    const running = ui("合入检查在后台运行");
    return branch ? flat(branch, running) : flat(running);
  }
  const status = stateText(mergeStates, merge?.state ?? hint?.mergeState);
  if (!status && !branch) return;
  const sections = [
    article(firstString(merge?.detail, names(merge?.reasons))),
    article(names(merge?.failedChecks))
  ];
  return {
    subject: branch,
    summary: join(status, firstString(merge?.mergeCommit, hint?.mergeCommit).slice(0, 8)),
    flat: !hint?.mergeDetails && !sections.some(Boolean),
    sections
  };
}

function developmentContent({ args, result, hint, preview }) {
  if (preview) return;
  const data = result.data;
  if (args.action === "direct") {
    if (Array.isArray(data.drafts) || hint?.drafts != null) {
      const drafts = list(data.drafts);
      return {
        title: ui("查看临时工作树"),
        subject: countText(hint?.drafts ?? drafts.length),
        sections: [
          rows(
            drafts.map((draft) => ({ icon: "git-branch", title: firstString(draft.title, draft.draftId) }))
          )
        ]
      };
    }
    const label = firstString(
      data.direct?.title,
      args.title,
      hint?.draftTitle,
      data.direct?.branch,
      data.direct?.target
    );
    const reused = data.direct?.reused ?? hint?.reused;
    if (label || typeof reused === "boolean")
      return flat(label, reused === true ? ui("已复用") : reused === false ? ui("已创建") : "");
  }
  if (["freeze_candidate", "attach_reviewer", "complete_review"].includes(args.action))
    return reviewContent(data, hint, args);
  if (args.action === "request_merge" || args.action === "apply_merge") return mergeContent(data, hint);
  if (Array.isArray(data.developments) || hint?.developments != null)
    return {
      subject: countText(hint?.developments ?? data.developments.length),
      sections: [developmentRows(data.developments)]
    };
  const dev = data.development;
  if (!record(dev) && !hint?.developmentTitle && !hint?.developmentStatus) return;
  const criteria = args.completionCriteria ?? dev?.completionCriteria;
  const branch = firstString(dev?.workspace?.branch, dev?.branch);
  return {
    subject: firstString(dev?.requirementTitle, hint?.developmentTitle, args.title, dev?.title),
    summary: stateText(developmentStates, dev?.status ?? hint?.developmentStatus),
    flat: hint?.developmentDetails === false && !hint.hasGoal,
    sections: [
      article(firstString(dev?.reason, args.reason, args.goal, dev?.goal, args.summary)),
      Array.isArray(criteria) &&
        rows(
          criteria
            .map((item) => ({ title: firstString(item, item?.text), icon: "circle-check" }))
            .filter((i) => i.title),
          { compact: true }
        ),
      branch && { kind: "note", text: english ? `Branch ${branch}` : `分支 ${branch}` }
    ]
  };
}

function project(ctx) {
  const { name, args, result, hint, preview } = ctx;
  if (name === "project_development" || name === "project_preview") return developmentContent(ctx);
  const data = result.data;
  if (preview || data.direct) return;
  if (args.action === "lookup" && (Array.isArray(data.lookup?.candidates) || hint?.candidates != null)) {
    const candidates = list(data.lookup?.candidates);
    const count = hint?.candidates ?? candidates.length;
    return {
      title: ui("查找需求"),
      subject: firstString(args.request, args.q),
      summary: count
        ? english
          ? countText(count, "", "possible match")
          : `${count} 个可能相关`
        : ui("没有结果"),
      sections: [requirementRows(candidates, list(data.lookup?.catalog))]
    };
  }
  const context = data.context;
  const requirement = context?.requirement ?? data.requirement;
  if (record(requirement) || hint?.requirementTitle) {
    const summary = firstString(requirement?.summary, requirement?.description);
    return {
      title: name === "project_read" || args.action === "context" ? ui("查看需求") : undefined,
      subject: firstString(requirement?.title, hint?.requirementTitle),
      sections: [article(summary), developmentRows(context?.developments)]
    };
  }
  if (Array.isArray(data.requirements)) {
    const entries = list(data.requirements);
    return {
      subject: firstString(args.q),
      summary: countText(entries.length),
      sections: [requirementRows(entries)]
    };
  }
  return developmentContent(ctx);
}

function records({ name, args, result, hint }) {
  const data = result.data;
  if (name === "memory") {
    const memo = data.memory;
    const subject = firstString(
      memo?.description,
      args.description,
      hint?.memoryTitle,
      memo?.name,
      args.name
    );
    if (args.action === "delete" && data.deleted) return flat(subject, "", ui("删除记忆"));
    if (args.action === "write" || args.action === "read") {
      const body = firstString(memo?.body, args.body, data.body, result.text);
      if (subject || body)
        return {
          title: args.action === "read" ? ui("读取记忆") : ui("保存记忆"),
          subject,
          sections: [article(body)]
        };
    }
    if (args.action === "list" && data.index)
      return { title: ui("查看记忆"), sections: [article(data.index)] };
  }
  if (name === "session_notes") {
    if (args.action === "read" && result.text)
      return {
        title: ui("读取笔记"),
        sections: [article(result.text.replace(/^Characters .+? of \d+\.\n/, ""))]
      };
    if (["append", "rewrite"].includes(args.action)) {
      const value = firstString(args.text, hint?.noteTitle);
      if (value) {
        const { title, body } = noteHeading(value);
        return {
          title: ui("记下笔记"),
          subject: title,
          sections: [article(!title || title.length > 140 ? value : body)]
        };
      }
      if (data.length === 0) return flat(ui("笔记已清空"));
    }
  }
  if (name === "publish_artifact") {
    const title = firstString(data.displayName, data.relativePath, args.sourcePath).split(/[\\/]/).at(-1);
    if (title) return { subject: title, sections: [rows([fileRow({ name: title, size: data.size })])] };
  }
  if (
    name === "manage_agent" &&
    args.action === "list" &&
    (Array.isArray(data.agents) || hint?.agents != null)
  ) {
    const agents = list(data.agents);
    return {
      title: ui("查看 Agent"),
      subject: countText(hint?.agents ?? agents.length, "个", "agent"),
      sections: [
        rows(
          agents.map((agent) => ({
            icon: "bot",
            title: agent.name === "main" ? "Maestro" : agent.name,
            note:
              agent.source === "builtin"
                ? ui("内置")
                : agent.source === "project"
                  ? ui("项目")
                  : agent.source === "global"
                    ? ui("全局")
                    : "",
            side: agent.error
              ? ui("不可用")
              : agent.enabled === true
                ? ui("已启用")
                : agent.enabled === false
                  ? ui("已停用")
                  : "",
            description: firstString(agent.error, agent.description)
          }))
        )
      ]
    };
  }
  if (
    ["manage_agent", "install_skill", "remove_skill", "add_mcp_server", "remove_mcp_server"].includes(name)
  ) {
    const subject = firstString(args.name, args.definition?.name, data.name, data.skill?.name);
    if (subject && (data.saved || data.installed || data.added || data.removed))
      return flat(subject, ui("完成"));
    if (subject && (data.status === "pending" || data.status === "cancelled"))
      return flat(subject, data.status === "pending" ? ui("等待答复") : ui("已取消"));
  }
}

const groupLabels = {
  browser: ui("浏览器"),
  images: ui("图片"),
  agents: "Agent",
  attachments: ui("附件"),
  jobs: ui("后台任务"),
  computer: ui("电脑"),
  chrome: "Chrome",
  cua: ui("操作脚本"),
  delivery: ui("产出物"),
  setup: ui("设置"),
  project_development: ui("项目开发"),
  project_preview: ui("改动预览"),
  attached_browser: ui("已连接的浏览器")
};
const groupLabel = (key) => (Object.hasOwn(groupLabels, key) ? groupLabels[key] : key);
function singleLine({ name, args, result, hint, completed }) {
  if (!completed) return;
  const data = result.data;
  if (name === "finish_task" && data.completed === true && args.summary) return flat(args.summary);
  if (name === "sleep_until" && data.parked) {
    const time =
      typeof data.wakeAt === "string" && Number.isFinite(Date.parse(data.wakeAt))
        ? new Date(data.wakeAt).toLocaleTimeString(english ? "en-US" : "zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
          })
        : "";
    return flat(
      firstString(data.reason, args.reason),
      time ? (english ? `Resumes at ${time}` : `${time} 继续`) : ui("等待唤醒")
    );
  }
  if (name === "clear_context") {
    const context = data.context ?? hint?.context;
    if (Number.isFinite(context?.used) && context.capacity > 0) {
      const percent = Math.round((100 * context.used) / context.capacity);
      return flat(english ? `${percent}% used` : `已用 ${percent}%`);
    }
    if (Array.isArray(data.marked))
      return flat(english ? `${data.marked.length} marked` : `已标记 ${data.marked.length} 项`);
    if (data.scheduled) return flat(ui("已安排换窗"), firstString(data.reason));
  }
  if (name === "enable_tools" && (record(data.groups) || hint?.enabledGroups)) {
    const groups = data.groups ?? hint.enabledGroups;
    const requested = Array.isArray(args.groups) ? args.groups.filter((g) => typeof g === "string") : [];
    if (requested.length && requested.every((key) => groups[key]?.enabled === true))
      return flat(names(requested.map(groupLabel)));
    return {
      subject: "",
      sections: [
        rows(
          Object.entries(groups)
            .filter(([, group]) => record(group))
            .map(([key, group]) => ({
              icon: "wrench",
              title: groupLabel(key),
              side: group.enabled ? ui("已启用") : ui("未启用"),
              description: firstString(group.reason, data.descriptions?.[key])
            }))
        )
      ]
    };
  }
  if (name === "grant_capabilities" && data.ok) {
    const capabilities = data.capabilities ?? hint?.capabilities ?? args;
    const labels = [];
    if (args.longRunning) labels.push(ui("后台任务"));
    if (typeof args.projectWrite === "boolean")
      labels.push(args.projectWrite ? ui("写入项目") : ui("只读项目"));
    if (args.shell && !args.projectWrite) labels.push(ui("运行命令"));
    if (labels.length) return flat(names(labels), firstString(args.reason, capabilities.reason));
  }
}

export function recordContent(ctx) {
  if (ctx.failed) return;
  return (ctx.name.startsWith("project_") && project(ctx)) || records(ctx) || singleLine(ctx);
}
