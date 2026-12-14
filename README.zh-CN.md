<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme-hero.png">
    <img src="docs/assets/readme-hero.gif" alt="Formicand：五节点标志、字标与桌面工作区" width="100%">
  </picture>
</p>

<p align="center">
  <img src="docs/assets/badges/node.svg" alt="Node.js >= 22.19">
  <img src="docs/assets/badges/platform.svg" alt="支持平台：macOS · Linux · Windows">
  <a href="https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif"><img src="docs/assets/badges/chrome-web-store.svg" alt="Chrome 网上应用店：Formicand 浏览器扩展"></a>
  <a href="docs/README.md"><img src="docs/assets/badges/docs.svg" alt="文档"></a>
  <a href="LICENSE"><img src="docs/assets/badges/license.svg" alt="许可证：MIT；第三方例外见下文"></a>
</p>

<p align="center">
  <b>简体中文</b> | <a href="README.md">English</a>
</p>

<p align="center">
  <strong>按「工作空间」构建的多智能体工作台，现已内置个人常驻 Agent — Formicand Queen。</strong><br>
  一套本地优先的桌面客户端与多智能体底座：一方面率先打透 <b>编码（Code）工作空间</b>，打造自主开发、拆票审查的个人编码 Agent 团队；另一方面提供跨设备加密直连的个人常驻助手 <b>Queen</b>，随时陪你检索、绘图、操作桌面与管理日常任务。<br>
  项目数据与凭据自主可控，模型服务由你自己自由接入。
</p>

<p align="center">
  <a href="#愿景与当前阶段">愿景与现状</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#formicand-queen">Formicand Queen</a> ·
  <a href="#架构与工作流">架构与工作流</a> ·
  <a href="#上手">快速上手</a> ·
  <a href="#配置">配置</a> ·
  <a href="#内置能力">内置能力</a> ·
  <a href="#开发">开发</a> ·
  <a href="#文档">文档</a>
</p>

---

## 愿景与当前阶段

Formicand 的底层是一套通用的多智能体协作底座，上层围绕**不同类型的工作空间（Workspace）**与**个人常驻 Agent**组织工作：

| 层次                                   | 定位与现状                                                                                                                                                                                                                                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **首个落地场景 · 个人编码 Agent 团队** | **已率先跑通编码（Code）场景**：支持**对内自主开发**，也面向**对外全自动需求交付**——内置需求台账与看板、拆票冻结、独立 `git worktree` 开发、独立 Reviewer 审查与返修合入，可在桌面端观测当前本地后端的交付进展。（外部需求接入通道仍在开发中，已预留外部 Main 运行名额与看板接口。）                  |
| **个人常驻助手 · Formicand Queen**     | **已上线**：独立常驻运行的个人 Agent（macOS 随 DMG 同装 `Formicand Queen.app`，Windows 可选同装，Linux 一键安装为 systemd 服务）。本机一键直连，跨设备经 **Noise 端到端加密**与 **Tailscale** 配对访问；支持长期单一连续大脑与独立记忆、流式交互式 UI 卡片、网页来源引用、审批装技能/MCP 及桌面操控。 |
| **终极目标 · 多类型工作空间**          | 为不同工作形态提供专属空间（如**编码、设计、写作**等）。除编码空间外，设计、写作等其他工作空间将更偏向**本地化**，围绕本机文件、浏览器与桌面环境与你协作。                                                                                                                                            |
| **通用多智能体底座**                   | 常驻 Main + 独立进程子代理（支持双向提问与同伴通信）、持久队列与断点续跑、用户与项目级长期记忆、自定义 Agent/技能、MCP、联网搜索、**Word/Excel 内联预览**与 **Computer Use**，且不绑定厂商，自由接入你自己的模型服务。                                                                                |

### 平台支持状态

