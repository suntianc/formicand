(function () {
  const PROVIDERS = [
    { name: "Anthropic", file: "anthropic.png" },
    { name: "OpenAI", file: "openai.png" },
    { name: "Gemini", file: "gemini.png" },
    { name: "DeepSeek", file: "deepseek.png" },
    { name: "Moonshot", file: "moonshot.png" },
    { name: "Zhipu", file: "zhipu.png" },
    { name: "OpenRouter", file: "openrouter.png" },
    { name: "xAI", file: "xai.png" },
    { name: "Mistral", file: "mistral.png" },
    { name: "Groq", file: "groq.png" },
    { name: "Ollama", file: "ollama.png" },
    { name: "LM Studio", file: "lmstudio.png" },
    { name: "Bailian", file: "bailian.png" },
    { name: "Volcengine", file: "volcengine.png" },
    { name: "SiliconFlow", file: "siliconflow.png" },
    { name: "MiniMax", file: "minimax.png" }
  ];

  const I18N = {
    zh: {
      title: "Formicand — 按工作空间构建的多智能体工作台（真实界面演进版）",
      "nav.0": "工作空间",
      "nav.1": "交付闭环",
      "nav.2": "底座架构",
      "nav.3": "模型接入",
      navLang: "中 / EN",
      navDownload: "下载桌面端",
      "hero.h1": "工作空间里的\n个人 Agent 团队",
      "hero.ctaPrimary": "下载 macOS Beta",
      "hero.manifesto":
        "从编码出发，走向设计、写作与更多本地工作空间。桌面端直连本地后端，数据与密钥留在本机，模型自由接入。",
      "hero.windowTitle": "Formicand — formicand-core · 实现 CSV 批量流式导出",
      "hero.windowLive": "Main + 2 子代理活跃",
      "platforms.0.status": "· 公开 Beta",
      "platforms.0.detail": "DMG 安装包 · 浏览器与桌面 Computer Use",
      "platforms.1.status": "· 源码 / NSIS",
      "platforms.1.detail": "托盘常驻 · 已登录浏览器标签页交接已可用",
      "platforms.2.status": "· 实验构建",
      "platforms.2.detail": "AppImage 构建 · 隔离 Chromium 浏览器可用",
      "lightUi.workTab": "工作",
      "lightUi.obsTab": "观测",
      "lightUi.newChat": "+ 新会话",
      "lightUi.search": "搜索",
      "lightUi.projects": "项目",
      "lightUi.reqTitle": "实现 CSV 批量流式导出",
      "lightUi.userMsg":
        "为导出模块新增 CSV 批量流式导出功能：10 万行内存峰值控制在 128 MiB 以内，支持中途取消并清理临时文件，拆票独立审查并验收。",
      "lightUi.mainReply": "已在需求台账登记并创建独立 git worktree 现场，将需求拆分为 3 张票推进：",
      "lightUi.bullet1":
        "1. Ticket 01 · 分块流式 CSV 序列化器 — 独立 Reviewer 已审查通过并并入需求现场，10 万行压测峰值 RSS 为 84 MiB。",
      "lightUi.bullet2":
        "2. Ticket 02 · 进度事件与取消清理 — Executor 已提交候选改动，正在由 Reviewer Lasius 独立核验取消路径。",
      "lightUi.waiting": "Main 在等子助手 · 1 个在工作 · 26:00",
      "lightUi.placeholder": "描述任务，或添加后续要求...",
      "lightUi.panelTitle": "需求进度",
      "lightUi.stage.0": "记录",
      "lightUi.stage.1": "开发",
      "lightUi.stage.2": "审查",
      "lightUi.stage.3": "合入",
      "lightUi.stage.4": "交付",
      "lightUi.criteriaTitle": "完成标准",
      "lightUi.criteria.0": "✓ 10 万行导出内存峰值低于 128 MiB",
      "lightUi.criteria.1": "✓ 取消后自动清理临时文件句柄",
      "lightUi.criteria.2": "✓ 核验通过后发布到产出物列表",
      "lightUi.ticketsTitle": "票 1/3 已并入",
      "lightUi.t0": "分块流式 CSV 序列化器",
      "lightUi.t1": "进度事件与取消清理",
      "lightUi.t2": "回归测试与产出物发布",
      "lightUi.s0": "已并入",
      "lightUi.s1": "审查中",
      "lightUi.s2": "已确认",
      "lightUi.diffTitle": "候选 839485c7 · 改动 4",
      "workspaces.h2": "一套底座，生长出不同形态的工作空间",
      "workspaces.codeTag": "现已打透",
      "workspaces.codeTitle": "编码工作空间",
      "workspaces.codeDesc": "以个人编码 Agent 团队推进工程需求——兼顾对内自主开发与对外全自动交付。",
      "workspaces.ledgerStat": "1 / 3 已并入",
      "workspaces.t0": "分块流式 CSV 序列化器",
      "workspaces.t1": "进度事件与取消清理",
      "workspaces.t2": "回归测试与产出物发布",
      "workspaces.s0": "已并入",
      "workspaces.s1": "Reviewer Lasius 审查中",
      "workspaces.s2": "范围已冻结",
      "workspaces.designTitle": "设计工作空间",
      "workspaces.designTag": "本地优先 · 规划中",
      "workspaces.designDesc": "围绕本机设计稿、浏览器实时渲染与原生桌面应用协作，直接观察画面并持续迭代。",
      "workspaces.designMeta": "本地文件 · 视觉检查 · 桌面窗口协作",
      "workspaces.writingTitle": "写作与研究空间",
      "workspaces.writingTag": "本地优先 · 规划中",
      "workspaces.writingDesc":
        "结合项目长期记忆、Exa 联网检索与已登录浏览器交接，在本机资料库上完成起草与核验。",
      "workspaces.writingMeta": "长期记忆 · Exa 调研 · 浏览器交接",
      "delivery.h2": "不是一次对话碰运气，\n而是可审查的交付闭环",
      "delivery.s0.t": "需求记录",
      "delivery.s0.d": "台账归属与完成标准写入右侧面板",
      "delivery.s1.t": "确认切票",
      "delivery.s1.d": "在确认卡片里展开核对并点「确认这些票」",
      "delivery.s2.t": "开发与脉冲",
      "delivery.s2.d": "在运行泳道实时观察 Main 与子代理",
      "delivery.s3.t": "独立审查",
      "delivery.s3.d": "右侧需求进度推进至审查并核验候选 diff",
      "delivery.s4.t": "合入与交付",
      "delivery.s4.d": "全票并入 main，发布附件并刷新观测总览",
      "delivery.pulseTitle": "桌面端真实界面演进",
      "delivery.overviewCaption": "观测总览 · 跨项目阶段、节点名额与待办",
      "theatre.autoplay": "自动演示",
      "theatre.pause": "暂停演示",
      "theatre.hint": "桌面端真实组件 · 可直接点击卡片与标签交互",
      "delivery.g0.t": "可回退的隔离现场",
      "delivery.g0.d": "每张票在独立 git worktree 跑测，返修或失败不污染主干工作区。",
      "delivery.g1.t": "高风险路径强制独立审查",
      "delivery.g1.d": "涉及存储、接口、桌面宿主或安全边界的改动，禁止 Main 自审合入。",
      "delivery.g2.t": "断电与重启无损续跑",
      "delivery.g2.d": "队列、动作与回执持续落盘，进程恢复后沿原会话接着推进。",
      "lightPulse.ovHost": "本机 · 2 运行中 · 1 等待你 · 2 本周合入",
      "lightPulse.ovRunner": "runner-01 · 1/3 常驻 · 1/2 接续",
      "blueprint.h2": "本地多智能体底座",
      "blueprint.r1t": "常驻 Main + 独立进程子代理",
      "blueprint.r1d": "子代理以独立操作系统进程并行运行，支持向 Main 反向提问与同伴直接通信。",
      "blueprint.topoMain": "Main · 常驻主会话",
      "blueprint.topoRevMeta": "独立只读审查 · submit_review",
      "blueprint.r2t": "Computer Use 与 QuickJS 沙箱",
      "blueprint.r2d": "按需启用隔离 Chromium、已登录浏览器扩展、原生窗口控制与确定性批量脚本。",
      "blueprint.cuaComment": "// 隔离 QuickJS 沙箱：无文件/网络/命令权限，64 MiB 上限",
      "blueprint.cuaSafe": "硬安全边界：本机终端、钥匙串、密码管理器与系统授权弹窗永久禁访。",
      "blueprint.r3t": "按角色与项目独立配模",
      "blueprint.r3d": "全局或单项目粒度，为每个角色分别指定模型与推理档位。",
      "blueprint.role0": "拆票 · 编排 · 全部技能与 MCP",
      "blueprint.role1": "编码 · TDD · 独立 worktree",
      "blueprint.role2": "独立 diff 核验 · 边界审查",
      "blueprint.role3": "换窗摘要 · 会话标题",
      "blueprint.r4t": "本地主权、长期记忆与零遥测",
      "blueprint.sp0k": "项目台账",
      "blueprint.sp0v": "默认本机 SQLite · 可切换 PostgreSQL 或共享服务",
      "blueprint.sp1k": "凭据存储",
      "blueprint.sp1v": "credentials.json (0600) + 系统钥匙串加密，绝不明文回传",
      "blueprint.sp2k": "记忆与扩展",
      "blueprint.sp2v": "用户/项目双层记忆 · SKILL.md · 自定义 Agent · MCP · Exa",
      "blueprint.sp3k": "隐私与许可",
      "blueprint.sp3v": "0 bytes 遥测 · MIT 开源 · SignPath Windows 代码签名",
      "providers.h2": "不绑定任何模型厂商。",
      "providers.lead": "预置 25+ 云端与本地供应商，自动匹配接口格式、推理档位与视觉能力。",
      "providers.custom": "+ 自定义 OpenAI / Anthropic 端点",
      "closing.h2": "三分钟，启动你的\n个人 Agent 团队。",
      "closing.reqLine": "源码运行环境：Node.js ≥ 22.19.0 · npm · Git",
      "closing.ctaPrimary": "下载 macOS Beta",
      "closing.ctaSecondary": "查看完整文档",
      "closing.copy": "复制",
      "closing.copied": "已复制 ✓",
      "closing.termComment": "# 启动桌面端并连接本机后端",
      "closing.st0": "填入 API Key 并一键验通流式与工具调用",
      "closing.st1": "在侧栏添加本机仓库或新建目录",
      "closing.st2": "新建会话，委派你的第一个需求",
      "footer.legal": "MIT License · 零遥测 · Windows 代码签名由 SignPath.io 提供",
      "footer.l0": "文档",
      "footer.l3": "隐私与许可"
    },
    en: {
      title: "Formicand — Multi-Agent Workbench (Real Desktop UI Preview)",
      "nav.0": "Workspaces",
      "nav.1": "Delivery Loop",
      "nav.2": "Runtime",
      "nav.3": "Providers",
      navLang: "EN / 中",
      navDownload: "Download",
      "hero.h1": "Personal agent teams,\nshaped by workspace.",
      "hero.ctaPrimary": "Download macOS Beta",
      "hero.manifesto":
        "Starting with code — built to grow into design, writing, and local-first work. Desktop client paired with a local backend; your data, keys, and models stay yours.",
      "hero.windowTitle": "Formicand — formicand-core · Streaming CSV batch export",
      "hero.windowLive": "Main + 2 Subagents live",
      "platforms.0.status": "· Public Beta",
      "platforms.0.detail": "DMG installer · Browser & native desktop Computer Use",
      "platforms.1.status": "· Source / NSIS",
      "platforms.1.detail": "System tray mode · Authenticated browser handoff ready",
      "platforms.2.status": "· Experimental",
      "platforms.2.detail": "AppImage build · Isolated Chromium browser available",
      "lightUi.workTab": "Work",
      "lightUi.obsTab": "Observe",
      "lightUi.newChat": "+ New chat",
      "lightUi.search": "Search",
      "lightUi.projects": "Projects",
      "lightUi.reqTitle": "Streaming CSV batch export",
      "lightUi.userMsg":
        "Add streaming CSV batch export: keep 100k-row peak RSS under 128 MiB, support mid-flight cancel with temp cleanup, split tickets and run independent review.",
      "lightUi.mainReply":
        "Registered in the ledger with an isolated git worktree. Split into 3 scoped delivery tickets:",
      "lightUi.bullet1":
        "1. Ticket 01 · Chunked CSV serializer — Approved by independent Reviewer & merged. 100k-row peak RSS measured at 84 MiB.",
      "lightUi.bullet2":
        "2. Ticket 02 · Progress events & cancel cleanup — Candidate diff submitted, now under audit by Reviewer Lasius.",
      "lightUi.waiting": "Main waiting on subagents · 1 active · 26:00",
      "lightUi.placeholder": "Describe a task, or add follow-up requirements...",
      "lightUi.panelTitle": "Delivery",
      "lightUi.stage.0": "Log",
      "lightUi.stage.1": "Build",
      "lightUi.stage.2": "Review",
      "lightUi.stage.3": "Merge",
      "lightUi.stage.4": "Ship",
      "lightUi.criteriaTitle": "Acceptance",
      "lightUi.criteria.0": "✓ 100k-row export peak RSS under 128 MiB",
      "lightUi.criteria.1": "✓ Auto-clean temp handles on cancellation",
      "lightUi.criteria.2": "✓ Publish verified report to artifacts",
      "lightUi.ticketsTitle": "Tickets · 1/3 merged",
      "lightUi.t0": "Chunked CSV serializer",
      "lightUi.t1": "Progress & cancel cleanup",
      "lightUi.t2": "Regression tests & release",
      "lightUi.s0": "Merged",
      "lightUi.s1": "In review",
      "lightUi.s2": "Frozen",
      "lightUi.diffTitle": "Candidate 839485c7 · 4 files",
      "workspaces.h2": "One runtime. Workspaces shaped for each craft.",
      "workspaces.codeTag": "Available now",
      "workspaces.codeTitle": "Coding Workspace",
      "workspaces.codeDesc":
        "Your personal coding agent team — built for both internal self-driven builds and automated external delivery.",
      "workspaces.ledgerStat": "1 / 3 merged",
      "workspaces.t0": "Chunked streaming CSV serializer",
      "workspaces.t1": "Progress events & cancel cleanup",
      "workspaces.t2": "Regression tests & artifact release",
      "workspaces.s0": "Merged",
      "workspaces.s1": "In review · Lasius",
      "workspaces.s2": "Frozen",
      "workspaces.designTitle": "Design Workspace",
      "workspaces.designTag": "Local-first · Roadmap",
      "workspaces.designDesc":
        "Collaborate around local design files, live browser renders, and native apps with direct visual inspection.",
      "workspaces.designMeta": "Local Files · Visual Inspection · Native Windows",
      "workspaces.writingTitle": "Writing & Research",
      "workspaces.writingTag": "Local-first · Roadmap",
      "workspaces.writingDesc":
        "Pair project memory, Exa web research, and authenticated browser handoff over your local library.",
      "workspaces.writingMeta": "Long-Term Memory · Exa Search · Browser Handoff",
      "delivery.h2": "Not a lucky chat turn.\nAn auditable delivery loop.",
      "delivery.s0.t": "Requirement Log",
      "delivery.s0.d": "Ledger record & criteria appear in the right panel",
      "delivery.s1.t": "Confirm Tickets",
      "delivery.s1.d": "Inspect ticket scope & click Confirm on the card",
      "delivery.s2.t": "Build & Pulse",
      "delivery.s2.d": "Track Main and subagents on the live pulse lane",
      "delivery.s3.t": "Peer Review",
      "delivery.s3.d": "Delivery panel enters Review with candidate diff",
      "delivery.s4.t": "Merge & Deliver",
      "delivery.s4.d": "Merged into main, artifact published, overview updated",
      "delivery.pulseTitle": "Real Desktop UI Walkthrough",
      "delivery.overviewCaption": "Observe Overview · Cross-project stages, node slots & prompts",
      "theatre.autoplay": "Auto play",
      "theatre.pause": "Pause",
      "theatre.hint": "Real desktop components · click cards & diff tabs directly",
      "delivery.g0.t": "Rollback-safe worktrees",
      "delivery.g0.d": "Each ticket tests inside its own git worktree; retries never dirty main.",
      "delivery.g1.t": "Mandatory peer audit on sensitive paths",
      "delivery.g1.d": "Changes touching storage, routes, desktop host, or security cannot self-merge.",
      "delivery.g2.t": "Crash-proof durable resume",
      "delivery.g2.d":
        "Queues, actions, and receipts persist to disk so restarts resume on the exact session.",
      "lightPulse.ovHost": "Local · 2 active · 1 waiting · 2 merged this week",
      "lightPulse.ovRunner": "runner-01 · 1/3 resident · 1/2 continuation",
      "blueprint.h2": "Local Multi-Agent Runtime",
      "blueprint.r1t": "Resident Main + Isolated Subagents",
      "blueprint.r1d": "Subagents run in isolated OS processes with two-way Q&A and direct peer messaging.",
      "blueprint.topoMain": "Main · Resident Session",
      "blueprint.topoRevMeta": "Independent audit · submit_review",
      "blueprint.r2t": "Computer Use & QuickJS Sandbox",
      "blueprint.r2d":
        "Enable isolated Chromium, authenticated browser handoff, native window control, and deterministic scripts on demand.",
      "blueprint.cuaComment": "// Isolated QuickJS sandbox: no fs/net/shell, 64 MiB cap",
      "blueprint.cuaSafe":
        "Hard boundary: terminals, keychains, password managers, and OS auth dialogs are permanently blocked.",
      "blueprint.r3t": "Per-Role & Per-Project Model Routing",
      "blueprint.r3d": "Assign distinct models and reasoning effort to each role globally or per repository.",
      "blueprint.role0": "Planning · Orchestration · All skills & MCP",
      "blueprint.role1": "Implementation · TDD · Isolated worktree",
      "blueprint.role2": "Independent diff audit · Boundary checks",
      "blueprint.role3": "Context summaries · Session titles",
      "blueprint.r4t": "Local Sovereignty, Memory & Zero Telemetry",
      "blueprint.sp0k": "Ledger Engine",
      "blueprint.sp0v": "Local SQLite by default · Switchable to PostgreSQL or shared authority",
      "blueprint.sp1k": "Credentials",
      "blueprint.sp1v": "credentials.json (0600) + OS keychain encryption, never returned in plaintext",
      "blueprint.sp2k": "Memory & Tools",
      "blueprint.sp2v": "User & project memory · SKILL.md · Custom Agents · MCP · Exa",
      "blueprint.sp3k": "Privacy & License",
      "blueprint.sp3v": "0 bytes telemetry · MIT open source · SignPath Windows signing",
      "providers.h2": "Zero model lock-in.",
      "providers.lead":
        "25+ preset cloud and local providers with automatic protocol handling, reasoning levels, and vision support.",
      "providers.custom": "+ Custom OpenAI / Anthropic Endpoint",
      "closing.h2": "Spin up your personal\nagent team in 3 minutes.",
      "closing.reqLine": "From source: Node.js ≥ 22.19.0 · npm · Git",
      "closing.ctaPrimary": "Download macOS Beta",
      "closing.ctaSecondary": "Read documentation",
      "closing.copy": "Copy",
      "closing.copied": "Copied ✓",
      "closing.termComment": "# Launch desktop client + local backend",
      "closing.st0": "Add your API key & verify streaming + tool calls",
      "closing.st1": "Register a local repo or folder in the sidebar",
      "closing.st2": "Start a session and delegate your first task",
      "footer.legal": "MIT License · Zero telemetry · Free Windows code signing by SignPath.io",
      "footer.l0": "Docs",
      "footer.l3": "Privacy & License"
    }
  };

  function readStore(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStore(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch {
      // Ignore storage restriction on file:// origins
    }
  }

  /** Exact SVG segmented ring from web/assets/controllers/requirement-sections.js */
  function renderSegmentRing({ done, total }) {
    const radius = 8.25;
    const circumference = 2 * Math.PI * radius;
    const gap = total > 8 ? 1.2 : 2.4;
    const length = circumference / total - gap;
    const arcs = Array.from(
      { length: total },
      (_, index) =>
        `<circle class="rp-arc${index < done ? " is-done" : ""}" cx="9" cy="9" r="${radius}" stroke-dasharray="${length.toFixed(
          2
        )} ${(circumference - length).toFixed(2)}" stroke-dashoffset="${(-(index * circumference) / total - gap / 2).toFixed(2)}"/>`
    ).join("");
    return `<svg class="rp-ring" viewBox="0 0 18 18" aria-hidden="true">${arcs}</svg>`;
  }

  const RP_CHECK_SVG =
    '<svg class="rp-check-icon" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2 4.9 8.6 9.5 3.6"/></svg>';

  /**
   * Exact 5-step requirement progress stepper matching requirement-stages.js + requirement-sections.js:
   * when `segments` is provided (multiple tickets), development & review rings split into 1 arc per ticket.
   */
  function renderRealStepper({ lang, activeIndex, allDone = false, segments = {} }) {
    const ids = ["requirement", "development", "review", "merge", "delivery"];
    const labels =
      lang === "zh"
        ? ["需求记录", "开发", "审查", "合入", "交付"]
        : ["Record", "Build", "Review", "Merge", "Deliver"];

    const items = ids
      .map((id, i) => {
        const state = allDone || i < activeIndex ? "done" : i === activeIndex ? "current" : "pending";
        const seg = segments[id];
        const ring = seg && state !== "done" ? renderSegmentRing(seg) : "";
        const node =
          state === "done"
            ? `<span class="real-stepper__node">${RP_CHECK_SVG}</span>`
            : state === "pending"
              ? `<span class="real-stepper__node is-pending${ring ? " is-segmented" : ""}">${ring}</span>`
              : `<span class="real-stepper__node is-current${ring ? " is-segmented" : ""}">${ring}<span class="rp-pulse"></span></span>`;
        const titleParts = [labels[i]];
        if (seg)
          titleParts.push(lang === "zh" ? `票 ${seg.done}/${seg.total}` : `Tickets ${seg.done}/${seg.total}`);
        return `<li class="real-stepper__step" data-step="${id}" data-state="${state}" title="${titleParts.join(" · ")}">${node}<span class="real-stepper__label">${labels[i]}</span></li>`;
      })
      .join("");

    return `<ol class="real-stepper" aria-label="${lang === "zh" ? "需求阶段" : "Requirement stages"}">${items}</ol>`;
  }

  const DIFF_FILES = {
    "csv-stream.ts": {
      stat: "+42 -3",
      lines: [
        { cls: "ctx", text: "@@ -12,6 +12,11 @@ export async function* streamCsvRows" },
        { cls: "del", text: "- const rows = await cursor.toArray();" },
        { cls: "add", text: '+ yield "\\uFEFFid,created_at,status,amount\\n";' },
        { cls: "add", text: "+ for await (const batch of chunked(cursor, chunkSize)) {" },
        { cls: "add", text: '+   yield batch.map(formatCsvRow).join("");' },
        { cls: "add", text: "+ }" }
      ]
    },
    "job-runner.ts": {
      stat: "+18 -2",
      lines: [
        { cls: "ctx", text: "@@ -44,4 +44,9 @@ export async function runExportJob" },
        { cls: "del", text: "- await writeStream(target, rows);" },
        { cls: "add", text: "+ try { await pipeCsv(cursor, tmpHandle, signal); }" },
        { cls: "add", text: "+ finally {" },
        { cls: "add", text: "+   if (signal.aborted) await cleanupTemp(tmpHandle);" },
        { cls: "add", text: "+ }" }
      ]
    },
    "csv-stream.test.js": {
      stat: "+64 -0",
      lines: [
        { cls: "ctx", text: "@@ -0,0 +1,14 @@ test/csv-stream.test.js" },
        { cls: "add", text: "+ test('100k rows stays below 128 MiB RSS', async () => {" },
        { cls: "add", text: "+   const peak = await measureExportRss(100_000);" },
        { cls: "add", text: "+   assert.ok(peak < 128 * 1024 * 1024);" },
        { cls: "add", text: "+ });" }
      ]
    }
  };

  let openTicketIdx = 0;
  let activeDiffFile = "csv-stream.ts";

  const REAL_STAGES = {
    zh: [
      {
        windowPath: "工作 · formicand-core › 实现 CSV 批量流式导出",
        title: "真实桌面端 · 需求记录与右侧「需求进度」面板",
        guarantee: 2,
        render: () => `
        <div class="real-scene">
          <div class="real-split">
            <div class="real-pane">
              <div style="display:flex;flex-direction:column;gap:12px;">
                <div class="real-user-msg">为导出模块新增 CSV 批量流式导出功能：10 万行内存峰值控制在 128 MiB 以内，支持中途取消并清理临时文件，拆票独立审查并验收。</div>
                <div class="real-tool-pill">⚙ 执行了 2 项操作 · <span class="mono">project_ledger</span> · <span class="mono">project_development</span></div>
                <div class="real-assistant-msg">
                  <strong>已在需求台账查到既有导出模块规则</strong>，并基于 <span class="mono">main</span> 创建了隔离开发副本（不改动你当前工作目录）。已按 <strong>Full</strong> 路线写入 3 条完成标准，接下来准备拆票方案供你确认。
                </div>
              </div>
              <div class="wb-composer" style="padding:9px 12px;font-size:12px;">
                <span>运行中发出的消息会交给正在工作的 Main</span>
                <span class="mono" style="color:var(--ink-3);">claude-opus-4 · 高</span>
              </div>
            </div>

            <div class="real-pane real-pane--side">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div class="rp-eyebrow">需求进度</div>
                  <div class="rp-title">实现 CSV 批量流式导出</div>
                  <div class="rp-tags"><span class="rp-tag">内部</span><span class="rp-tag">Full</span></div>
                </div>
                <div class="rp-status"><span class="dot dot--review"></span><strong>需求记录</strong><span style="color:var(--ink-3);">v1 · 已开隔离副本</span></div>
                ${renderRealStepper({ lang: "zh", activeIndex: 0 })}
                <div class="rp-section">
                  <div class="rp-section__head"><span>完成标准</span><span class="mono">0 / 3</span></div>
                  <div class="rp-check"><span style="color:var(--ink-3);">○</span><span>10 万行导出内存峰值低于 128 MiB</span></div>
                  <div class="rp-check"><span style="color:var(--ink-3);">○</span><span>取消后自动清理临时文件句柄</span></div>
                  <div class="rp-check"><span style="color:var(--ink-3);">○</span><span>核验通过后发布到产出物列表</span></div>
                </div>
              </div>
              <div class="rp-usage"><span>用量</span><span class="mono">01:12 · 0.02M tokens ›</span></div>
            </div>
          </div>
        </div>`
      },
      {
        windowPath: "工作 · 确认卡片「确认需求的票」",
        title: "真实桌面端 · 对话内「确认 · 切票」交互卡片（可点击展开与确认）",
        guarantee: 2,
        render: () => {
          const tickets = [
            {
              id: "01",
              title: "分块流式 CSV 序列化器",
              files: ["src/export/csv-stream.ts", "test/csv-stream.test.js"],
              criteria: [
                "10 万行流式输出，峰值 RSS < 128 MiB（npm run test:unit）",
                "首行输出 UTF-8 BOM 与规范列头"
              ],
              preserve: "保留现有 JSON 导出接口与签名不变",
              outOfScope: "本次不做 Excel (.xlsx) 格式"
            },
            {
              id: "02",
              title: "进度事件与取消清理",
              files: ["src/export/job-runner.ts"],
              criteria: ["AbortSignal 触发后 200ms 内关闭并删除临时文件", "按批次上报已导出行数"],
              preserve: "不改动已有任务取消错误码",
              outOfScope: "不涉及前端进度条样式重做"
            },
            {
              id: "03",
              title: "回归测试与文档核对",
              files: ["test/export-e2e.test.js"],
              criteria: ["覆盖正常完成、取消清理、空表导出 3 条用例", "通过 npm run check:docs 校验"],
              preserve: "不引入真实外部网络依赖",
              outOfScope: "不修改发布脚本"
            }
          ];
          return `
        <div class="real-scene">
          <div class="confirm-card">
            <div class="confirm-card__head">
              <div>
                <div class="rp-eyebrow">待你确认 · 拆票方案</div>
                <div class="confirm-card__title">确认需求的票：实现 CSV 批量流式导出</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:5px;">
                <span class="badge" style="background:var(--warn-soft);color:var(--warn);">等待确认 · 3 张票</span>
                <div class="confirm-card__chain"><span>01</span>→<span>02</span>→<span>03</span></div>
              </div>
            </div>

            <div class="ticket-acc">
              ${tickets
                .map(
                  (t, i) => `
                <div class="ticket-acc__item" data-open="${String(i === openTicketIdx)}">
                  <button type="button" class="ticket-acc__btn" data-toggle-ticket="${i}">
                    <span class="ticket-acc__left">
                      <span style="color:var(--ink-3);font-size:11px;">${i === openTicketIdx ? "▾" : "▸"}</span>
                      <span class="mono" style="color:var(--ink-3);font-size:11.5px;">${t.id}</span>
                      <span>${t.title}</span>
                    </span>
                    <span class="ticket-acc__files">
                      ${t.files.map((f) => `<span class="file-chip">${f}</span>`).join("")}
                    </span>
                  </button>
                  <div class="ticket-acc__body">
                    <div><strong style="color:var(--ink);">完成标准：</strong>${t.criteria.join("；")}</div>
                    <div><strong style="color:var(--ink);">不要改动：</strong>${t.preserve}</div>
                    <div><strong style="color:var(--ink);">不在此票内：</strong>${t.outOfScope}</div>
                  </div>
                </div>`
                )
                .join("")}
            </div>

            <div class="confirm-card__foot">
              <div class="confirm-card__input">输入修改意见，或直接确认开始按票开发…</div>
              <button type="button" class="confirm-card__reject" data-jump-stage="0">拒绝</button>
              <button type="button" class="confirm-card__ok" data-jump-stage="2">✓ 确认这些票</button>
            </div>
          </div>
        </div>`;
        }
      },
      {
        windowPath: "观测 · 运行（实时脉冲泳道）",
        title: "真实桌面端 · 「观测 → 运行」实时脉冲泳道（Main 与子代理并行轨迹）",
        guarantee: 0,
        render: (theme) => `
        <div class="real-scene">
          <div class="real-pane--full" style="padding:18px 20px;">
            <div class="light-pulse__head">
              <div style="display:flex;align-items:center;gap:10px;">
                <strong style="font-size:15.5px;">运行</strong>
                <span class="badge badge--ok"><span class="dot dot--ok"></span>实时</span>
              </div>
              <div class="light-pulse__legend">
                <span class="legend-swatch"><i style="background:var(--ink);"></i>开发</span>
                <span class="legend-swatch"><i style="background:var(--review);"></i>审查</span>
                <span class="legend-swatch"><i style="background:var(--ok);"></i>合入</span>
                <span class="legend-swatch"><i style="background:var(--warn);"></i>等待</span>
                <span class="rp-tag mono" style="margin-left:4px;">30 分</span>
              </div>
            </div>

            <div class="light-pulse__axis">
              <span>-30 分</span>
              <span>-20 分</span>
              <span>-10 分</span>
              <span style="color:var(--ok);font-weight:600;">现在</span>
            </div>

            <div class="lane-group">
              <div class="lane-group__title">
                <span>本机</span>
                <span class="rp-tag">对内</span>
                <span class="dot dot--ok"></span>
              </div>
              <div class="lane-row">
                <div class="lane-row__meta" style="flex-direction:column;align-items:flex-start;gap:2px;">
                  <strong>实现 CSV 批量流式导出</strong>
                  <span class="mono" style="font-size:10.5px;color:var(--ink-3);">formicand-core · 开发 · 2 个子代理</span>
                </div>
                <svg class="pulse-svg" width="100%" height="24" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--ink)" opacity="0.4" d="M0 24 L26 24 L36 10 L48 22 L62 12 L76 20 L92 8 L108 21 L122 11 L138 19 L154 7 L168 20 L184 12 L202 18 L218 6 L232 22 L248 14 L268 18 L284 9 L302 21 L320 13 L340 20 L356 10 L374 22 L396 15 L420 24" />
                  <path class="pulse-svg__sweep" stroke="var(--ink)" d="M0 24 L26 24 L36 10 L48 22 L62 12 L76 20 L92 8 L108 21 L122 11 L138 19 L154 7 L168 20 L184 12 L202 18 L218 6 L232 22 L248 14 L268 18 L284 9 L302 21 L320 13 L340 20 L356 10 L374 22 L396 15 L420 24" />
                </svg>
                <span class="lane-row__time">26 分</span>
              </div>
              <div class="lane-row">
                <div class="lane-row__meta lane-row__meta--indent">
                  <img class="ant-avatar ant-avatar--sm" src="./assets/agents/ant-01-${theme}.webp" alt="Atta" />
                  <span>Executor · Atta</span>
                </div>
                <svg class="pulse-svg" width="100%" height="20" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--ok)" d="M0 22 L42 22 L54 12 L70 19 L88 11 L106 18 L124 9 L142 19 L160 12 L180 18 L198 10 L218 17 L238 11 L260 19 L282 12 L306 18 L328 11 L354 19 L380 13 L406 20 L420 22" />
                </svg>
                <span class="lane-row__time" style="color:var(--ok);">已完成</span>
              </div>
              <div class="lane-row">
                <div class="lane-row__meta lane-row__meta--indent">
                  <img class="ant-avatar ant-avatar--sm" src="./assets/agents/ant-08-${theme}.webp" alt="Lasius" />
                  <span>Reviewer · Lasius</span>
                </div>
                <svg class="pulse-svg" width="100%" height="20" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--review)" opacity="0.4" d="M0 20 L18 20 L30 9 L44 19 L58 7 L74 18 L90 10 L108 17 L126 6 L142 20 L160 11 L178 18 L196 8 L214 19 L232 10 L250 18 L272 9 L292 19 L314 11 L336 18 L360 10 L384 19 L404 12 L420 20" />
                  <path class="pulse-svg__sweep" stroke="var(--review)" d="M0 20 L18 20 L30 9 L44 19 L58 7 L74 18 L90 10 L108 17 L126 6 L142 20 L160 11 L178 18 L196 8 L214 19 L232 10 L250 18 L272 9 L292 19 L314 11 L336 18 L360 10 L384 19 L404 12 L420 20" />
                </svg>
                <span class="lane-row__time" style="color:var(--review);">09 分</span>
              </div>
            </div>

            <div class="lane-group">
              <div class="lane-group__title">
                <span>runner-01</span>
                <span class="rp-tag">对外</span>
                <span class="mono" style="font-size:11px;color:var(--ink-3);">常驻 1/3</span>
                <span class="dot dot--ok"></span>
              </div>
              <div class="lane-row">
                <div class="lane-row__meta" style="font-weight:500;">Webhook 签名验签</div>
                <svg class="pulse-svg" width="100%" height="18" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--ink-2)" d="M0 24 L26 24 L36 10 L48 22 L62 12 L76 20 L92 8 L108 21 L122 11 L138 19 L154 7 L168 20 L184 12 L202 18 L218 6 L232 22 L248 14 L268 18 L284 9 L302 21 L320 13 L340 20 L356 10 L374 22 L396 15 L420 24" />
                </svg>
                <span class="lane-row__time">20 分</span>
              </div>
            </div>
          </div>
        </div>`
      },
      {
        windowPath: "工作 · 候选 839485c7 查看 diff + 右侧需求进度（审查中）",
        title: "真实桌面端 · 候选改动 diff 查看器与右侧「审查中」面板（可切换文件）",
        guarantee: 1,
        render: (theme) => {
          const cur = DIFF_FILES[activeDiffFile] || DIFF_FILES["csv-stream.ts"];
          return `
        <div class="real-scene">
          <div class="real-split">
            <div class="real-pane">
              <div style="display:flex;flex-direction:column;gap:10px;flex:1;">
                <div class="scene-head-row">
                  <span class="mono" style="font-size:12.5px;font-weight:600;">候选 839485c7 · 查看 diff</span>
                  <span class="badge badge--review">独立审查中</span>
                </div>
                <div class="diff-tabs" role="tablist">
                  ${Object.entries(DIFF_FILES)
                    .map(
                      ([name, d]) => `
                    <button type="button" class="diff-tab" role="tab" aria-selected="${String(name === activeDiffFile)}" data-diff-file="${name}">
                      <span>${name}</span>
                      <span style="color:var(--ok);">${d.stat}</span>
                    </button>`
                    )
                    .join("")}
                </div>
                <div class="real-diff-box">
                  ${cur.lines.map((l) => `<div class="diff-line diff-line--${l.cls}">${l.text}</div>`).join("")}
                </div>
              </div>
              <div class="reviewer-banner">
                <span class="scene-actor" style="white-space:nowrap;">
                  <img class="ant-avatar ant-avatar--sm" src="./assets/agents/ant-08-${theme}.webp" alt="Lasius" />
                  <span><strong>Reviewer Lasius</strong> · 核验取消与句柄回收</span>
                </span>
                <span class="mono" style="color:var(--review);font-size:11px;white-space:nowrap;flex-shrink:0;">reviewId: rev_02</span>
              </div>
            </div>

            <div class="real-pane real-pane--side">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div class="rp-eyebrow">需求进度</div>
                  <div class="rp-title">实现 CSV 批量流式导出</div>
                </div>
                <div class="rp-status"><span class="dot dot--review"></span><strong>开发中</strong><span style="color:var(--ink-3);">票 02 审查中 · Reviewer Lasius</span></div>
                ${renderRealStepper({
                  lang: "zh",
                  activeIndex: 1,
                  segments: { development: { done: 2, total: 3 }, review: { done: 1, total: 3 } }
                })}
                <div class="rp-section">
                  <div class="rp-section__head"><span>票</span><span class="mono">1/3 已并入</span></div>
                  <div class="rp-ticket"><span><span class="mono" style="color:var(--ink-3);">01</span> 分块流式 CSV 序列化器</span><span style="color:var(--ok);">已并入</span></div>
                  <div class="rp-ticket"><span><span class="mono" style="color:var(--ink-3);">02</span> 进度事件与取消清理</span><span style="color:var(--review);">审查中</span></div>
                  <div class="rp-ticket"><span><span class="mono" style="color:var(--ink-3);">03</span> 回归测试与文档核对</span><span style="color:var(--ink-3);">已确认</span></div>
                </div>
                <div class="rp-section">
                  <div class="rp-section__head"><span>改动 3</span><span style="color:var(--ink-3);">候选 839485c7</span></div>
                  <div class="rp-diff-card">
                    <div class="wb-diff__row"><span>csv-stream.ts</span><span style="color:var(--ok);">+42 -3</span></div>
                    <div class="wb-diff__row"><span>job-runner.ts</span><span style="color:var(--ok);">+18 -2</span></div>
                    <div class="wb-diff__row"><span>csv-stream.test.js</span><span style="color:var(--ok);">+64 -0</span></div>
                  </div>
                </div>
              </div>
              <div class="rp-usage"><span>用量</span><span class="mono">19:40 · 0.17M tokens ›</span></div>
            </div>
          </div>
        </div>`;
        }
      },
      {
        windowPath: "观测 · 总览 + 需求进度（已合入 main & 产出物附件）",
        title: "真实桌面端 · 合入完成态（右侧全绿交付 + 观测总览推进至待发布）",
        guarantee: 1,
        render: () => `
        <div class="real-scene">
          <div class="real-split">
            <div class="real-pane">
              <div style="display:flex;flex-direction:column;gap:12px;">
                <div class="scene-head-row">
                  <strong style="font-size:15px;">观测 · 总览</strong>
                  <span class="badge badge--ok">已并入 main</span>
                </div>
                <div class="ov-stats-row">
                  <div class="ov-node-card">
                    <div class="scene-head-row"><span style="font-size:12px;font-weight:600;">本机 · 对内</span><span class="dot dot--ok"></span></div>
                    <div class="ov-nums">
                      <div><strong>1</strong><span>运行中</span></div>
                      <div><strong>0</strong><span>等待你</span></div>
                      <div><strong style="color:var(--ok);">3</strong><span>本周合入</span></div>
                    </div>
                  </div>
                  <div class="ov-node-card">
                    <div class="scene-head-row"><span style="font-size:12px;font-weight:600;">runner-01 · 对外</span><span class="dot dot--ok"></span></div>
                    <div class="ov-nums">
                      <div><strong>1/3</strong><span>常驻</span></div>
                      <div><strong>1/2</strong><span>接续</span></div>
                      <div><strong>1</strong><span>待认领</span></div>
                    </div>
                  </div>
                </div>
                <div class="ov-matrix">
                  <div style="font-size:12px;font-weight:600;margin-bottom:2px;">需求进展</div>
                  <div class="ov-matrix__row" style="color:var(--ink-3);">
                    <span>项目</span><span style="text-align:center;">待认领</span><span style="text-align:center;">开发</span><span style="text-align:center;">审查</span><span style="text-align:center;">待合入</span><span style="text-align:center;">待发布</span>
                  </div>
                  <div class="ov-matrix__row">
                    <span class="mono">formicand-core</span>
                    <span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell ov-cell--active">1</span>
                  </div>
                  <div class="ov-matrix__row">
                    <span class="mono">checkout-web</span>
                    <span class="ov-cell">·</span><span class="ov-cell ov-cell--warn">1</span><span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell">·</span>
                  </div>
                </div>
              </div>
              <div class="rp-usage" style="padding-top:10px;">
                <span class="mono">main ← 839485c7</span>
                <span>台账 summary / history 已同步更新</span>
              </div>
            </div>

            <div class="real-pane real-pane--side">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div class="rp-eyebrow">需求进度</div>
                  <div class="rp-title">实现 CSV 批量流式导出</div>
                </div>
                <div class="rp-status"><span class="dot dot--ok"></span><strong style="color:var(--ok);">已合入 main</strong></div>
                ${renderRealStepper({ lang: "zh", activeIndex: 4, allDone: true })}
                <div class="rp-section">
                  <div class="rp-section__head"><span>完成标准</span><span class="mono" style="color:var(--ok);">3 / 3</span></div>
                  <div class="rp-check rp-check--done"><span style="color:var(--ok);">✓</span><span>10 万行导出内存峰值低于 128 MiB</span></div>
                  <div class="rp-check rp-check--done"><span style="color:var(--ok);">✓</span><span>取消后自动清理临时文件句柄</span></div>
                  <div class="rp-check rp-check--done"><span style="color:var(--ok);">✓</span><span>核验通过后发布到产出物列表</span></div>
                </div>
                <div class="rp-section">
                  <div class="rp-section__head"><span>附件 1</span><span style="color:var(--ok);">已发布</span></div>
                  <div class="rp-attach">
                    <span>csv-export-report.md</span>
                    <span style="color:var(--ink-3);">↓</span>
                  </div>
                </div>
              </div>
              <div class="rp-usage"><span>用量</span><span class="mono">24:18 · 0.22M tokens ›</span></div>
            </div>
          </div>
        </div>`
      }
    ],
    en: [
      {
        windowPath: "Work · formicand-core › Streaming CSV batch export",
        title: "Real Desktop UI · Requirement Log & Right-Hand Delivery Panel",
        guarantee: 2,
        render: () => `
        <div class="real-scene">
          <div class="real-split">
            <div class="real-pane">
              <div style="display:flex;flex-direction:column;gap:12px;">
                <div class="real-user-msg">Add streaming CSV batch export: keep 100k-row peak RSS under 128 MiB, support mid-flight cancel with temp cleanup, split tickets and run independent review.</div>
                <div class="real-tool-pill">⚙ Ran 2 tool calls · <span class="mono">project_ledger</span> · <span class="mono">project_development</span></div>
                <div class="real-assistant-msg">
                  <strong>Located the existing export feature in the ledger</strong> and created an isolated checkout off <span class="mono">main</span> without touching your working tree. Logged 3 completion criteria on the <strong>Full</strong> route and preparing tickets for your confirmation.
                </div>
              </div>
              <div class="wb-composer" style="padding:9px 12px;font-size:12px;">
                <span>Messages sent while running go straight to Main</span>
                <span class="mono" style="color:var(--ink-3);">claude-opus-4 · high</span>
              </div>
            </div>

            <div class="real-pane real-pane--side">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div class="rp-eyebrow">Delivery</div>
                  <div class="rp-title">Streaming CSV batch export</div>
                  <div class="rp-tags"><span class="rp-tag">Internal</span><span class="rp-tag">Full</span></div>
                </div>
                <div class="rp-status"><span class="dot dot--review"></span><strong>Recorded</strong><span style="color:var(--ink-3);">v1 · isolated checkout</span></div>
                ${renderRealStepper({ lang: "en", activeIndex: 0 })}
                <div class="rp-section">
                  <div class="rp-section__head"><span>Acceptance</span><span class="mono">0 / 3</span></div>
                  <div class="rp-check"><span style="color:var(--ink-3);">○</span><span>100k-row export peak RSS under 128 MiB</span></div>
                  <div class="rp-check"><span style="color:var(--ink-3);">○</span><span>Auto-clean temp handles on cancel</span></div>
                  <div class="rp-check"><span style="color:var(--ink-3);">○</span><span>Publish report to artifacts list</span></div>
                </div>
              </div>
              <div class="rp-usage"><span>Usage</span><span class="mono">01:12 · 0.02M tokens ›</span></div>
            </div>
          </div>
        </div>`
      },
      {
        windowPath: "Work · Inline Confirmation Card (Confirm Tickets)",
        title: "Real Desktop UI · Inline Ticket Confirmation Card (Interactive)",
        guarantee: 2,
        render: () => {
          const tickets = [
            {
              id: "01",
              title: "Chunked streaming CSV serializer",
              files: ["src/export/csv-stream.ts", "test/csv-stream.test.js"],
              criteria: ["100k-row peak RSS < 128 MiB (npm run test:unit)", "Emit UTF-8 BOM + column header"],
              preserve: "Keep existing JSON export API unchanged",
              outOfScope: "No Excel (.xlsx) export in this ticket"
            },
            {
              id: "02",
              title: "Progress events & cancel cleanup",
              files: ["src/export/job-runner.ts"],
              criteria: [
                "Close & unlink temp file within 200ms on AbortSignal",
                "Report exported row count per chunk"
              ],
              preserve: "Keep existing job cancellation error code",
              outOfScope: "No frontend progress bar redesign"
            },
            {
              id: "03",
              title: "Regression tests & doc checks",
              files: ["test/export-e2e.test.js"],
              criteria: ["Cover success, cancel cleanup, and empty CSV", "Pass npm run check:docs"],
              preserve: "No external network dependencies in tests",
              outOfScope: "No release script modifications"
            }
          ];
          return `
        <div class="real-scene">
          <div class="confirm-card">
            <div class="confirm-card__head">
              <div>
                <div class="rp-eyebrow">Awaiting your confirmation</div>
                <div class="confirm-card__title">Confirm tickets: Streaming CSV batch export</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:5px;">
                <span class="badge" style="background:var(--warn-soft);color:var(--warn);">Pending · 3 tickets</span>
                <div class="confirm-card__chain"><span>01</span>→<span>02</span>→<span>03</span></div>
              </div>
            </div>

            <div class="ticket-acc">
              ${tickets
                .map(
                  (t, i) => `
                <div class="ticket-acc__item" data-open="${String(i === openTicketIdx)}">
                  <button type="button" class="ticket-acc__btn" data-toggle-ticket="${i}">
                    <span class="ticket-acc__left">
                      <span style="color:var(--ink-3);font-size:11px;">${i === openTicketIdx ? "▾" : "▸"}</span>
                      <span class="mono" style="color:var(--ink-3);font-size:11.5px;">${t.id}</span>
                      <span>${t.title}</span>
                    </span>
                    <span class="ticket-acc__files">
                      ${t.files.map((f) => `<span class="file-chip">${f}</span>`).join("")}
                    </span>
                  </button>
                  <div class="ticket-acc__body">
                    <div><strong style="color:var(--ink);">Criteria:</strong> ${t.criteria.join("; ")}</div>
                    <div><strong style="color:var(--ink);">Preserve:</strong> ${t.preserve}</div>
                    <div><strong style="color:var(--ink);">Out of scope:</strong> ${t.outOfScope}</div>
                  </div>
                </div>`
                )
                .join("")}
            </div>

            <div class="confirm-card__foot">
              <div class="confirm-card__input">Add feedback, or confirm to begin worktree development…</div>
              <button type="button" class="confirm-card__reject" data-jump-stage="0">Reject</button>
              <button type="button" class="confirm-card__ok" data-jump-stage="2">✓ Confirm tickets</button>
            </div>
          </div>
        </div>`;
        }
      },
      {
        windowPath: "Observe · Runs (Live Pulse Swimlanes)",
        title: "Real Desktop UI · Observe → Live Execution Pulse Swimlanes",
        guarantee: 0,
        render: (theme) => `
        <div class="real-scene">
          <div class="real-pane--full" style="padding:18px 20px;">
            <div class="light-pulse__head">
              <div style="display:flex;align-items:center;gap:10px;">
                <strong style="font-size:15.5px;">Runs</strong>
                <span class="badge badge--ok"><span class="dot dot--ok"></span>Live</span>
              </div>
              <div class="light-pulse__legend">
                <span class="legend-swatch"><i style="background:var(--ink);"></i>Build</span>
                <span class="legend-swatch"><i style="background:var(--review);"></i>Review</span>
                <span class="legend-swatch"><i style="background:var(--ok);"></i>Merge</span>
                <span class="legend-swatch"><i style="background:var(--warn);"></i>Wait</span>
                <span class="rp-tag mono" style="margin-left:4px;">30m</span>
              </div>
            </div>

            <div class="light-pulse__axis">
              <span>-30m</span><span>-20m</span><span>-10m</span>
              <span style="color:var(--ok);font-weight:600;">Now</span>
            </div>

            <div class="lane-group">
              <div class="lane-group__title"><span>Local</span><span class="rp-tag">Internal</span><span class="dot dot--ok"></span></div>
              <div class="lane-row">
                <div class="lane-row__meta" style="flex-direction:column;align-items:flex-start;gap:2px;">
                  <strong>Streaming CSV batch export</strong>
                  <span class="mono" style="font-size:10.5px;color:var(--ink-3);">formicand-core · Build · 2 subagents</span>
                </div>
                <svg class="pulse-svg" width="100%" height="24" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--ink)" opacity="0.4" d="M0 24 L26 24 L36 10 L48 22 L62 12 L76 20 L92 8 L108 21 L122 11 L138 19 L154 7 L168 20 L184 12 L202 18 L218 6 L232 22 L248 14 L268 18 L284 9 L302 21 L320 13 L340 20 L356 10 L374 22 L396 15 L420 24" />
                  <path class="pulse-svg__sweep" stroke="var(--ink)" d="M0 24 L26 24 L36 10 L48 22 L62 12 L76 20 L92 8 L108 21 L122 11 L138 19 L154 7 L168 20 L184 12 L202 18 L218 6 L232 22 L248 14 L268 18 L284 9 L302 21 L320 13 L340 20 L356 10 L374 22 L396 15 L420 24" />
                </svg>
                <span class="lane-row__time">26m</span>
              </div>
              <div class="lane-row">
                <div class="lane-row__meta lane-row__meta--indent">
                  <img class="ant-avatar ant-avatar--sm" src="./assets/agents/ant-01-${theme}.webp" alt="Atta" />
                  <span>Executor · Atta</span>
                </div>
                <svg class="pulse-svg" width="100%" height="20" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--ok)" d="M0 22 L42 22 L54 12 L70 19 L88 11 L106 18 L124 9 L142 19 L160 12 L180 18 L198 10 L218 17 L238 11 L260 19 L282 12 L306 18 L328 11 L354 19 L380 13 L406 20 L420 22" />
                </svg>
                <span class="lane-row__time" style="color:var(--ok);">Done</span>
              </div>
              <div class="lane-row">
                <div class="lane-row__meta lane-row__meta--indent">
                  <img class="ant-avatar ant-avatar--sm" src="./assets/agents/ant-08-${theme}.webp" alt="Lasius" />
                  <span>Reviewer · Lasius</span>
                </div>
                <svg class="pulse-svg" width="100%" height="20" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--review)" opacity="0.4" d="M0 20 L18 20 L30 9 L44 19 L58 7 L74 18 L90 10 L108 17 L126 6 L142 20 L160 11 L178 18 L196 8 L214 19 L232 10 L250 18 L272 9 L292 19 L314 11 L336 18 L360 10 L384 19 L404 12 L420 20" />
                  <path class="pulse-svg__sweep" stroke="var(--review)" d="M0 20 L18 20 L30 9 L44 19 L58 7 L74 18 L90 10 L108 17 L126 6 L142 20 L160 11 L178 18 L196 8 L214 19 L232 10 L250 18 L272 9 L292 19 L314 11 L336 18 L360 10 L384 19 L404 12 L420 20" />
                </svg>
                <span class="lane-row__time" style="color:var(--review);">09m</span>
              </div>
            </div>

            <div class="lane-group">
              <div class="lane-group__title"><span>runner-01</span><span class="rp-tag">External</span><span class="mono" style="font-size:11px;color:var(--ink-3);">Resident 1/3</span><span class="dot dot--ok"></span></div>
              <div class="lane-row">
                <div class="lane-row__meta" style="font-weight:500;">Webhook signature verification</div>
                <svg class="pulse-svg" width="100%" height="18" viewBox="0 0 420 28" preserveAspectRatio="none">
                  <path class="pulse-svg__line" stroke="var(--ink-2)" d="M0 24 L26 24 L36 10 L48 22 L62 12 L76 20 L92 8 L108 21 L122 11 L138 19 L154 7 L168 20 L184 12 L202 18 L218 6 L232 22 L248 14 L268 18 L284 9 L302 21 L320 13 L340 20 L356 10 L374 22 L396 15 L420 24" />
                </svg>
                <span class="lane-row__time">20m</span>
              </div>
            </div>
          </div>
        </div>`
      },
      {
        windowPath: "Work · Candidate 839485c7 Diff Viewer + Delivery Panel (In Review)",
        title: "Real Desktop UI · Candidate Diff Viewer & Right-Hand Review State",
        guarantee: 1,
        render: (theme) => {
          const cur = DIFF_FILES[activeDiffFile] || DIFF_FILES["csv-stream.ts"];
          return `
        <div class="real-scene">
          <div class="real-split">
            <div class="real-pane">
              <div style="display:flex;flex-direction:column;gap:10px;flex:1;">
                <div class="scene-head-row">
                  <span class="mono" style="font-size:12.5px;font-weight:600;">Candidate 839485c7 · View diff</span>
                  <span class="badge badge--review">Peer review</span>
                </div>
                <div class="diff-tabs" role="tablist">
                  ${Object.entries(DIFF_FILES)
                    .map(
                      ([name, d]) => `
                    <button type="button" class="diff-tab" role="tab" aria-selected="${String(name === activeDiffFile)}" data-diff-file="${name}">
                      <span>${name}</span>
                      <span style="color:var(--ok);">${d.stat}</span>
                    </button>`
                    )
                    .join("")}
                </div>
                <div class="real-diff-box">
                  ${cur.lines.map((l) => `<div class="diff-line diff-line--${l.cls}">${l.text}</div>`).join("")}
                </div>
              </div>
              <div class="reviewer-banner">
                <span class="scene-actor" style="white-space:nowrap;">
                  <img class="ant-avatar ant-avatar--sm" src="./assets/agents/ant-08-${theme}.webp" alt="Lasius" />
                  <span><strong>Reviewer Lasius</strong> · checking cancel cleanup</span>
                </span>
                <span class="mono" style="color:var(--review);font-size:11px;white-space:nowrap;flex-shrink:0;">reviewId: rev_02</span>
              </div>
            </div>

            <div class="real-pane real-pane--side">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div class="rp-eyebrow">Delivery</div>
                  <div class="rp-title">Streaming CSV batch export</div>
                </div>
                <div class="rp-status"><span class="dot dot--review"></span><strong>In development</strong><span style="color:var(--ink-3);">Ticket 02 · Reviewer Lasius</span></div>
                ${renderRealStepper({
                  lang: "en",
                  activeIndex: 1,
                  segments: { development: { done: 2, total: 3 }, review: { done: 1, total: 3 } }
                })}
                <div class="rp-section">
                  <div class="rp-section__head"><span>Tickets</span><span class="mono">1/3 merged</span></div>
                  <div class="rp-ticket"><span><span class="mono" style="color:var(--ink-3);">01</span> Chunked CSV serializer</span><span style="color:var(--ok);">Merged</span></div>
                  <div class="rp-ticket"><span><span class="mono" style="color:var(--ink-3);">02</span> Progress & cancel</span><span style="color:var(--review);">Reviewing</span></div>
                  <div class="rp-ticket"><span><span class="mono" style="color:var(--ink-3);">03</span> Tests & docs</span><span style="color:var(--ink-3);">Confirmed</span></div>
                </div>
                <div class="rp-section">
                  <div class="rp-section__head"><span>Changes 3</span><span style="color:var(--ink-3);">839485c7</span></div>
                  <div class="rp-diff-card">
                    <div class="wb-diff__row"><span>csv-stream.ts</span><span style="color:var(--ok);">+42 -3</span></div>
                    <div class="wb-diff__row"><span>job-runner.ts</span><span style="color:var(--ok);">+18 -2</span></div>
                    <div class="wb-diff__row"><span>csv-stream.test.js</span><span style="color:var(--ok);">+64 -0</span></div>
                  </div>
                </div>
              </div>
              <div class="rp-usage"><span>Usage</span><span class="mono">19:40 · 0.17M tokens ›</span></div>
            </div>
          </div>
        </div>`;
        }
      },
      {
        windowPath: "Observe · Overview + Delivery Panel (Merged & Artifact Published)",
        title: "Real Desktop UI · Merged State, Artifact Download & Observe Overview",
        guarantee: 1,
        render: () => `
        <div class="real-scene">
          <div class="real-split">
            <div class="real-pane">
              <div style="display:flex;flex-direction:column;gap:12px;">
                <div class="scene-head-row">
                  <strong style="font-size:15px;">Observe · Overview</strong>
                  <span class="badge badge--ok">Merged into main</span>
                </div>
                <div class="ov-stats-row">
                  <div class="ov-node-card">
                    <div class="scene-head-row"><span style="font-size:12px;font-weight:600;">Local · Internal</span><span class="dot dot--ok"></span></div>
                    <div class="ov-nums">
                      <div><strong>1</strong><span>Active</span></div>
                      <div><strong>0</strong><span>Waiting</span></div>
                      <div><strong style="color:var(--ok);">3</strong><span>Merged</span></div>
                    </div>
                  </div>
                  <div class="ov-node-card">
                    <div class="scene-head-row"><span style="font-size:12px;font-weight:600;">runner-01 · External</span><span class="dot dot--ok"></span></div>
                    <div class="ov-nums">
                      <div><strong>1/3</strong><span>Resident</span></div>
                      <div><strong>1/2</strong><span>Cont.</span></div>
                      <div><strong>1</strong><span>Queued</span></div>
                    </div>
                  </div>
                </div>
                <div class="ov-matrix">
                  <div style="font-size:12px;font-weight:600;margin-bottom:2px;">Requirement Progress</div>
                  <div class="ov-matrix__row" style="color:var(--ink-3);">
                    <span>Project</span><span style="text-align:center;">Open</span><span style="text-align:center;">Build</span><span style="text-align:center;">Review</span><span style="text-align:center;">Merge</span><span style="text-align:center;">Ship</span>
                  </div>
                  <div class="ov-matrix__row">
                    <span class="mono">formicand-core</span>
                    <span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell ov-cell--active">1</span>
                  </div>
                  <div class="ov-matrix__row">
                    <span class="mono">checkout-web</span>
                    <span class="ov-cell">·</span><span class="ov-cell ov-cell--warn">1</span><span class="ov-cell">·</span><span class="ov-cell">·</span><span class="ov-cell">·</span>
                  </div>
                </div>
              </div>
              <div class="rp-usage" style="padding-top:10px;">
                <span class="mono">main ← 839485c7</span>
                <span>Ledger summary & history updated</span>
              </div>
            </div>

            <div class="real-pane real-pane--side">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div>
                  <div class="rp-eyebrow">Delivery</div>
                  <div class="rp-title">Streaming CSV batch export</div>
                </div>
                <div class="rp-status"><span class="dot dot--ok"></span><strong style="color:var(--ok);">Merged to main</strong></div>
                ${renderRealStepper({ lang: "en", activeIndex: 4, allDone: true })}
                <div class="rp-section">
                  <div class="rp-section__head"><span>Acceptance</span><span class="mono" style="color:var(--ok);">3 / 3</span></div>
                  <div class="rp-check rp-check--done"><span style="color:var(--ok);">✓</span><span>100k-row peak RSS below 128 MiB</span></div>
                  <div class="rp-check rp-check--done"><span style="color:var(--ok);">✓</span><span>Auto-clean temp handles on cancel</span></div>
                  <div class="rp-check rp-check--done"><span style="color:var(--ok);">✓</span><span>Published to artifacts list</span></div>
                </div>
                <div class="rp-section">
                  <div class="rp-section__head"><span>Artifacts 1</span><span style="color:var(--ok);">Published</span></div>
                  <div class="rp-attach">
                    <span>csv-export-report.md</span>
                    <span style="color:var(--ink-3);">↓</span>
                  </div>
                </div>
              </div>
              <div class="rp-usage"><span>Usage</span><span class="mono">24:18 · 0.22M tokens ›</span></div>
            </div>
          </div>
        </div>`
      }
    ]
  };

  const params = new URLSearchParams(location.search);
  let currentTheme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  let currentLang = params.get("lang") || readStore("formicand-site-lang") || "zh";
  if (currentLang !== "zh" && currentLang !== "en") currentLang = "zh";
  let currentStage = 1; // Start on the iconic real Ticket Confirmation Card or Stage 03? Start on Stage 02 (确认 · 切票) or 03! Let's start on Stage 02 (index 1) so user immediately sees the real interactive confirmation card!
  let autoplayTimer = null;

  function updateAutoplayButton() {
    const btn = document.getElementById("stage-autoplay");
    const lbl = document.getElementById("stage-autoplay-label");
    if (!btn || !lbl) return;
    const playing = autoplayTimer !== null;
    btn.setAttribute("aria-pressed", String(playing));
    lbl.textContent = I18N[currentLang][playing ? "theatre.pause" : "theatre.autoplay"];
  }

  function stopAutoplay() {
    if (autoplayTimer !== null) {
      clearInterval(autoplayTimer);
      autoplayTimer = null;
      updateAutoplayButton();
    }
  }

  function toggleAutoplay() {
    if (autoplayTimer !== null) {
      stopAutoplay();
      return;
    }
    autoplayTimer = setInterval(() => {
      applyStage((currentStage + 1) % 5);
    }, 3600);
    updateAutoplayButton();
  }

  function bindSceneInteractions() {
    const canvas = document.getElementById("theatre-canvas");
    if (!canvas) return;
    canvas.querySelectorAll("[data-toggle-ticket]").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopAutoplay();
        openTicketIdx = Number(btn.dataset.toggleTicket);
        applyStage(1);
      });
    });
    canvas.querySelectorAll("[data-jump-stage]").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopAutoplay();
        applyStage(Number(btn.dataset.jumpStage));
      });
    });
    canvas.querySelectorAll("[data-diff-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopAutoplay();
        activeDiffFile = btn.dataset.diffFile;
        applyStage(3);
      });
    });
  }

  function applyStage(idx) {
    currentStage = idx;
    const info = REAL_STAGES[currentLang][idx];
    const steps = document.querySelectorAll(".timeline__step");
    steps.forEach((step, i) => {
      const dot = step.querySelector(".dot");
      const num = step.querySelector(".timeline__num");
      if (i === idx) step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
      if (dot) {
        dot.className =
          i < idx
            ? "dot dot--ok"
            : i === idx
              ? i === 3
                ? "dot dot--review"
                : "dot dot--ink"
              : "dot dot--ring";
      }
      if (num) {
        num.className =
          i < idx
            ? "timeline__num timeline__num--ok"
            : i === idx && i === 3
              ? "timeline__num timeline__num--review"
              : "timeline__num";
      }
    });

    const bar = document.getElementById("timeline-progress-bar");
    if (bar) bar.style.width = `${((idx + 1) / 5) * 100}%`;

    const pill = document.getElementById("theatre-pill");
    if (pill) pill.textContent = `0${idx + 1} / 05`;

    const trace = document.getElementById("stage-caption-trace");
    if (trace) trace.textContent = info.windowPath;

    const canvas = document.getElementById("theatre-canvas");
    if (canvas) {
      canvas.innerHTML = info.render(currentTheme);
      bindSceneInteractions();
    }

    const capTitle = document.getElementById("stage-caption-title");
    if (capTitle) capTitle.textContent = info.title;

    document.querySelectorAll(".guarantee[data-guarantee]").forEach((el) => {
      el.dataset.active = String(Number(el.dataset.guarantee) === info.guarantee);
    });
  }

  function renderProviders(theme) {
    const grid = document.getElementById("provider-grid");
    if (!grid) return;
    const dir = theme === "light" ? "light" : "dark";
    grid.innerHTML = PROVIDERS.map(
      (p) =>
        `<div class="provider-cell"><img src="./assets/providers/${dir}/${p.file}" alt="${p.name}" /><span>${p.name}</span></div>`
    ).join("");
  }

  function applyTheme(theme) {
    currentTheme = theme;
    document.documentElement.dataset.theme = theme;
    writeStore("formicand-site-theme", theme);

    const invTheme = theme === "dark" ? "light" : "dark";
    document.querySelectorAll("[data-set-theme]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.setTheme === theme));
    });
    document.querySelectorAll("img[data-ant]").forEach((img) => {
      img.src = `./assets/agents/ant-${img.dataset.ant}-${theme}.webp`;
    });
    document.querySelectorAll("img[data-ant-inv]").forEach((img) => {
      img.src = `./assets/agents/ant-${img.dataset.antInv}-${invTheme}.webp`;
    });
    renderProviders(theme);
    applyStage(currentStage);
  }

  function applyLang(lang) {
    currentLang = lang;
    writeStore("formicand-site-lang", lang);
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
    const dict = I18N[lang];
    document.title = dict.title;

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n;
      if (dict[key] !== undefined) el.textContent = dict[key];
    });

    const heroShot = document.getElementById("hero-dark-shot");
    const overviewShot = document.getElementById("observe-overview-shot");
    if (heroShot) heroShot.src = `./assets/screenshots/workspace-${lang}.png`;
    if (overviewShot) overviewShot.src = `./assets/screenshots/observe-overview-${lang}.png`;
    applyStage(currentStage);
    updateAutoplayButton();
  }

  document.querySelectorAll("[data-set-theme]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.setTheme));
  });

  for (const id of ["lang-toggle", "colophon-lang"]) {
    const el = document.getElementById(id);
    if (el) el.addEventListener("click", () => applyLang(currentLang === "zh" ? "en" : "zh"));
  }

  document.querySelectorAll(".timeline__step").forEach((step) => {
    step.addEventListener("click", () => {
      stopAutoplay();
      applyStage(Number(step.dataset.stage));
    });
  });

  const autoplayBtn = document.getElementById("stage-autoplay");
  if (autoplayBtn) autoplayBtn.addEventListener("click", toggleAutoplay);

  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = btn.dataset.copy;
      const labelEl = btn.querySelector("[data-copy-label]");
      const prev = labelEl ? labelEl.textContent : "";
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        // Clipboard API may be unavailable on file://
      }
      if (labelEl) {
        labelEl.textContent = I18N[currentLang]["closing.copied"];
        setTimeout(() => {
          labelEl.textContent = prev;
        }, 1500);
      }
    });
  });

  applyTheme(currentTheme);
  applyLang(currentLang);
})();
