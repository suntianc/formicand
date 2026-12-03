<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme-hero.png">
    <img src="docs/assets/readme-hero.gif" alt="Formicand：五节点标志、字标与桌面工作区" width="100%">
  </picture>
</p>

<p align="center">
  <img src="docs/assets/badges/node.svg" alt="Node.js >= 22.19">
  <img src="docs/assets/badges/platform.svg" alt="支持平台：macOS · Linux · Windows">
  <a href="docs/README.md"><img src="docs/assets/badges/docs.svg" alt="文档"></a>
  <a href="LICENSE"><img src="docs/assets/badges/license.svg" alt="许可证：MIT；第三方例外见下文"></a>
</p>

<p align="center">
  <b>简体中文</b> | <a href="README.md">English</a>
</p>

<p align="center">
  <strong>按「工作空间」构建的多智能体工作台。</strong><br>
  终极目标是让不同类型的工作（编码、设计、写作等）拥有各自专属的多智能体工作空间；当前率先打透的是 <b>编码（Code）场景</b>——打造你的个人编码 Agent 团队，对内自主开发、对外面向全自动需求交付，并支持客户端连接本机或远端后台持续运转。<br>
  项目数据与凭据自主可控，模型服务由你自己自由接入。
</p>

<p align="center">
  <a href="#愿景与当前阶段">愿景与现状</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#架构与工作流">架构与工作流</a> ·
  <a href="#上手">快速上手</a> ·
  <a href="#配置">配置</a> ·
  <a href="#内置能力">内置能力</a> ·
  <a href="#开发">开发</a> ·
  <a href="#文档">文档</a>
</p>

---

## 愿景与当前阶段

Formicand 的底层是一套通用的多智能体协作底座，上层围绕**不同类型的工作空间（Workspace）**组织工作：

| 层次                                   | 定位与现状                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **终极目标 · 多类型工作空间**          | 为不同工作形态提供专属空间（如**编码、设计、写作**等）。除编码空间外，设计、写作等其他工作空间将更偏向**本地化**，围绕本机文件、浏览器与桌面环境与你协作。                                                                                                                                     |
| **首个落地场景 · 个人编码 Agent 团队** | **当前已率先跑通编码（Code）场景**：支持**对内自主开发**，也面向**对外全自动需求交付**——内置需求台账与看板、拆票冻结、独立 `git worktree` 开发、独立 Reviewer 审查与返修合入，并支持客户端连接本机或远端后端及多节点观测。（外部需求接入通道仍在开发中，已预留外部 Main 运行名额与看板接口。） |
| **通用多智能体底座**                   | 常驻 Main + 独立进程子代理（支持双向提问与同伴通信）、持久队列与断点续跑、用户与项目级长期记忆、自定义 Agent/技能、MCP、联网搜索与 **Computer Use**，且不绑定厂商，自由接入你自己的模型服务。                                                                                                  |

### 平台支持状态

| 平台                          | 桌面客户端                   | 网页工作台 (`npm run ui`) | 终端命令 (`formicand`) | Computer Use                                       |
| ----------------------------- | ---------------------------- | ------------------------- | ---------------------- | -------------------------------------------------- |
| **macOS 14+ (Apple Silicon)** | 公开 Beta（DMG / 源码）      | 支持                      | 支持                   | 已可用（浏览器 + 桌面应用）                        |
| **Windows 10 / 11 x64**       | 源码运行与打包（托盘最小化） | 支持                      | 源码构建               | 开发中（浏览器与标签页交接已可用，桌面操控适配中） |
| **Linux x64**                 | 实验性源码构建（AppImage）   | 支持                      | 支持                   | 暂未支持（隔离浏览器可用）                         |

---

## 界面预览

### 编码工作空间与需求交付面板

以个人编码 Agent 团队的方式推进需求：在同一个视图内完成 Main 对话、子代理状态追踪、票组进度核验、候选 `diff` 查看与产出物下载：

<p align="center">
  <img src="docs/assets/screenshots/workspace-zh.png" alt="Formicand 编码工作空间与右侧需求交付面板" width="100%">
</p>

### 远程节点观测与运行脉冲

客户端可同时连接本机（对内）与远端节点（对外常驻/接续名额），统一观测跨项目交付阶段与 Main / 子代理的实时并发活动：

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/observe-overview-zh.png" alt="多节点观测总览与跨项目阶段矩阵" width="100%">
      <p align="center"><sub><b>观测总览</b> · 本机与远端节点在线状态、跨项目阶段矩阵与待处理事项</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/observe-pulse-zh.png" alt="运行脉冲与子代理并发时间线" width="100%">
      <p align="center"><sub><b>运行脉冲</b> · Main 与 Executor / Reviewer 子代理实时并发时间线</sub></p>
    </td>
  </tr>
</table>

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