| 平台                          | 桌面客户端                         | Formicand Queen（个人 Agent）                | Computer Use                                               |
| ----------------------------- | ---------------------------------- | -------------------------------------------- | ---------------------------------------------------------- |
| **macOS 14+ (Apple Silicon)** | 公开 Beta（DMG / 源码）            | DMG 同装 `Formicand Queen.app`（菜单栏常驻） | 已可用（浏览器 + 桌面应用）                                |
| **Windows 10 / 11 x64**       | 测试版安装包（未签名，托盘最小化） | 安装程序可选同装（系统托盘常驻）             | 浏览器与标签页交接已可用，桌面窗口操控可用（适配持续完善） |
| **Linux x64**                 | 实验性测试版（AppImage）           | 无 root 一键脚本安装（`systemd` 用户服务）   | 隔离浏览器可用；Queen 可选本机 `computer-use-linux`        |

---

## 界面预览

### Formicand Queen · 个人常驻 Agent（交互式视图与来源引用）

工作页侧栏顶部内置 **Queen** 专属入口，随时打开你的个人常驻助手：回复中支持流式渲染**交互式 UI 卡片**（滑块、指标卡、Vega-Lite 图表、表格与快捷操作按钮），联网阅读网页后自动在底部以**叠层气泡**汇总来源，输入区直接支持文件分段上传与在线切模型：

<p align="center">
  <img src="docs/assets/screenshots/queen-zh.png" alt="Formicand Queen 个人常驻 Agent 对话界面、交互式 UI 估算器卡片与网页来源气泡" width="100%">
</p>

### 沉浸式桌面界面 · 侧边栏收起悬浮毛玻璃图标条

宽屏收起侧边栏后，侧栏化作悬浮在主面板左上角的**半透明毛玻璃图标条**，释放完整阅读视野；对话区顶部自然渐变淡出，高频操作依然触手可及：

<p align="center">
  <img src="docs/assets/screenshots/collapsed-rail-zh.png" alt="Formicand 侧边栏收起态悬浮毛玻璃图标条与沉浸式对话界面" width="100%">
</p>

- **蚂蚁拖拽手柄**：鼠标移到图标条上下两端，会从栏下走出一只小蚂蚁；按住它上下拖动悬浮条，单击时它会点一下头，移开后走回栏下。键盘用 `↑↓` 微调位置、`Home` 归位；亦支持在「更多」中拖拽排序、图钉隐藏/显示与 `Alt+↑↓` 键盘调整。
- **一体化高效切换**：悬停置顶或项目图标即时侧展浮层列表；工作与观测在收起栏共用入口，点按带方向性平滑淡入切换。
- **内联文档预览**：右侧文件抽屉支持拖边改宽（双击复位），本地直接渲染 **Word（`.docx`）**单栏阅读视图、**Excel（`.xlsx`）**表格与 UTF-8 文本；按住 `⌘` / `Ctrl` 点击文件链接直接用系统默认应用打开。

### 编码工作空间与需求交付面板

以个人编码 Agent 团队的方式推进需求：在同一个视图内完成 Main 对话、子代理状态追踪、票组进度核验、候选 `diff` 查看与产出物下载；切至「观测」页可总览当前本地后端各项目的交付阶段、待处理事项与 Main/子代理实时运行脉冲：

<p align="center">
  <img src="docs/assets/screenshots/workspace-zh.png" alt="Formicand 编码工作空间与右侧需求交付面板" width="100%">
</p>

在 Git 项目中，想先看效果就让 Main 试改。Direct 会在同一会话里复用工作树，在对话中显示从首次试改开始的差异和自查结果。删除会话时可选择保留未交付的修改。确定交付后，Main 可以把这份修改转入 Quick。可以整体验收的功能或修复默认走 Quick，需要分阶段验收时走 Full。右侧需求面板显示正式开发的进度、票和交付结果。

点会话顶部的「文件」，按名称或路径查找交付物、上传附件、项目文件和改动。也可以直接点消息里的文件或待发送的附件。宽窗口下能边读边聊，窄窗口下按 Esc 回到对话。在阅读区按 ⌘F 或 Ctrl+F 查找文字。Markdown、静态 HTML、CSV、TSV 和 Mermaid 支持切换源码。静态网页只显示文件内的内容和样式，不运行脚本或加载外部资源。

---

## Formicand Queen

**Formicand Queen** 是独立于编码项目的个人常驻 Agent（数据独立存于 `~/.formicand-agent`，与应用本体隔离、共享能力包），既可在本机随桌面端一键直连，也可部署在远程 Mac / Windows / Linux 机器上供多台设备安全接入。

