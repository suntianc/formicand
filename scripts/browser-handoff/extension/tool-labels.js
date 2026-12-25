// Shared by the desktop transcript and the unpacked Chrome side panel.
const labels = {
  computer_status: ["查看电脑操作状态", "Check computer control"],
  computer_observe: ["观察授权窗口", "Observe authorized window"],
  computer_act: ["操作授权窗口", "Control authorized window"],
  call_subagent: ["委派任务", "Delegate task"],
  get_task_status: ["查看任务状态", "Check task status"],
  get_subagent_status: ["查看团队进度", "Check team progress"],
  wait_for_subagents: ["等待协作结果", "Wait for collaborators"],
  send_subagent_message: ["补充任务说明", "Send task instructions"],
  cancel_subagent: ["取消协作任务", "Cancel delegated task"],
  finish_task: ["确认任务完成", "Confirm completion"],
  askhuman: ["询问你的意见", "Ask for your input"],
  clear_context: ["整理工作上下文", "Organize context"],
  enable_tools: ["启用所需工具", "Enable tools"],
  manage_agent: ["管理 Agent", "Manage agents"],
  project_read: ["查询项目记录", "Read project history"],
  project_preview: ["准备临时工作树", "Prepare draft checkout"],
  project_create: ["登记功能", "Register feature"],
  project_admin: ["维护项目台账", "Maintain project ledger"],
  project_development: ["处理项目开发", "Work on development"],
  grant_capabilities: ["授权执行能力", "Authorize capabilities"],
  sleep_until: ["等待新的进展", "Waiting for updates"],
  browse_workspace: ["查看任务文件", "List task files"],
  read_attachment: ["读取附件", "Read attachment"],
  read: ["读取文件", "Read file"],
  read_file: ["读取文件", "Read file"],
  write: ["写入文件", "Write file"],
  write_file: ["写入文件", "Write file"],
  edit: ["编辑文件", "Edit file"],
  apply_patch: ["修改文件", "Modify file"],
  bash: ["运行命令", "Run command"],
  exec_command: ["运行命令", "Run command"],
  run_tests: ["运行测试", "Run tests"],
  start_job: ["启动后台任务", "Start background job"],
  check_job: ["查看后台任务", "Check background job"],
  kill_job: ["结束后台任务", "Stop background job"],
  grep: ["搜索文件内容", "Search file contents"],
  search: ["搜索资料", "Search information"],
  search_files: ["搜索文件内容", "Search file contents"],
  find: ["查找文件", "Find files"],
  ls: ["查看文件列表", "List files"],
  list_files: ["查看文件列表", "List files"],
  web_search: ["搜索资料", "Search information"],
  web_fetch: ["读取网页", "Read web page"],
  fetch: ["读取网页", "Read web page"],
  publish_artifact: ["发布产出物", "Publish output"],
  load_skill: ["读取操作指南", "Read guide"],
  ui_reference: ["查阅交互组件", "Read interactive view reference"],
  visit: ["读取网页", "Read web page"],
  fetch_url: ["读取网页", "Read web page"],
  read_browser_page: ["读取网页快照", "Read saved page"],
  search_history: ["搜索会话历史", "Search conversation history"],
  codegraph_explore: ["查询代码图谱", "Explore code graph"]
};

export function toolLabel(name, language) {
  const key = name?.endsWith("__codegraph_explore") ? "codegraph_explore" : name;
  if (Object.hasOwn(labels, key)) return labels[key][language === "en" ? 1 : 0];
}

const categories = {
  read: ["read", "read_file", "read_attachment", "ls", "list_files"],
  search: ["search", "grep", "find", "web_search", "search_history", "search_files", "codegraph_explore"],
  page: ["visit", "fetch", "fetch_url", "web_fetch", "read_browser_page"],
  edit: ["write", "write_file", "edit", "apply_patch"],
  command: ["bash", "exec_command", "run_tests", "start_job"],
  window: ["computer_status", "computer_observe", "computer_act"],
  collab: [
    "wait_for_subagents",
    "get_subagent_status",
    "send_subagent_message",
    "cancel_subagent",
    "sleep_until"
  ],
  question: ["askhuman"]
};
const kinds = new Map(
  Object.entries(categories).flatMap(([kind, names]) => names.map((name) => [name, kind]))
);
export function toolCategory(call) {
  const name = call?.name || "";
  if (name === "browse_workspace") return call.arguments?.mode === "search" ? "search" : "read";
  if (name.endsWith("__codegraph_explore")) return "search";
  return kinds.get(name) || "other";
}

export function activityLabels(language) {
  const en = language === "en";
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  return {
    read: {
      icon: "book-open",
      live: en ? "Reading files" : "读取文件中",
      done: (n) => (en ? "Read " + plural(n, "file") : "读取了 " + n + " 个文件")
    },
    search: {
      icon: "search",
      live: en ? "Searching" : "搜索信息中",
      done: (n) => (en ? "Ran " + n + (n === 1 ? " search" : " searches") : "执行了 " + n + " 次搜索")
    },
    page: {
      icon: "book-open",
      live: en ? "Reading pages" : "读取网页中",
      done: (n) => (en ? "Read web pages " + plural(n, "time") : "读取了 " + n + " 次网页")
    },
    edit: {
      icon: "pencil",
      live: en ? "Editing files" : "编辑文件中",
      done: (n) => (en ? "Edited " + plural(n, "file") : "编辑了 " + n + " 个文件")
    },
    command: {
      icon: "terminal",
      live: en ? "Running commands" : "运行命令中",
      done: (n) => (en ? "Ran " + plural(n, "command") : "运行了 " + n + " 条命令")
    },
    window: {
      icon: "laptop",
      live: en ? "Using window" : "操作窗口中",
      done: (n) => (en ? "Used window " + plural(n, "time") : "操作了 " + n + " 次窗口")
    },
    collab: {
      icon: "team",
      live: en ? "Waiting on subagents" : "等待协作结果中",
      done: (n) => (en ? "Coordinated " + plural(n, "task") : "协调了 " + n + " 次任务")
    },
    question: {
      icon: "help",
      live: en ? "Waiting for your reply" : "等待你的回复",
      done: (n) => (en ? "Asked " + plural(n, "question") : "发起了 " + n + " 次提问")
    },
    other: {
      icon: "wrench",
      live: en ? "Running actions" : "执行操作中",
      done: (n) => (en ? "Ran " + plural(n, "action") : "执行了 " + n + " 项操作")
    }
  };
}
