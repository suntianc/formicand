import { RequestInputError } from "../../src/kit/request-input-error.js";

/** What each command does, in the order the owner meets them. */
const GROUPS: [string, [string, string][]][] = [
  [
    "配置",
    [
      ["setup", "一步步配好模型和搜索，再接入第一台电脑；再次运行就是重新配置"],
      ["model", "选模型：填地址和 Key，从列表里挑，试连后保存"],
      ["model show", "查看模型连接"],
      ["model test", "试连一次"],
      ["model thinking [强度]", "查看或设置推理强度；default 用模型默认的"],
      [
        "model set [--base-url <地址>] [--model <模型>] [--api <接口格式>]",
        "直接设置，不写的沿用原来的；Key 另外输入，或从管道读入"
      ],
      ["search", "选用哪几家联网搜索，填各家的 Key"],
      ["search show", "查看联网搜索"],
      ["search on|off", "打开或关掉联网搜索"],
      ["search enable|disable <服务>…", "启用或停用几家搜索服务"],
      ["search key <服务> [--clear]", "填一家的 Key，或删掉已保存的；Key 也能从管道读入"],
      ["profile", "查看给 Queen 的个性化说明"],
      ["profile edit", "用文本编辑器修改"],
      ["profile set --file <文件>", "从文件读入；写 - 从管道读"],
      ["profile clear", "清空"],
      ["memory", "列出 Queen 的记忆"],
      ["memory show|edit <名称>", "查看或修改一条"],
      ["memory remove <名称> [--yes]", "删除一条"],
      ["config", "列出全部设置"]
    ]
  ],
  [
    "设备",
    [
      ["pair [--wait]", "生成配对码，等设备来请求并问你是否允许；--wait 在输入不是终端时也等"],
      ["devices", "查看已配对设备"],
      ["devices rename <指纹> [名称]", "给设备改名，各台电脑和 Queen 都用新名字；不写名称就恢复系统名称"],
      ["devices remove <指纹>", "移除一台设备，它正连着也会立刻断开"]
    ]
  ],
  [
    "运行",
    [
      ["status", "查看是否在运行"],
      ["doctor", "检查哪里没配好，并说明怎么修"],
      ["logs [-f] [-n <行数>]", "查看日志；-f 持续显示"],
      ["start|stop|restart", "启动、停止或重启后台服务"],
      ["chat [消息]", "和 Queen 对话；带消息只问这一句"],
      ["update", "现在更新到最新版本"],
      ["update check", "只检查有没有新版本"],
      ["update auto on|off", "打开或关掉自动更新"],
      ["uninstall", "删除服务和程序，数据保留"],
      ["serve", "在这个终端里直接运行，不经过后台服务"]
    ]
  ]
];

const row = ([command, does]: [string, string]) => `  queen ${command}\n      ${does}`;

export const USAGE = `用法：queen <命令>

${GROUPS.map(([title, rows]) => `${title}\n${rows.map(row).join("\n")}`).join("\n\n")}`;

/** The words after a command's name; any of them may be missing. */
export type Words = readonly [string?, string?, string?, ...string[]];

/** The command was written in a way it does not take; says how it is written. */
export class UsageError extends RequestInputError {
  constructor(command: string, problem?: string) {
    const rows = GROUPS.flatMap(([, listed]) => listed).filter(
      ([written]) =>
        written.split(/[ |]/)[0] === command || written.split(" ")[0].split("|").includes(command)
    );
    super(`${problem ? `${problem}\n\n` : ""}用法：\n${rows.map(row).join("\n")}`);
  }
}
