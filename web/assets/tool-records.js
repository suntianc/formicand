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

function developmentRows(value) {
  const labels = {
    merged: ui("已合入"),
    active: ui("开发中"),
    paused: ui("已暂停"),
    withdrawn: ui("已撤回"),
    completed: ui("完成"),
    failed: ui("失败")
  };
  return rows(
    list(value)
      .slice()
      .sort((a, b) => Number(b.status === "active") - Number(a.status === "active"))
      .map((item) => {
        const merged = item.status === "merged";
        const state = Object.hasOwn(labels, item.status) ? labels[item.status] : firstString(item.status);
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

function project({ name, args, result, hint, preview }) {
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
  if (args.action === "request_merge" && (data.pending || data.note))
    return flat(
      !data.note || data.note === "合入检查在后台运行" ? ui("合入检查在后台运行") : firstString(data.note),
      "",
      ui("申请合入")
    );
  if (Array.isArray(data.developments))
    return { subject: countText(data.developments.length), sections: [developmentRows(data.developments)] };
  const dev = data.development;
  if (!record(dev)) return;
  const creating = args.action === "create";
  const criteria = args.completionCriteria ?? dev.completionCriteria;
  const branch = firstString(dev.workspace?.branch, dev.branch);
  return {
    title: creating ? ui("登记开发") : args.action === "update" ? ui("更新开发记录") : undefined,
    subject: firstString(dev.requirementTitle, args.title, dev.title),
    sections: [
      article(firstString(args.goal, dev.goal, args.summary)),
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
        const [head, ...rest] = value.split(/\n+/);
        return {
          title: ui("记下笔记"),
          subject: head,
          sections: [article(head.length > 140 ? value : rest.join("\n"))]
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