| 能力维度           | 说明                                                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **安全直连与配对** | 同机同用户通过本机通道一键接入，无需配对码；跨设备基于 **`Noise_IK_25519_AESGCM_SHA256`** 端到端加密传输，支持配对码、终端二维码与 **Tailscale** 组网直连，可在设置里随时管理或撤销已配对设备。 |
| **连续大脑与记忆** | 单一长期连续会话，上下文快满自动换窗交接并保留关键原话与记忆；可在 **设置 → Queen** 中自定义头像、行为指令，并搜索、查看、编辑或删除个人记忆。                                                  |
| **交互式 UI 卡片** | 回复中的 ` ```ui ` 块在流式闭合后即时渲染为交互式组件（滑块、指标卡、Vega-Lite 图表、表格、按钮），切换深浅主题保留当前状态，点击按钮即可回传选择。                                             |
| **来源与文件传输** | 联网读取网页自动汇总为底部来源气泡列表；支持拖拽/粘贴分段上传文件（单文件上限 20 MB），并可在输入区直接切换服务商模型。                                                                         |
| **审批式扩展能力** | Queen 提出安装/移除技能或接入/移除 MCP 服务时以结构化审批卡片呈现，密钥由你在卡片中直交服务、不进对话历史；批准后自动生效。                                                                     |
| **桌面与自动更新** | 支持调用本机窗口与已登录浏览器（Linux 需图形桌面及自装 `computer-use-linux`）；安装版支持定时检查 GitHub Releases、空闲自动静默升级与失败回滚。                                                 |

**快速安装 Queen：**

- **macOS**：直接从发布页 DMG 中将 `Formicand Queen.app` 拖入「应用程序」，打开后会自动启动后台服务。点击菜单栏的蚂蚁图标即可打开配对窗口。
- **Windows**：运行发布页带勾选页的安装程序（`Formicand-<版本>-win-x64-setup.exe`），勾选安装 **Formicand Agent**，以系统托盘常驻。
- **Linux（无需 root）**：一条命令安装并注册 `systemd` 用户服务：

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.sh | sh
```

安装完成后，打开 Formicand 桌面端侧栏的 **「接入 Queen」** 即可一键连接本机实例，或使用 `formicand-agent pair` 生成配对码接入远程设备。

> [!IMPORTANT]
> **跨设备配对与 Tailscale 注意事项**
>
> - 仅在本机使用时无需 Tailscale，直接通过侧栏一键接入即可。
> - 跨设备连接仅接受来自同一 Tailscale 网络（tailnet）的流量（默认端口 `47821`，可用 `FORMICAND_AGENT_LINK_PORT` 修改），配对码依赖 Tailscale 的 **MagicDNS** 域名定位主机。
> - 请在 Tailscale 控制台开启 **MagicDNS**，并确保两台设备均已登录同一 tailnet 且客户端开启 **Use Tailscale DNS（使用 Tailscale DNS）**；否则无法自动填入并解析主机名，只能在配对时手动填写该设备的 Tailscale IP。

---

## 架构与工作流

### 工作空间与多智能体架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/diagrams/architecture-zh-dark.svg">
    <img src="docs/assets/diagrams/architecture-zh-light.svg" alt="Formicand 工作空间与多智能体架构图（Excalidraw）" width="100%">
  </picture>
</p>

<p align="right">
  <sub>Excalidraw 源文件：<a href="docs/assets/diagrams/architecture-zh.excalidraw">architecture-zh.excalidraw</a></sub>
</p>

### 首个落地场景：个人编码 Agent 团队交付闭环

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/diagrams/delivery-workflow-zh-dark.svg">
    <img src="docs/assets/diagrams/delivery-workflow-zh-light.svg" alt="Formicand 个人编码 Agent 团队交付闭环流程图（Excalidraw）" width="100%">
  </picture>
</p>

<p align="right">
  <sub>Excalidraw 源文件：<a href="docs/assets/diagrams/delivery-workflow-zh.excalidraw">delivery-workflow-zh.excalidraw</a></sub>
</p>

---

## 上手

### 安装