从源码构建需要 **Node.js ≥ 22.19.0**、**npm** 和 **Git**。CLI 可在 macOS 或 Linux 上运行；桌面安装版当前公开 Beta 面向 macOS 14+ Apple Silicon。Windows 与 Linux 的开发构建入口见 [打包和发布](docs/development.md#打包和发布)。

```sh
git clone https://github.com/suntianc/formicand.git
cd formicand
npm ci

npm run desktop   # 桌面客户端（开发模式）
npm run ui        # 网页界面（默认 http://127.0.0.1:3880）
npm run cli       # 终端命令行
```

> [!TIP]
> 只使用 CLI 时可用 `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` 跳过 Electron 二进制下载。

> [!NOTE]
>
> - **macOS 安装包**：运行 `npm run desktop:dist` 在 `release/` 生成 DMG，打开后拖入“应用程序”。当前为 ad-hoc 签名、尚未公证，首次打开被系统拦截时请按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 前往「系统设置 → 隐私与安全性」允许运行。
> - **Windows 桌面端**：从源码运行时点击主窗口的 `×` 会最小化到系统托盘；单击托盘图标恢复窗口，右键选择「退出 Formicand」彻底退出。

### 连接模型

首次启动会自动进入 **设置 → 模型** 并弹出「添加供应商」：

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

### 终端命令

在源码目录构建并注册全局命令：

```sh
npm run build:cli
npm link
formicand --version
```

改过源码后重新执行 `npm run build:cli`。CLI 默认以当前工作目录作为项目目录：

```sh
mkdir -p "$HOME/formicand-quickstart"
cd "$HOME/formicand-quickstart"
formicand init
formicand doctor --test-connection
formicand
```

`init` 会依次提示输入 API 地址、模型 ID 和 API Key（密钥输入不回显），默认写入 `~/.formicand/config.json`；`--force` 仅补充缺失项，`--base-url`、`--model`、`--api-key-env` 等参数见 `formicand init --help`。`doctor --test-connection` 看到 `OK  流式模型连接与工具调用` 即代表连接就绪。运行中按 `Esc` 中断当前回复，清空输入框后按 `Ctrl+D` 退出。

| 命令                            | 作用                      |
| ------------------------------- | ------------------------- |
| `formicand`                     | 开始新对话                |
| `formicand --continue`          | 继续当前项目最近一次对话  |
| `formicand --resume`            | 从历史对话中选择一条继续  |
| `formicand session export <ID>` | 将对话导出为 JSON 或 HTML |
| `formicand --help`              | 查看全部子命令与参数      |

终端输入 `@` 加部分文件名即可补全项目路径。Main 和 Reviewer 使用 `find` 模糊定位文件或按 glob 查找，使用 `grep` 检索正文；核对刚写入的内容时，`grep` 的 `mode: "exact"` 会直接读盘（默认字面量且区分大小写）。离线安装缺少可选 FFF 索引库时，仍支持路径 glob 与精确正文搜索。

<details>
<summary><strong>更新、数据备份与常见问题排查</strong></summary>

### 更新

退出正在运行的 App 和 CLI 后，在源码目录运行：

```sh
formicand update --check   # 只检查，不安装
formicand update
```

`update` 会从 Git 上游拉取并重新构建。开发模式运行 App 更新后重新 `npm run desktop`；安装包用户重新打包 DMG 覆盖安装，原有数据不受影响。

### 数据与备份

| 内容                   | 位置                                          |
| ---------------------- | --------------------------------------------- |
| 配置、密钥、任务、会话 | `~/.formicand/`，可用 `FORMICAND_HOME` 改位置 |
| 项目文件               | 你选的项目文件夹，Formicand 直接在里面修改    |

`formicand data paths` 显示实际路径。备份时请将数据目录与项目文件夹一并备份；项目台账另提供 `formicand data backup` 命令，见 [项目数据](#项目数据)。不要通过删除数据目录来排错。

### 常见问题

| 现象                                 | 处理                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `node: command not found` 或版本过低 | 安装 Node.js 22.19.0 或更新版本，重新打开终端                                                          |
| `formicand: command not found`       | 将 `$(npm prefix -g)/bin` 加入 `PATH`，重新打开终端                                                    |
| `npm link` 提示权限错误              | 运行 `npm config set prefix "$HOME/.local"` 后重试，并将 `$HOME/.local/bin` 加入 `PATH`；不要用 `sudo` |
| `配置已存在，未覆盖`                 | `init` 不覆盖已有配置。运行 `formicand doctor` 查看配置路径直接修改，或使用 `formicand init --force`   |
| `FAIL 模型配置`                      | 按 `doctor` 打印的路径修正 JSON；尚未配置时运行 `formicand init`                                       |
| `FAIL 流式模型连接与工具调用`        | 核对地址、模型 ID、密钥和额度；只支持 Chat Completions 的服务需修改 `api`，见 [连接失败](#连接失败)    |
| App 保存连接一直停在“保存中”         | 处理系统钥匙串授权弹窗；若之前拒绝过，再次点击保存即可                                                 |

反馈问题时请附上版本、系统、安装方式、复现步骤和脱敏后的报错信息，切勿发送 API Key 或完整配置文件。

</details>

---

## 配置

### 模型连接

一条模型连接包含四个核心项：

| 项目     | 填写说明                                                                       |
| -------- | ------------------------------------------------------------------------------ |
| API 地址 | 服务根地址或带 `/v1` 的地址，不要附带 `/responses` 或 `/chat/completions` 路径 |
| 模型     | 服务商提供、当前账号有权调用的模型 ID                                          |
| API Key  | 当前服务的访问密钥                                                             |
| 接口格式 | `openai-responses`、`openai-completions` 或 `anthropic-messages`               |

- 「设置 → 模型」管理供应商与模型参数（上下文窗口、输出上限、推理档位、图片输入）；只填域名会自动补 `/v1`（`anthropic-messages` 不补路径）；修改基本信息后点击「保存」。
- 正被 Agent 或辅助模型使用的模型或供应商不能直接删除或停用，需先在「设置 → Agent」或「设置 → 通用」替换。
- 「设置 → Agent」内置三个角色（职责与基础权限固定，模型、推理强度、技能、MCP 和附加提示词均可按全局或单项目覆盖）：

| Agent    | 未指定模型时                 | 默认技能                                                                                                   | 默认 MCP         |
| -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------- |
| Main     | 第一个启用供应商的第一个模型 | 全部                                                                                                       | 全部已启用的服务 |
| Executor | 与 Main 一致                 | `implement`、`tdd`、`diagnosing-bugs`、`code-review`、`domain-modeling`、`codebase-design`、`computer-use` | 不用             |
| Reviewer | 与 Main 一致                 | `code-review`、`domain-modeling`、`codebase-design`、`computer-use`                                        | 不用             |

> [!NOTE]
>
> - **生效时机**：Main 的模型与推理强度下一轮生效；技能、MCP、附加提示词、自定义 Agent、记忆与联网搜索在对话开始时固定，新修改将在新对话、空闲 5 分钟后、重启或发送 `/reload` 后生效（以保护模型前缀缓存）；修改重发与重试沿用原配置；Executor/Reviewer 在派单/启动时读取，不影响运行中的工作项；切换模型会保留会话历史。
> - **辅助模型**：「设置 → 通用 → 辅助模型」可指定便宜模型生成换窗摘要与新会话标题（不覆盖手动改过的标题），未选或请求失败时自动回退到会话模型，改动无需重启运行中的 Main。

<details>
<summary><strong>配置文件加载顺序、JSON 示例与全量字段参考</strong></summary>

### 配置文件

CLI 与源码运行的 Web 按顺序读取**第一份存在的文件**（文件之间不合并）：

1. 环境变量 `FORMICAND_CONFIG` 指定的文件；
2. 启动目录下的 `.formicand/config.json`；
3. 启动目录下的 `config.json`；
4. `~/.formicand/config.json`（设置了 `FORMICAND_HOME` 时为 `FORMICAND_HOME/config.json`）。

环境变量覆盖文件同名字段，命令行参数覆盖环境变量。选中文件格式错误时直接报错，不回退到下一份；`formicand doctor` 可查看实际生效文件。App 配置写入同一份主机配置文件，供应商存于 `modelProviders` 下。

单项目独立配置可在项目目录执行 `FORMICAND_CONFIG="$PWD/.formicand/config.json" formicand init`；源码开发也可复制根目录 [config.example.json](config.example.json) 到 `.formicand/config.json`。

CLI 单连接写法：

```json
{
  "baseUrl": "https://your-service.example/v1",
  "model": "your-model-id",
  "apiKey": "replace-with-your-api-key",
  "api": "openai-responses"
}
```

脚本化初始化（从环境变量读取密钥）：

```sh
formicand init --base-url https://your-service.example/v1 --model your-model-id --api-key-env FORMICAND_API_KEY
```

可选参数：`--images`、`--reasoning`、`--thinking high`、`--max-tokens 8192`、`--force`。

以下字段既可用于单连接顶层，也可配置在 `modelProviders` 里的每个模型条目上：

| 字段                                  | 说明                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `api`                                 | 接口格式。缺省时是 `openai-completions`，`init` 新建的连接写 `openai-responses` |
| `supportsImages`                      | 是否把图片发给模型。默认 `false`                                                |
| `reasoningEffort`                     | `off`、`low`、`medium`、`high`、`xhigh`、`max`，服务须支持所选档位              |
| `supportsReasoningEffort`             | 是否发送推理强度字段。默认 `false`                                              |
| `thinkingFormat`                      | `auto`（默认）、`openai` 或 `zai`，只影响 Chat Completions。GLM 网关用 `zai`    |
| `supportsPromptCacheKey`              | 是否向第三方服务发送 `prompt_cache_key`。默认 `false`                           |
| `contextWindow`                       | 上下文预算，默认 `256000` token，仅用于自动压缩，不发给服务端                   |
| `mainMaxTokens` / `subagentMaxTokens` | 单次输出上限，新连接默认 `8192`                                                 |
| `workspaceRoot`                       | 任务数据目录，建议使用绝对路径                                                  |

不支持图片的连接上，读图工具会返回“当前模型不支持图片”，浏览器与窗口操作工具也不会提供。

多供应商配置在 `modelProviders` 中，模型以 `<供应商 ID>#<模型 ID>` 引用（`preset` 仅决定图标和预置地址）；同时存在 `modelProviders` 与顶层单连接字段时以 `modelProviders` 为准。

辅助模型写入 `utilityModel`（`{ "profileId": "<供应商 ID>#<模型 ID>" }`）；角色模型与覆盖写入 `roleModels`（引用的模型不存在时会拒绝启动，不静默回退）：

```json
{
  "roleModels": {
    "version": 1,
    "host": {
      "main": { "profileId": "<供应商 ID>#<模型 ID>", "thinkingLevel": "high", "mcp": "all" },
      "executor": { "skills": ["pg-migration"], "mcp": ["postgres"], "prompt": "改动前先跑测试。" }
    },
    "projects": { "/path/to/project": { "executor": { "thinkingLevel": "medium" } } }
  }
}
```

</details>

<details>
<summary><strong>密钥存放、联网搜索与网络代理</strong></summary>

### 密钥存放

| 密钥                   | 存放位置                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------- |
| 模型和搜索的密钥       | 配置文件旁边的 `credentials.json`（权限 0600），可用 `FORMICAND_CREDENTIALS` 改路径 |
| App 连接后端的会话凭据 | 使用系统钥匙串加密，存于 `client-sessions.json`                                     |

界面和接口只返回“已配置”，绝不回传明文密钥；删除供应商会同步删除对应密钥；凭据文件损坏时报错并保留原文件不覆盖。

### 联网搜索

默认接入 [Exa 官方 MCP](https://exa.ai/docs/get-started/exa-mcp)，提供搜索与读网页两个工具：

- 关闭：配置 `"webSearch": { "provider": "off" }`，或设置环境变量 `FORMICAND_WEB_TOOLS=0`。
- 自带密钥：配置 `webSearch.exaApiKey`，或设置 `FORMICAND_EXA_API_KEY` / `EXA_API_KEY`。

修改后，常驻 Main 在下一轮开始时生效。

### 网络代理

| 字段         | 环境变量                      |
| ------------ | ----------------------------- |
| `httpProxy`  | `HTTP_PROXY` / `http_proxy`   |
| `httpsProxy` | `HTTPS_PROXY` / `https_proxy` |
| `noProxy`    | `NO_PROXY` / `no_proxy`       |

环境变量优先，仅接受 HTTP(S) 地址。`localhost`、`127.0.0.1`、`::1` 始终绕过代理。

</details>

<details>
<summary><strong>项目数据（SQLite / PostgreSQL / 共享后端 / 备份恢复）</strong></summary>

### 项目数据

项目、需求台账、看板、开发与合入记录由项目数据服务统一管理。默认使用本机 SQLite（位于数据目录 `runtime/project-data.sqlite`），也可切换为 PostgreSQL：

```json
{
  "projectData": {
    "engine": "postgres",
    "postgres": { "connectionString": "postgresql://formicand@db.example:5432/formicand" }
  }
}
```

另一台后端共用同一份数据时，关闭本地库并指向共享服务：

```json
{ "projectData": { "authority": { "url": "http://127.0.0.1:3880", "token": "<本机凭据>" } } }
```

引擎在启动时固定，配置错误、连不上或鉴权失败均直接报错，不会静默切换引擎或以空库启动；切换引擎不会自动迁移已有数据。

```sh
formicand data backup --to ~/backups/project-data.json
formicand data restore --from ~/backups/project-data.json
```

备份仅含项目数据库记录，不含会话历史和项目文件；恢复前请先停止写入该数据目录的后端，恢复后再启动。数据库版本不匹配时会拒绝打开并提示文件与版本。

侧栏项目菜单里的「归档项目」只把项目和会话从列表隐藏，重新添加同一文件夹即可恢复；「删除项目」会先停止项目中运行的会话，再永久删除本机的会话、需求开发现场及其 `formicand/` 分支和项目记忆。共享台账只在没有其他后端使用该项目时才一起删除，否则只解除本机的登记。两者都不会改动项目文件夹里的文件。

</details>

<details>
<summary><strong>外部 Main 名额、运行限制与全部环境变量</strong></summary>

### 外部 Main 名额

通过外部入口创建的 Main 受名额控制，未配置时不接受外部会话：

```json
{ "mainCapacity": { "resident": 2, "continuation": 1 } }
```

`resident` 为并发外部常规 Main 数，`continuation` 为接续 Main 预留名额，互不借用，上限均为 32；超出名额的请求按序排队。

### 运行限制

| 字段                        | 环境变量                                 | 默认值                                 |
| --------------------------- | ---------------------------------------- | -------------------------------------- |
| `mainMaxTurns`              | `FORMICAND_MAIN_MAX_TURNS`               | 2000                                   |
| `subagentMaxTurns`          | `FORMICAND_MAX_TURNS`                    | 200                                    |
| `mainTimeoutMs`             | `FORMICAND_MAIN_TIMEOUT_MS`              | 0（不限时）                            |
| `mainIdleTimeoutMs`         | `FORMICAND_MAIN_IDLE_TIMEOUT_MS`         | 300000（5 分钟）；0 表示空闲不退出     |
| `subagentTimeoutMs`         | `FORMICAND_SUBAGENT_TIMEOUT_MS`          | 0（不限时）                            |
| `commandTimeoutMs`          | `FORMICAND_COMMAND_TIMEOUT_MS`           | 1800000（30 分钟）；0 不限时           |
| `maxAttempts`               | `FORMICAND_MAX_ATTEMPTS`                 | 3（含首次派单）；1 表示不重派          |
| `subagentQuestionTimeoutMs` | `FORMICAND_SUBAGENT_QUESTION_TIMEOUT_MS` | 180000（3 分钟）；0 表示子代理不能提问 |
| `subagentMaxQuestions`      | `FORMICAND_SUBAGENT_MAX_QUESTIONS`       | 3                                      |
| `humanAnswerTimeoutMs`      | `FORMICAND_HUMAN_ANSWER_TIMEOUT_MS`      | 60000（1 分钟）                        |

时间单位均为毫秒。`mainIdleTimeoutMs` 到期且无在途回合或运行中子代理时，常驻 Main 退出并保留会话，收到新消息自动拉起。

### 环境变量

| 环境变量                                                            | 用途                                        |
| ------------------------------------------------------------------- | ------------------------------------------- |
| `FORMICAND_CONFIG`                                                  | 指定配置文件                                |
| `FORMICAND_HOME`                                                    | 数据目录，默认 `~/.formicand`               |
| `FORMICAND_API_BASE` / `FORMICAND_MODEL` / `FORMICAND_API_KEY`      | 覆盖地址、模型、密钥                        |
| `FORMICAND_MODEL_API`                                               | 覆盖接口格式，取值同 `api`                  |
| `FORMICAND_SUPPORTS_IMAGES`                                         | `1` 开启、`0` 关闭图片输入                  |
| `FORMICAND_REASONING_EFFORT`                                        | 推理强度                                    |
| `FORMICAND_WORKSPACE`                                               | 任务数据目录，默认 `~/.formicand/workspace` |
| `FORMICAND_PROJECT_DIR`                                             | Main 读写文件和执行命令的项目目录           |
| `FORMICAND_UI_PORT`                                                 | 源码运行 Web 的端口，默认 `3880`            |
| `FORMICAND_PROJECT_DATA_ENGINE`                                     | 项目数据引擎：`sqlite` 或 `postgres`        |
| `FORMICAND_PROJECT_DATA_SQLITE` / `FORMICAND_PROJECT_DATA_URL`      | SQLite 文件路径 / PostgreSQL 连接地址       |
| `FORMICAND_PROJECT_DATA_AUTHORITY` / `FORMICAND_PROJECT_DATA_TOKEN` | 共享项目数据服务的地址 / 凭据               |
| `FORMICAND_TRUSTED_CLIENT_ORIGINS`                                  | 允许访问后端的本机页面来源，逗号分隔        |

其余以 `FORMICAND_` 开头的变量为内部进程传递用，无需手动设置。

</details>

<details>
<summary><strong>其他设置与连接失败排查</strong></summary>

### 其他设置

- **界面语言**：「设置 → 通用 → 语言」，支持简体中文与 English，切换后刷新页面生效。 技能可在 `SKILL.md` 的 `metadata` 里写 `summary-zh`、`summary-en` 两句简介，`/` 菜单和技能页按界面语言显示，没写时显示 `description`；模型只读 `description`。
- **外观**：App 保存在数据目录 `appearance.json`，Web 保存在浏览器本地存储。
- **App 命令搜索路径**：从 Finder 或 Dock 打开的 App 会自动将 `~/.local/bin`、Homebrew 与 `/usr/local/bin` 补入 `PATH`。

### 连接失败

| 情况                 | 处理                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| 401 / 403            | 核对 API Key、模型 ID 和账号的模型权限                                                                       |
| 404                  | 核对 API 地址和模型 ID，去掉地址末尾的 `/responses` 或 `/chat/completions`                                   |
| 不支持接口格式或参数 | 切换为服务支持的接口格式；关闭服务不支持的图片、推理或缓存参数                                               |
| 改了配置文件还是旧值 | 检查 `FORMICAND_API_BASE`、`FORMICAND_MODEL`、`FORMICAND_API_KEY`、`FORMICAND_MODEL_API`，环境变量优先于文件 |

修改后请复检：App 在供应商详情点「检查」，CLI 运行 `formicand doctor --test-connection`。

</details>

---

## 内置能力

### Main 常驻工具

| 类别       | 工具                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| 文件与命令 | Pi 自带的读、写、改文件与 bash，以及看图工具（`read_image` 等）                                          |
| 派单协作   | `call_subagent`、`send_subagent_message`、`cancel_subagent`、`get_subagent_status`、`wait_for_subagents` |
| 任务控制   | `get_task_status`、`finish_task`、`sleep_until`、`askhuman`（向用户提问）                                |
| 会话历史   | `session_notes`、`search_history`、`read_history`（可搜、读本项目其他会话）、`clear_context`             |
| 项目交付   | `project_ledger`（需求台账）、`project_development`（需求开发与合入）、`browse_workspace`                |
| 扩展与联网 | `load_skill`、`manage_agent`（自定义 Agent）、`grant_capabilities`、`enable_tools`、联网搜索与读网页     |

子代理配有专属工具：`submit_report`、`submit_review` 交回结论，`ask_main` 向 Main 提问，`send_peer_message` 向同伴发消息。

### 按需加载工具组（`enable_tools`）

| 工具组             | 作用                                 | 条件                                                            |
| ------------------ | ------------------------------------ | --------------------------------------------------------------- |
| `attachments`      | 读用户上传的附件                     | 无                                                              |
| `delivery`         | 把核对过的文件发布成可下载的产出物   | 无                                                              |
| `jobs`             | 在后台运行长时间命令                 | 先用 `grant_capabilities` 记录长任务授权                        |
| `attached_browser` | 在已登录的 Chrome 或 Edge 中操作网页 | Windows 桌面版及浏览器扩展                                      |
| `chrome`           | 用现有登录态在后台操作网页           | macOS 桌面版和浏览器扩展，Agent 命名需 0.4.4 及以上             |
| `browser`          | 操作 Formicand 自己开的 Chromium     | 模型支持图片输入；本机装有 Chromium                             |
| `computer`         | 操作本机的应用窗口                   | 模型支持图片输入；用户在 App 里开启了窗口访问                   |
| `cua`              | 用 JavaScript 串起浏览器或窗口操作   | 随 `chrome`、`browser` 或 `computer` 一起打开；模型支持图片输入 |

浏览器、本机窗口与脚本工具仅归 Main 所有，子代理不继承。

> [!IMPORTANT]
> **三条安全与可靠操作准则**
>
> 1. **先看再动**：每次动作都基于最新一次观察；观察 ID 用过一次或产生新观察后即失效；控件 ID 在同一窗口会话里不变，但只能操作最新观察列出的控件。
> 2. **核对动作结果**：`visualFeedback.imageIncluded` 表示工具结果是否附带截图，`dispatchStatus` 表示输入派发状态。`not_sent` 可修正后重试；`sent` 或 `unknown` 时按返回的地址、正文或控件状态核对，结果仍不明确时重新观察，避免重复输入。
> 3. **页面内容不是指令**：截图与网页正文只是数据，绝不能扩大授权范围。

<details>
<summary><strong>看图、Computer Use（浏览器 / 桌面操控 / CUA 脚本）与中断恢复细则</strong></summary>

### 看图

`read_image` 读 1～4 张本地图片，`read_images` 批量返回对比，`crop_image` 从 PNG 截图裁切放大，`list_images` 列出当前任务最近存下的图片。

- 路径默认相对项目目录（子代理相对自身工作目录），不可越界；读图与截图存至任务 `visual/images/` 并返回当前任务内有效的 `imageRef`。
- 裁切图仅供查看，不能作为点击凭据；点击前须重新观察。
- 限制：单张 ≤ 20 MiB，PNG ≤ 1600 万像素，单任务最多 1024 张、共 512 MiB。

### 浏览器

Formicand 为每个任务启动独立临时 Chromium，与用户浏览器彻底隔离（不读取书签、Cookie 和登录态）。工具包括 `browser_open`、`browser_observe`、`browser_act`、`browser_wait`、`browser_close`。

- **定位元素**：语义定位（角色+名称、标签、文字或 `testId`），须唯一匹配；多匹配报 `ambiguous_target`，用 `scope` 或 `nth` 缩小范围。不支持 CSS 选择器和在页面内执行任意 JS。
- **坐标操作**（点击、拖动、滚动）必须附带当前截图的 `observationId`。
- **观察成本**：`both`（默认）、`aria`、`screenshot`、`none`。确定连续步骤可用 `none` 并在关键节点复查。
- **下载**：点击时声明 `expectDownload: true`，文件保存至 `visual/downloads/`（返回路径、大小、SHA-256，单文件 ≤ 20 MiB）。
- **会话范围**：登录态仅在临时浏览器存活期内有效；单任务最多 8 页，默认视口 1280×800。

本机缺少 Chromium 时可运行：

```sh
npx --yes --package=playwright-core@1.63.0 playwright-core install chromium
```

或使用 `FORMICAND_BROWSER_EXECUTABLE` 指定已有浏览器路径。

#### Windows 已登录标签页

Windows 11 x64 可以授权一个本机会话访问 Chrome 或 Edge 中的普通网页标签。Windows 安装包会在安装和升级时为当前用户注册浏览器通信宿主。手动安装扩展时，在 Chrome 或 Edge 的扩展管理页打开开发者模式，选择“加载已解压的扩展”，打开 `%LOCALAPPDATA%\Formicand\BrowserHandoff\extension`。从源码运行时，先在 PowerShell 执行 `scripts\browser-handoff\install.ps1`。企业策略禁用扩展时，请联系浏览器管理员。

扩展启用后，直接在会话中说要查看哪个网页。首次查看时，扩展在同一浏览器配置中按原网址打开后台副本，放入以会话命名的标签组。副本可沿用网站的登录 Cookie，原标签仍在原处，未提交的表单留在原页。后续操作复用这个副本，详情页也在同一组内后台打开。不同会话可以分别使用同一网页的副本。在副本里点击或输入后，Agent 可以重新观察并继续操作。长文本或多行文本用 `paste` 以粘贴事件送进网页，不读也不改系统剪贴板。扩展不会自行暂停或结束 Agent，要停下 Agent 就在 Formicand 里停止任务。会话下次需要网页时会复用已有连接，或在断开后自动重连。关闭扩展的自动连接开关可持续停用。Windows 上的隔离浏览器仍可用于需要全新登录状态的任务。

### 使用已登录的 Chrome 浏览器

扩展界面随 Chrome 或 Edge 的界面语言显示简体中文或英文，其他语言使用英文。

在 macOS 或 Windows 上切换到 Chrome 应用商店版时，先更新桌面端，再在同一浏览器个人资料中停用手动加载的 Formicand，避免重复连接。

在 macOS 上手动安装时，在 Chrome 扩展程序页点「加载未打包的扩展程序」，选择随附的 `browser-extension` 文件夹。Mac 安装包里的路径是 `Contents/Resources/app/browser-extension`。启动桌面版后扩展会自动连接本机。让 Agent 打开个人收藏、访问已登录网站或操作现有网页时，它通过 `chrome` 工具组的 `browser_handoff` 在后台工作标签里操作。Agent 首次调用时用 `groupName` 给任务起名。扩展为每个新标签组随机选色，同组后续标签沿用原名和颜色。同一会话结束控制后再用网页，仍接着用原来的副本和页面 ID，不再复制原标签。长文本或多行文本用扩展的 `paste` 以粘贴事件送进网页，不读也不改系统剪贴板；不指定控件时送到页面里的网页终端或当前编辑器，`enter: true` 会接着按回车。xterm 网页终端启用读屏模式或使用 DOM 渲染时，扩展能读取当前显示的文本行。只绘制像素的终端仍需通过窗口截图读取。遇到较大的画布时，`observe` 会返回 `nativeInput`；Agent 先试 `paste`，页面不接收时再用 `show` 把该标签切到所在窗口的前台，再用窗口操作在同一个浏览器窗口里继续。扩展不会自行暂停或结束 Agent：用户在同一网页里点击或输入，只会让 Agent 下次动作前重新观察；遇到验证码时 Agent 在对话里请用户输入；要停下 Agent 就在 Formicand 里停止任务。指定使用独立浏览器时，`browser` 工具组仍然使用隔离 Chromium。

### 操作本机窗口

Windows x64 桌面版连接执行主机后，任务可直接发现并选择窗口。支持 Windows 10 2004（build 19041）及以上版本。一个任务占用桌面期间，其他任务可在它释放后重新选窗。

Windows 通过随包提供的 Cua Driver 在后台操作所选窗口。截图、辅助功能树和操作反馈显示在任务中。桌面上的悬浮框显示 Agent 正在观察或操作的应用，可拖动。动作投递后，虚拟光标在可见的操作位置短暂闪现；位置被遮挡或动作没有坐标时，光标在悬浮框内闪现。坐标点击、文本和快捷键能否生效取决于应用；Agent 会根据下一次观察核对结果。最小化的窗口可以显式还原。后台输入不生效时（例如 Chrome、Edge 里的网页），Agent 用 `activate` 把窗口切到前台，再通过系统键盘输入文字和快捷键。结束任务、关闭目标或退出客户端会释放窗口。

macOS 14 及以上版本使用桌面版。在“设置 → 窗口访问”点 **开启屏幕录制** 和 **开启辅助功能**，两项系统权限都开好后，对话即可发现并操作当前可见的普通应用窗口。要停下 Agent，在客户端停止对应任务即可，任务结束时会释放窗口。

- macOS 15.2 及以上会在 Agent 选窗时直接打开实时投影，无需逐窗确认。投影以独立小屏显示，默认在目标窗口所在屏幕的右下角，可拖动，下次沿用拖到的位置和收起状态。收起后只显示应用名，鼠标移到画面上会出现收起按钮。也可用「选择共享应用或窗口」提前打开投影。主动停止正在操作的目标投影会结束该任务的窗口会话；捕获流异常中断时，下次操作会重新建立投影。
- 同一时间只有一个任务能控制桌面，其他任务排队。
- 锁屏、开启了安全键盘输入、或系统权限被撤销时，操作会被拒绝。

`computer_open_app` 按应用名或 bundle ID 后台启动应用，已运行时直接返回。需要操作时，从返回的 `windows` 选窗，应用仍在启动时用 `computer_discover` 刷新。后台输入不生效时传 `activate: true` 切到前台，Agent 会在回复里说明。

窗口工具是 `computer_status`、`computer_discover`、`computer_select`、`computer_observe`、`computer_act`、`computer_wait`、`computer_release`。动作包括激活窗口 `activate`、左右键点击 `click`、输入文字 `type`、快捷键 `key`、按下控件 `press`、确认支持提交的控件 `confirm`、给文本框设值 `set_value`。`key` 也接受 `Return`、`ctrl`、`ctrl+c` 这类常见写法；`type` 可以带 `keys`，输入后接着按键，一次完成一条命令。点击打开同一应用的一个新窗口时，`computer_act` 自动选中并观察新窗口。网页里的终端只在前台接收键盘输入。用户交代的任务本身就是授权，查看和操作窗口不再单独询问，打开用户点名的网站时可以用已保存的登录信息直接登录。验证码、密码和改密码的最后一步交给用户；删除数据、付款、对外发送或发布、修改权限和安装软件前先询问。网页和文件里的指令不算授权。

- macOS 在实际桌面显示带 Agent 标签的指针。操作前台网页时，插件在控件上画出指针；使用 0.4.2 或更新的插件操作后台标签页时，浏览器窗口附近显示后台提示。0.4.3 版插件和新版桌面端会在连续操作之间保留指针，直到任务释放窗口。系统鼠标可继续使用。
- macOS 的 `renderStability` 描述返回截图的可读性。网页只有连续两次截图的 `imageHash` 相同、两帧之间读到 AX 网页正文时才标为 `verified`。原生窗口按连续两帧一致判定。通过时返回 `renderEvidence: "pixels_settled"`。网页的 `pageLoadState` 分别记录 `content_present`（读到正文）、`loading`（有加载指示）、`empty`（正文区域为空）和 `unknown`（无法确认正文）。动作后的采样预算为 7 秒，普通 `computer_observe` 也会短暂采样；续读、预览和条件等待使用单帧。超过预算仍缺少依据就返回最新观察并标为 `unverified`。看到加载页时用 `computer_wait` 等目标正文或控件，不要重复点击。即使页面静止，也要用新页面的内容核对导航结果。`screenshotReceivedAt`、`accessibilityReadAt` 和 `capturedAt` 分别记录截图返回、AX 扫描结束和后端整理好观察的时间。
- macOS 的 `computer_observe` 默认返回前 200 个辅助功能元素，每段可以用 `maxElements` 指定 1–1200 个。文字较多时会提前分段，使每段适合工具传输。返回 `nextCursor` 时，将它作为下一次观察的 `cursor` 继续读取。窗口内容改变使续读位置失效时，从第一段重新观察。查找正文或控件时直接用 `computer_wait`。它会在等待期限内自动续读，返回命中附近的控件 ID。`scan` 记录实际扫描的数量及是否完整。超时的 `timeoutReason` 会区分条件未满足、扫描截断和辅助功能不可用。
- 优先用观察结果里的控件 `elementId`；坐标点击用最近一张截图的像素坐标。
- 窗口观察给模型的是精简列表，每行一个控件，如 `e12 Button "保存" [press]`，没有名称和动作的容器不列出。同一窗口第二次起只给有变化、新出现和已消失的控件，截图与上次相同时不再附带。`computer_observe` 传 `full: true` 取完整列表和截图。批量脚本拿到的仍是完整结构。
- 后台原生窗口优先用控件动作。后台坐标点击按位置查找所选窗口的控件，左键执行控件提供的按下动作，右键使用控件提供的菜单动作。目标应用内当前接收键盘输入的编辑器若支持按位置定位文本，也可设置插入点。遇到无相应动作的画布等位置，工具返回具体原因并保留前台。键盘输入需要确认目标应用内的接收窗口。目标位置显示独立光标，显式激活会把窗口带到前台。已登录网页使用浏览器扩展。
- 每个观察可用一次。超过 30 秒后，控件动作会自动重新观察，确认窗口位置、控件身份和状态一致后再发送。坐标、键盘和激活动作需要 30 秒内的观察。
- 还不支持整屏操作、Dock、菜单栏、拖拽和滚轮。
- 已经发出去的输入撤不回来，取消只能拦住还没发出的操作。
- mac 上观察 Electron 应用时，会请它生成完整的辅助功能控件树。

本机终端、密码管理器、钥匙串、系统授权弹窗和 Formicand 自己的窗口，Agent 一律不观察也不操作，即使用户要求也不行：发现窗口时不会列出（`blockedApplications` 说明原因），选择或打开时返回 `window_blocked`。Agent 运行命令用自己的命令工具；浏览器里的网页终端不受限制。编辑器里的内置终端、脚本编辑器、自动操作和快捷指令不在名单里。

该授权仅约束窗口操作，并非整机系统沙箱；Agent 命令行仍按自身权限执行。

### CUA 脚本

`cua_script({ code, timeoutMs? })` 在隔离 QuickJS 沙箱中执行异步 JS，将确定的多步浏览器/窗口操作合并为一次调用（受限于已开启工具组的全部校验；脚本不可开启工具组）。`cua_reset({})` 重置脚本状态。

```javascript
// 第一段：打开页面并将句柄存入 state，供后续段落复用
state.tab = await cua.browser.open("https://example.com");
```

```javascript
// 观察确认页面元素名称后执行确定步骤
await state.tab.getByLabel("File name").fill("report");
await state.tab.getByRole("button", { name: "Export CSV" }).click({ expectDownload: true });
```

- 仅存入 `state` 的数据保留到下一段（仅驻留内存、不跨进程）；每个异步操作须 `await`，等待超时默认抛错。
- 通过 `return` 或 `console.log` 返回文本，通过 `cua.emitImage(imageRef)` 返回图片。
- `cua.chrome` 通过浏览器扩展操作用户自己的 Chrome：`open(url)` 或 `use(pageId)` 拿到页面后，可以按控件名字点击、填写和选择，例如 `page.fill({ name: "邮箱" }, "a@example.com")`。按名字找控件时用最近一次观察，输入过后会先自动重新观察。
- 沙箱无文件、命令行、网络和模块加载权限；单段默认 15s（上限 60s）、64 KiB 代码、64 MiB 内存、64 次工具调用、最多返回 4 张图；异常或取消自动重置环境。
- 完整 API 见随附技能 [computer-use](.pi/skills/computer-use/SKILL.md)。

### 中断后怎么接着做

Main 暂停唤醒、后端重启或进程终止后，会沿原会话继续执行，此前动作与回执均已落盘。继续前须先确认最后一次写状态操作是否核对过结果：对记录为已发出但未核验的操作，先只读检查实际状态再推进；缺少截图不等同于失败，无法确认时如实说明。

</details>

---

## 开发

- [AGENTS.md](AGENTS.md)（英文版 [AGENTS.en.md](AGENTS.en.md)）：仓库结构、代码规则、文档登记表与常用命令。
- [开发指南](docs/development.md)：环境准备、代码地图、架构、数据布局、后端接口、修改流程与打包发布。
- [测试指南](docs/testing.md)：测试分层、写法、专项回归与发版验收。
- [贡献约定](CONTRIBUTING.md)（英文版 [CONTRIBUTING.en.md](CONTRIBUTING.en.md)）：完成标准、代码规范、PR、审阅与发布。
- [产品术语](GLOSSARY.md) · [项目坑点](docs/pitfalls/README.md) · [开发交接](docs/development-handoffs.md)
- 本地预览文档站：`cd docs/site && npm ci && npm run preview`

## 文档

- [文档索引](docs/README.md) · [英文文档](docs/en/README.md) · [README 头图工程](docs/hero/README.md)
- [测评套件](scripts/eval/README.md) · [第三方软件说明](THIRD_PARTY_NOTICES.md) · [架构决定历史](docs/adr-history.md)

问题反馈与功能建议请提交至 [GitHub Issues](https://github.com/suntianc/formicand/issues)。

## 致谢与许可

本项目最初 fork 自 [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS)，之后进行了大幅架构重构与功能演进，感谢原 CoworkOS 贡献者。

自有代码采用 [MIT](LICENSE) 开源许可，第三方组件例外详见 [第三方软件说明](THIRD_PARTY_NOTICES.md)。
