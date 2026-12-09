import { isHttpServer, type McpServerConfig } from "../src/kit/mcp/mcp-config.js";
import type { Proposal } from "./proposals.js";

function mcpLines(config: McpServerConfig): string[] {
  if (isHttpServer(config))
    return [
      `  连接网址：${config.url}`,
      ...(config.headers ? [`  请求头：${Object.keys(config.headers).join("、")}`] : [])
    ];
  return [
    "  每次大脑启动都会在本机运行：",
    `    ${[config.command, ...(config.args ?? [])].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ")}`,
    ...(config.cwd ? [`  运行目录：${config.cwd}`] : []),
    ...(config.env ? [`  环境变量：${Object.keys(config.env).join("、")}`] : [])
  ];
}

/**
 * A proposal as the owner sees it in the chat. The program writes it from
 * what the service checked, never from the brain's words, so it shows what
 * approving would actually do.
 */
export function proposalCard(proposal: Proposal): string {
  const lines: string[] = [];
  if (proposal.kind === "install_skill") {
    lines.push(`━━ 申请 #${proposal.id}：安装技能 ━━`, `来源：${proposal.folder}`);
    for (const skill of proposal.skills) {
      lines.push(
        ``,
        `● ${skill.name}${skill.replaces ? "（会替换已装的同名技能）" : ""}`,
        `  ${skill.description}`
      );
      lines.push(
        `  文件：${skill.files.join("、")}${skill.moreFiles ? ` 等，另有 ${String(skill.moreFiles)} 个` : ""}`
      );
      if (skill.scripts.length) lines.push(`  大脑可能运行的脚本：${skill.scripts.join("、")}`);
    }
    lines.push(``, `装的是提出申请时复制的一份，可以先打开看看：${proposal.staged}`);
  } else if (proposal.kind === "remove_skill") {
    lines.push(`━━ 申请 #${proposal.id}：移除技能 ━━`, `● ${proposal.name}`, `  ${proposal.description}`);
  } else if (proposal.kind === "add_mcp_server") {
    lines.push(
      `━━ 申请 #${proposal.id}：${proposal.replaces ? "替换" : "接入"} MCP 服务 ${proposal.name} ━━`,
      ...mcpLines(proposal.config)
    );
    if (proposal.secrets.length)
      lines.push(`  确认后要你填的密钥：${proposal.secrets.join("、")}（大脑看不到）`);
  } else {
    lines.push(
      `━━ 申请 #${proposal.id}：移除 MCP 服务 ${proposal.name} ━━`,
      ...(proposal.config ? mcpLines(proposal.config) : []),
      "  它的密钥也会一起删除"
    );
  }
  return lines.join("\n");
}