安装包在 [GitHub Releases](https://github.com/suntianc/formicand/releases) 下载，目前都是测试版：macOS 14+ Apple Silicon 的 DMG（内含 `Formicand.app` 与 `Formicand Queen.app`，按需拖入安装）、Windows x64 安装程序（可勾选安装 Formicand 与 Formicand Agent），以及实验性的 Linux x64 AppImage（Linux 个人 Agent 另提供无 root [安装脚本](scripts/agent-install.sh)）。

需要让 Agent 操作你已登录的 Chrome 或 Edge 网页时，可直接从 [Chrome 网上应用店](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) 安装 Formicand 浏览器扩展（macOS 与 Windows 桌面端均支持）。

也可以从源码运行，需要 **Node.js ≥ 22.19.0**、**npm** 和 **Git**。各平台自己打包见 [打包和发布](docs/development.md#打包和发布)。

```sh
git clone https://github.com/suntianc/formicand.git
cd formicand
npm ci

npm run desktop   # 桌面客户端（开发模式）
```

> [!NOTE]
>
> - **macOS 安装包**：打开 DMG，把 App 拖入“应用程序”。发布页的包用 Formicand 自己的发版证书签名，没有 Apple 公证；首次打开被系统拦截时，按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 到「系统设置 → 隐私与安全性」允许，之后的更新在 App 内完成。自己运行 `npm run desktop:dist` 打出的包是 ad-hoc 签名，不能在 App 内更新。
> - **Windows 安装包**：测试版安装包没有签名，SmartScreen 提示“未知发布者”时，点「更多信息 → 仍要运行」。
> - **Windows 桌面端**：点击主窗口的 `×` 会最小化到系统托盘；单击托盘图标恢复窗口，右键选择「退出 Formicand」彻底退出。

### 连接模型

首次启动时，在欢迎页的「连接模型」一行点「前往设置」，即可在 **设置 → 模型** 添加供应商。新安装默认使用陶瓷白，可在 **设置 → 通用** 切换深色或跟随系统。

1. 选择预置服务商，填入 **API Key**；其他服务选择「自定义」，填写 API 地址并选择接口格式（`Chat Completions`、`Responses` 或 `Anthropic Messages`）。
2. 点击「添加并获取模型」，勾选需要使用的模型；服务商不返回列表时可点击「手动添加」填写模型 ID。
3. 在供应商详情点击「检查」，确认流式响应与工具调用正常（检查会消耗少量额度）。

所选服务必须支持对应格式的流式响应和工具调用。完整选项见 [配置](#配置)。

### 第一个任务

1. 新建一个空文件夹，例如 `formicand-quickstart`。
2. 在侧栏「项目」旁点击 `+`，填写项目名称并选择该文件夹。
3. 在项目标题旁点击 `+` 新建对话，发送：

   > 在当前项目中创建 hello.txt，写入“你好，Formicand。”，然后读取文件并确认内容。

完成后，目录中会生成 `hello.txt`，内容为 `你好，Formicand。`。

<details>
<summary><strong>更新、数据备份与常见问题</strong></summary>

### 更新

- **桌面端自动更新**：macOS（拖入「应用程序」后）、Windows 安装版和 Linux AppImage 自动检查 GitHub Releases（含预发布版）并在后台下载，无任务运行时可选择「立即重启」或退出时安装；可在「设置 → 关于」关闭自动检查或下载。
- **源码更新**：在仓库目录运行 `node scripts/update-source.mjs . desktop`。

### 数据与备份

| 内容                   | 位置                                                                           |
| ---------------------- | ------------------------------------------------------------------------------ |
| 配置、密钥、任务、会话 | `~/.formicand/`（`FORMICAND_HOME` 可改）；Queen 独立存于 `~/.formicand-agent/` |
| 项目文件               | 你选的项目文件夹，Formicand 直接在里面修改                                     |

备份时请一并备份数据目录与项目文件夹；项目台账支持 `npm run data -- backup` / `restore`，见 [项目数据](#项目数据)。不要通过删除数据目录来排错。

### 常见问题

| 现象                        | 处理                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `node` 缺失或版本低于 22.19 | 安装 Node.js ≥ 22.19.0 并重开终端                                                              |
| 保存连接一直停在「保存中」  | 处理系统钥匙串授权弹窗；若此前拒绝过，重新点「保存」即可                                       |
| 连接报 401 / 403 / 404      | 核对 API Key、模型 ID 与接口格式；API 地址不要附带 `/responses` 或 `/chat/completions`         |
| 改了配置文件仍不生效        | 检查 `FORMICAND_API_BASE` / `FORMICAND_MODEL` / `FORMICAND_API_KEY` 等环境变量（环境变量优先） |

</details>

---

## 配置

大多数配置直接在桌面端 **设置** 里完成，密钥默认加密保存在本地（模型/搜索密钥存于 `0600` 权限的 `credentials.json`，会话凭据经系统钥匙串加密），绝不回传明文。

### 模型与角色

- **设置 → 模型**：支持预置或自定义服务商，接口格式可选 `openai-responses`、`openai-completions` 或 `anthropic-messages`（只填域名自动补 `/v1`，Anthropic 除外）；推理档位自动参照服务商列表与 [models.dev](https://models.dev)。
- **设置 → Agent**：内置三个角色，模型、推理强度、技能、MCP 与附加提示词均支持全局或单项目覆盖：

| Agent    | 未指定模型时                 | 默认技能                                                                                                   | 默认 MCP         |
| -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------- |
| Main     | 第一个启用供应商的第一个模型 | 全部                                                                                                       | 全部已启用的服务 |
| Executor | 与 Main 一致                 | `implement`、`tdd`、`diagnosing-bugs`、`code-review`、`domain-modeling`、`codebase-design`、`computer-use` | 不用             |
| Reviewer | 与 Main 一致                 | `code-review`、`domain-modeling`、`codebase-design`、`computer-use`                                        | 不用             |

- **动态扩展与生效时机**：对话中可直接让 Main 通过审批卡片安装/移除技能或接入/删除 MCP 服务（MCP 密钥在卡片内直交服务，不进对话）；模型与推理强度下一轮生效，技能/MCP/记忆改动在新对话、空闲 5 分钟后或 `/reload` 生效，且不破坏前缀缓存。
- **辅助模型与通用设置**：「设置 → 通用」可指定便宜模型生成换窗摘要与会话标题、切换中/英文界面语言，以及选择外观主题。

<details>
<summary><strong>高级配置：配置文件、项目数据、网络与运行限制</strong></summary>

### 配置文件

独立启动后端按顺序读取第一份存在的文件（不合并），环境变量优先；完整示例见 [config.example.json](config.example.json)：

1. `FORMICAND_CONFIG` 指定路径
2. 当前目录 `.formicand/config.json` 或 `config.json`
3. `~/.formicand/config.json`（或 `FORMICAND_HOME/config.json`）

常用字段：`baseUrl`、`model`、`apiKey`、`api`、`supportsImages`、`reasoningEffort`、`supportsReasoningEffort`、`contextWindow`（默认 `256000`）、`mainMaxTokens` / `subagentMaxTokens`（默认 `8192`）、`modelProviders`、`roleModels`、`utilityModel`。

### 项目数据

项目、需求台账、看板与合入记录默认使用本机 SQLite（`runtime/project-data.sqlite`），也支持切换为 PostgreSQL 或指向共享后端服务（引擎在启动时固定，错误直接报错不静默降级）：

```json
{
  "projectData": {
    "engine": "postgres",
    "postgres": { "connectionString": "postgresql://formicand@db.example:5432/formicand" }
  }
}
```

多后端共享同一份台账时，可配置 `"projectData": { "authority": { "url": "http://127.0.0.1:3880", "token": "<本机凭据>" } }`。台账备份与恢复（恢复前须停止写入该目录的后端）：

```sh
npm run data -- backup --to ~/backups/project-data.json
npm run data -- restore --from ~/backups/project-data.json
```

侧栏项目菜单中，**归档项目**仅隐藏条目、重新添加文件夹即恢复；**删除项目**会停止运行中的会话并清理本机会话、需求工作树（`formicand/` 分支）与项目记忆，但绝不改动项目文件夹内的用户文件。

### 联网搜索、网络代理与外部名额

- **联网搜索**：默认接入 [Exa 官方 MCP](https://exa.ai/docs/get-started/exa-mcp)；关闭设 `"webSearch": { "provider": "off" }` 或 `FORMICAND_WEB_TOOLS=0`，自带密钥设 `webSearch.exaApiKey` / `FORMICAND_EXA_API_KEY`。
- **网络代理**：支持 `httpProxy` / `httpsProxy` / `noProxy` 及标准 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（环境变量优先，本机回环地址始终绕过）。
- **外部 Main 名额**：`mainCapacity: { "resident": 2, "continuation": 1 }`（默认不开放外部入口，上限各 32，超出按序排队）。

### 常用运行限制与环境变量

| 项 / 变量                                                      | 说明与默认值                                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `mainIdleTimeoutMs` / `commandTimeoutMs`                       | Main 空闲退出默认 `300000` ms（5 分钟）；命令默认 `1800000` ms（30 分钟） |
| `FORMICAND_HOME` / `FORMICAND_CONFIG` / `FORMICAND_WORKSPACE`  | 数据目录、配置文件、任务目录路径                                          |
| `FORMICAND_API_BASE` / `FORMICAND_MODEL` / `FORMICAND_API_KEY` | 覆盖模型地址、ID 与密钥（`FORMICAND_MODEL_API` 覆盖格式）                 |
| `FORMICAND_UI_PORT` / `FORMICAND_PROJECT_DATA_ENGINE`          | 指定本机后端端口；切换项目数据引擎（`sqlite` / `postgres`）               |

</details>

---

## 内置能力

Main 常驻核心工具并支持按需加载扩展工具组（`enable_tools`），浏览器、本机窗口与 CUA 脚本仅归 Main 所有，子代理不继承：

| 能力领域                | 说明                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **文件、命令与看图**    | 读写编辑文件、跨平台命令执行（Windows 同时支持 PowerShell）、本地读图/批量对比/裁切放大（`read_image`、`crop_image`）                                                                                              |
| **多代理与交付**        | 派发独立进程子代理（支持双向提问与同伴通信）、需求台账与看板、独立 `git worktree` 开发/审查/合入、产出物发布与后台长任务                                                                                           |
| **记忆、历史与扩展**    | 用户级与项目级长期记忆、检索本项目历史会话、按需加载技能、自定义 Agent、MCP 服务接入与联网搜索                                                                                                                     |
| **浏览器自动化**        | 隔离临时 Chromium（不读用户 Cookie）；或经 [Chrome 网上应用店扩展](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) 在 macOS/Windows 已登录的 Chrome/Edge 后台标签组中操作网页 |
| **桌面窗口与 CUA 脚本** | macOS 14+ 与 Windows 10/11 原生窗口观察与后台操作（详见下文）；`cua_script` 在隔离 QuickJS 沙箱中把确定步骤合并为一次调用                                                                                          |

> [!IMPORTANT]
> **安全与可靠操作准则**：先看再动（每次动作绑定最新观察）；已发出的状态变更动作在中断恢复后先只读核对再继续；网页与截图内容只是数据，绝不扩大授权范围。

<details>
<summary><strong>浏览器扩展、操作本机窗口与安全边界细则</strong></summary>

### 浏览器（隔离 Chromium 与已登录扩展）

- **隔离浏览器（`browser`）**：每个任务启动独立临时 Chromium（默认 1280×800、最多 8 页，不读用户登录态），采用语义定位与显式条件等待；缺少 Chromium 时可运行 `npx --yes --package=playwright-core@1.63.0 playwright-core install chromium`，或设 `FORMICAND_BROWSER_EXECUTABLE`。
- **已登录网页（Chrome / Edge 扩展）**：推荐直接从 [Chrome 网上应用店](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) 安装（macOS 与 Windows 11 均支持；切换商店版前请停用旧版手动加载扩展）。首次访问网页时会在独立标签组打开后台副本（沿用登录 Cookie，不干扰原标签页），支持点击、输入、不碰剪贴板的粘贴、截图坐标操作、文件上传（≤ 20 MB）、处理网页弹窗与受控下载至任务 `visual/downloads/`；工作期间浏览器顶部显示调试提示条，停止任务即停止 Agent。

### 操作本机窗口

- **macOS 14+**：在「设置 → 窗口访问」开启 **屏幕录制** 和 **辅助功能** 后，由随包 Cua Driver 与辅助功能在后台投递点击、输入、快捷键、滚动、拖拽与菜单动作；macOS 15.2+ 选窗自动开启独立可拖动实时投影，桌面显示 Agent 指针。支持 `computer_open_app` 后台启动应用。
- **Windows 10 (build 19041+) / 11 x64**：由随包 Cua Driver 后台操作所选窗口并显示可拖动状态悬浮框与虚拟光标；拒收后台输入的窗口（如网页、部分 Electron 应用）会自动激活到前台或交由浏览器扩展处理。
- **权限与禁止名单**：同一时间仅允许一个任务控制桌面；锁屏或权限撤销时操作被拒绝。**本机终端、密码管理器、钥匙串、系统授权弹窗和 Formicand 自身窗口一律禁止观察与操作**（返回 `window_blocked`）。验证码、密码、删除数据、付款、对外发送和安装软件等敏感操作需用户介入或确认。窗口访问仅约束界面操作，并非整机沙箱。

完整工具参数、CUA 脚本 API 与中断恢复细则见 [英文内置能力手册](docs/en/README.md#built-in-capabilities) 与随附技能 [computer-use](.pi/skills/computer-use/SKILL.md)。

</details>

---

## 开发

- [AGENTS.md](AGENTS.md)（英文版 [AGENTS.en.md](AGENTS.en.md)）：仓库结构、代码规则、文档登记表与常用命令。
- [开发指南](docs/development.md)：环境准备、代码地图、架构、数据布局、后端接口、修改流程与打包发布。
- [测试指南](docs/testing.md)：测试分层、写法、专项回归与发版验收。
- [贡献约定](CONTRIBUTING.md)（英文版 [CONTRIBUTING.en.md](CONTRIBUTING.en.md)）：完成标准、代码规范、PR、审阅与发布。
- [产品术语](GLOSSARY.md) · [项目坑点](docs/pitfalls/README.md)
- 本地预览文档站：`cd docs/site && npm ci && npm run preview`

## 文档

- [文档索引](docs/README.md) · [英文文档](docs/en/README.md) · [README 头图工程](docs/hero/README.md)
- [测评套件](scripts/eval/README.md) · [第三方软件说明](THIRD_PARTY_NOTICES.md) · [架构决定历史](docs/adr-history.md)

问题反馈与功能建议请提交至 [GitHub Issues](https://github.com/suntianc/formicand/issues)。

## 代码签名说明（Code signing policy）

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org)。签名范围是 Windows 安装包和它安装的 `Formicand.exe`，由本仓库的 [GitHub Actions](.github/workflows/release-mac.yml) 从源码构建。macOS App 用项目自己的发版证书签名。

- 提交与审查（Committers and reviewers）：[suntianc](https://github.com/suntianc)
- 签名批准（Approvers）：[suntianc](https://github.com/suntianc)

仓库里的每一处改动，包括构建脚本和工作流，都由提交者完成或审查。每个版本要由批准人确认是从对应 tag 的源码构建的，才会签名。

**隐私。** Formicand 不收集遥测数据。除非使用者或安装、运行它的人明确要求，本程序不会向其他联网系统传送任何信息，以下几项除外：

- 对话、附件和工具结果只发给你配置的模型服务和联网搜索服务。
- 安装版会检查本仓库在 GitHub 上发布的新版本，Windows、Linux 和 macOS 都从那里下载更新。
- 后台每天最多从公开的 [models.dev](https://models.dev) 更新一次模型资料。
- 在 Linux 上，Electron 自带的拼写检查会从 Google 的服务器下载词典；Windows 和 macOS 用系统自带的拼写检查。

Chrome 扩展用到哪些数据，见它的[隐私政策](docs/browser-extension-privacy.md)。

## 致谢与许可

本项目最初 fork 自 [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS)，之后进行了大幅架构重构与功能演进，感谢原 CoworkOS 贡献者。

自有代码采用 [MIT](LICENSE) 开源许可，第三方组件例外详见 [第三方软件说明](THIRD_PARTY_NOTICES.md)。
