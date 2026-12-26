// Shared by the desktop transcript and the unpacked Chrome side panel.
const labels = {
  computer_discover: ["查看可操作的窗口", "List available windows"],
  computer_select: ["选择窗口", "Select window"],
  computer_open_app: ["打开应用", "Open app"],
  computer_wait: ["等待窗口变化", "Wait for window changes"],
  computer_release: ["结束窗口操作", "Release window"],
  browser_handoff: ["操作浏览器", "Use browser"],
  browser_open: ["打开网页", "Open page"],
  browser_observe: ["查看网页", "View page"],
  browser_act: ["操作网页", "Use page"],
  browser_wait: ["等待网页变化", "Wait for page changes"],
  browser_close: ["关闭网页", "Close page"],
  cua_script: ["运行操作脚本", "Run control script"],
  cua_reset: ["重置操作脚本", "Reset control script"],
  read_image: ["查看图片", "View image"],
  read_images: ["查看多张图片", "View images"],
  list_images: ["列出图片", "List images"],
  crop_image: ["裁剪图片", "Crop image"],
  generate_image: ["生成图片", "Generate image"],
  read_history: ["读取会话历史", "Read conversation history"],
  tool_search: ["查找工具", "Find tools"],
  memory: ["读写记忆", "Access memory"],
  session_notes: ["会话笔记", "Conversation notes"],
  install_skill: ["安装技能", "Install skill"],
  remove_skill: ["删除技能", "Remove skill"],
  add_mcp_server: ["接入外部服务", "Connect external service"],
  remove_mcp_server: ["移除外部服务", "Disconnect external service"],
  list_nodes: ["查看电脑", "List computers"],
  dispatch_job: ["派出任务", "Dispatch task"],
  read_jobs: ["查看派出的任务", "Check dispatched tasks"],
  message_job: ["补充说明", "Send instructions"],
  answer_job: ["回答问题", "Answer question"],
  stop_job: ["停止任务", "Stop task"],
  ask_main: ["询问 Maestro", "Ask Maestro"],
  submit_review: ["提交审查结论", "Submit review"],
  submit_report: ["提交完成情况", "Submit completion report"],
  send_peer_message: ["发给其他子助手", "Message another subagent"],
  project_ledger: ["项目台账", "Project ledger"],
  powershell: ["运行命令", "Run command"],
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
  read: [
    "read_image",
    "read_images",
    "list_images",
    "read_history",
    "load_skill",
    "ui_reference",
    "read",
    "read_file",
    "read_attachment",
    "ls",
    "list_files"
  ],
  search: ["search", "grep", "find", "web_search", "search_history", "search_files", "codegraph_explore"],
  page: [
    "browser_handoff",
    "browser_open",
    "browser_observe",
    "browser_act",
    "browser_wait",
    "browser_close",
    "visit",
    "fetch",
    "fetch_url",
    "web_fetch",
    "read_browser_page"
  ],
  edit: ["write", "write_file", "edit", "apply_patch"],
  command: ["powershell", "check_job", "kill_job", "bash", "exec_command", "run_tests", "start_job"],
  window: [
    "computer_discover",
    "computer_select",
    "computer_open_app",
    "computer_wait",
    "computer_release",
    "cua_script",
    "cua_reset",
    "computer_status",
    "computer_observe",
    "computer_act"
  ],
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
