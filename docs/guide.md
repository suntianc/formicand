# 使用手册

简体中文 | [English](en/guide.md)

安装包、首次打开和第一个任务见[产品说明](../README.zh-CN.md#上手)。截图中的项目和测量数据均为示例。

- **日常使用**　[开始使用](#开始使用) · [从试改到交付](#从试改到交付) · [文件预览](#文件预览) · [浏览器侧栏](#浏览器侧栏)
- **多台电脑**　[Formicand Queen](#formicand-queen) · [派活和切换电脑](#派活和切换电脑) · [跨电脑查看进度](#跨电脑查看进度) · [命令行安装](#命令行安装)
- **设置与数据**　[配置](#配置) · [更新与数据](#更新与数据) · [内置能力](#内置能力) · [隐私](#隐私)

## 四个角色

|                                                                | 角色         | 负责什么                                     |
| -------------------------------------------------------------- | ------------ | -------------------------------------------- |
| <img src="assets/readme/role-maestro.webp" width="40" alt="">  | **Maestro**  | 项目里的主助手，和你对话、改代码、跑验证     |
| <img src="assets/readme/role-executor.webp" width="40" alt=""> | **Executor** | 在独立进程里完成 Maestro 分出的开发任务      |
| <img src="assets/readme/role-reviewer.webp" width="40" alt=""> | **Reviewer** | 只读，独立核对完整改动                       |
| <img src="assets/readme/role-queen.webp" width="40" alt="">    | **Queen**    | 常驻一台电脑，记得你说过的事，给各台电脑派活 |

## 开始使用

### 连接模型

1. 在欢迎页点「连接模型」旁的「前往设置」，或打开 **设置 → 模型**。
2. 在「用 API Key 连接」下选供应商，按需填写 API Key。点「自定义」可打开完整列表，或自己填写地址和接口格式。已有供应商时，点「API 供应商」旁的「添加」。
3. 点「添加并获取模型」，选一个支持**流式响应和工具调用**的模型，再点「加入模型」。列表为空时，可在供应商详情点「手动添加」填写模型 ID。
4. 在供应商详情点「检查」。看到「通过，工具调用可用」即可开始。检查会实际调用列表中的第一个模型，可能消耗少量额度。其他角色可以[单独配置模型](#模型与角色)。

### 第一个任务

连好模型就能直接聊天。要让 Maestro 处理项目文件，可以先请它带你读一遍代码。

1. 在侧栏「项目」旁点 `+`，选「本地目录」添加文件夹，或选「Git 地址」克隆仓库。本地项目默认用文件夹名，可以改名。
2. 项目自带的 Agent 和技能可能运行脚本，了解来源后再选择信任。右键项目名可以在系统文件管理器里打开目录。
3. 点项目名旁的 `+` 新建会话，发送下面这条消息。

> 看看这个项目的根目录，列出入口文件和启动命令，告诉我判断依据。只读，不要修改文件。

点回答里的文件链接就能[边读边聊](#文件预览)。有问题要你决定时，点输入框上方的「回答」。也可以先收起选项，Maestro 会继续做不依赖回答的工作。

在 **设置 → 通用 → 外观** 可选跟随系统、浅色、深色、Ecosia 或 Yuna。要放大界面文字，在同一页调整「字体大小」。

<details>
<summary>润色草稿、查看来源和撤销回答</summary>

- 点输入框右上角的小蚂蚁「润色提示词」，结果会填回草稿，等你发送。继续编辑前可以点「撤销润色」。
- 向上滚动可回看之前的消息。收起或展开左侧栏时，主对话会保留阅读位置。滚回底部后，页面会继续跟随 Maestro 的回复。
- 发给 Maestro 或 Queen 的长消息默认显示前五行，回复中超过 15 行的代码块也会折叠。点「展开全文」看完整内容，复制时会保留全文。
- 点回复右下角的来源数量查看网页标题并打开原文。每轮只统计成功读取的网页，同一网址只算一次。
- 普通回答发送后有 3 秒可以撤销，选填题可以跳过。创建 Agent 等提案需单独确认，也可以拒绝。
- 长任务中，超过 2 万字符的工具输出会保存原文并留下位置。模型换窗前的可用空间变少后，Formicand 会收紧单条输出的长度，也会限制同一步多条输出的总量。清理旧输出时会保留调用和原文编号，最近三步的结果通常不清理。Maestro 可以分段回读，刚查过的内容会得到短期保护。
- Maestro 可以按需记下待核对的问题。正常换窗时，模型会总结进展。换窗后仍可按工具名和命令找回原文，例如“查一下刚才 Bash 执行 `npm test` 的原始日志，确认集成测试有没有跑”。
- 不熟悉某个操作时，可以直接问 Maestro “在 Formicand 里怎么查看改动？”

</details>

## 从试改到交付

假设你在做一个地图应用 Atlas，想让用户断网时也能找到收藏的地点。可以在**同一条会话**里先试改，看过差异和性能报告后再决定是否合入。

| 想做什么 | 可以这样说                                                       |
| -------- | ---------------------------------------------------------------- |
| 先试改   | “让断网时也能搜索收藏的地点。先给我看差异，别提交。”             |
| 继续调整 | “再支持按城市搜索，比较改动前后的耗时，生成一份 HTML 报告。”     |
| 确认交付 | “就用这一版。做独立审查，验证通过后合入本地目标分支，先别推送。” |

试改（Direct）默认在独立的 Git 工作树里进行。后续调整沿用这份副本，对话里可以查看从第一次试改开始的累计差异。满意后，Maestro 会带着现有改动转入正式开发。目标明确时，也可以一开始就要求交付。

### 需求进度

打开项目会话右侧的「需求进度」，可以看到 **需求记录 → 开发 → 审查 → 合入 → 交付**。试改期间的变化留在对话里，进入正式开发后再看这五个阶段。

- **开发**时，Maestro 根据完成标准实现和验证，也可以把工作分给 Executor。
- **审查**针对完整改动。普通改动可由 Maestro 自检。触及项目 `AGENTS.md` 指定的路径，或你明确要求独立审查时，由只读的 Reviewer 核对。返修后以最新改动的审查结果为准。
- **合入**前会结合目标分支再次验证。合入后同步交付记录。要追溯某个文件，可以问 Maestro “`search.ts` 上次是为哪个需求改的？”

同时有几个项目在跑时，切到[观测](#跨电脑查看进度)就能看到哪些任务在等你回复。

## 文件预览

打开会话附件里的 `benchmark.html`，就能一边看报告，一边追问 Maestro “为什么收藏地点越多，离线搜索的优势越明显？” 点会话顶部的「文件」，还可以按名称或路径查找附件、交付物、项目文件和改动。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/files-zh-dark.webp">
    <img src="assets/screenshots/files-zh-light.webp" width="100%" alt="左侧保留 Maestro 的回答，右侧预览 Atlas 性能报告，按收藏地点数量对比远程查询与本地索引的耗时。">
  </picture>
</p>

拖动分隔线调整阅读区宽度，双击复位。按 `⌘F` 或 `Ctrl+F` 查找文字。切换文件再回来，会恢复阅读位置。窄窗口按 `Esc` 回到对话。

<details>
<summary>文件格式、附件大小和引用本机原件</summary>

- **发送前预览**。点草稿里的附件即可打开。Maestro 会话里点图片看大图，用左右方向键切换同一条消息的图片。
- **预览和源码**。Markdown、静态 HTML、CSV、TSV 和 Mermaid 可以切换源码。HTML 保留文件内的样式，禁用脚本和外部资源。在 Markdown 预览里，点击目录或表格里的文内链接可跳到对应章节。外部链接显示站点图标。
- **文档和图片**。可预览图片、PDF、文本、代码、单栏 Word 文档（`.docx`）和只读 Excel 工作表（`.xlsx`）。内置 PDF 预览支持最大 128 MiB 的文件。需要密码的 PDF 请用其他应用打开。PowerPoint（`.pptx`）预览提取的文字。Word 和 Excel 文件超过 20 MiB 或无法排版时，可查看提取的文字或下载原件。按住 `⌘` 或 `Ctrl` 点击文件链接可用系统默认应用打开。
- **附件**。普通拖放、选择或粘贴文件会保存副本。要读取本机原件，在 `+` 菜单选择引用，或按住 `Option` / `Alt` 拖入文件。拖入文件夹仅引用目录清单。Maestro 每条最多 10 个附件，单个 25 MiB，合计 100 MiB。支持[补丁、笔记本、压缩包、音视频等格式](../.pi/skills/formicand-docs/references/workspace-ui.md#可以读哪些附件)。Maestro 和 Queen 都内置 PDF 预览与正文提取、Office 正文读取、图片转换和文件搜索。压缩包卡片只下载原件，可让 Agent 列目录、读文件。音视频抽帧与转写需[本地工具](development.md#附件读取)。

</details>

## Formicand Queen

Queen 是常驻在一台电脑上的个人助手。换一台电脑打开 Queen，仍然是同一段对话，用的是同一份记忆、模型配置和工具。你可以让她[把项目任务派给 Maestro](#派活和切换电脑)，也可以直接把报告交给她分析。

> 根据这份 Atlas 报告，对比远程查询和本地索引的延迟。画两条曲线，让我拖动滑块调整预警线。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/queen-zh-dark.webp">
    <img src="assets/screenshots/queen-zh-light.webp" width="100%" alt="Queen 用两条曲线对比 Atlas 的搜索延迟。下方的滑块调节预警线，右侧的动态列出两台电脑上的任务和待回答的问题。">
  </picture>
</p>

拖动滑块，图上的预警线和阈值会一起变化。右侧的「动态」列出派出去的任务，点开可看 Maestro 最近的回复或进入对应会话。「产出」里可以找到 Queen 做好的文件。

<details>
<summary>交互回复里的选择会保留吗？</summary>

滑块、图表和图形可以联动，内容还在生成时就能试算。等整块内容写完，就可以点按钮发送选择。Queen 忙时显示「排队中」，开始处理后显示「已选」，换电脑或重开会话也能看到。若 Queen 在处理前退出，重新连接后可以再选。自定义 JSX 演示在本机沙箱中运行，演算结果留在当前页面。

</details>

### 安装 Queen

选一台常开的电脑运行 Queen，其他电脑用 Formicand 接入。

- **macOS**　把 Formicand DMG 里的 `Formicand Queen.app` 也拖入「应用程序」。
- **Windows**　从发布页「Queen」一列下载安装程序，双击打开，点「安装」，装好点「开始配对」。Formicand 也还没装时，可以用「二合一」一次装好，默认两个都选中，点图标可以取消其中一个。
- **Linux 或没有桌面的机器**　用[安装命令](#用命令安装-queen)。

### 在本机接入

1. 启动 Queen，用同一系统账户打开 Formicand。点侧栏 **接入 Queen → 这台电脑上的 Queen → 接入**。本机无需配对码或 Tailscale。
2. 打开 **设置 → Queen → 模型**，选择供应商和模型，点「测试连接」，通过后点「保存」。Queen 单独保存模型配置。
3. 回到侧栏的 Queen，核对输入框旁的模型名。可以拖入文件、粘贴截图，或让它读网页。

### 从另一台电脑接入

每台电脑先装好 Formicand。没有图形界面的服务器装[服务器版](#安装到没有桌面的服务器)。

1. 让两台电脑加入同一个 [Tailscale](https://tailscale.com/download) 网络。在运行 Queen 的主机上打开配对窗口，或运行 `queen pair` 并保持终端打开。
2. 在另一台电脑上点 **接入 Queen → 用配对码接入其他电脑**，粘贴完整配对码并发起配对。
3. 分别比对两端显示的主机指纹和设备指纹，再到主机上确认。接入同一个 Queen 的电脑超过一台时，侧栏会出现电脑标签。

**Queen 在主机上读写文件、运行命令、操作浏览器并调用模型。** 例如，模型地址里的 `localhost` 指向那台主机。连接端到端加密，可以在「设置 → Queen → 设备」撤销访问。

<details>
<summary>配对码、端口和给 Queen 传文件</summary>

- **配对码** 5 分钟内有效，限成功使用一次。优先使用 Tailscale IPv4，只有使用机器名且解析失败时才需要检查 MagicDNS。
- **端口** 默认为 `47821`，可用 `FORMICAND_AGENT_LINK_PORT` 修改。
- **上传副本**。普通拖入或选择文件即上传副本，每条最多 10 个文件，每个最大 20 MiB。连接远程 Queen 时按住 `Option` / `Alt` 拖入文件，要点「上传副本」才会传输。
- **引用文件**。用 `@` 引用 Queen 工作目录中的文件。仅在确认 Queen 与桌面端同机时可引用本机原件。

</details>

### 派活和切换电脑

先在目标电脑上打开 Formicand，连好模型并添加项目。Queen 和各台电脑都需要 0.2.0 或更高版本。

#### 让 Queen 派活

在 Queen 主会话里说明电脑、项目和完成标准。比如，你在工作站上看报告，代码在笔记本上，可以把任务交给笔记本上的 Maestro。

> 让 MacBook Pro 上的 Atlas 支持离线搜索。用 1 万个收藏地点验证 P95 低于 100 ms，交给独立审查，先别合入。

目标电脑上的 Maestro 会用那里的模型、技能和项目规则执行。默认做到可以合入就停下，等你决定。要补充要求、返工或停止，直接告诉 Queen。任务有问题或结束时，她会在主会话里通知你。在 **设置 → Queen → 设备** 可以给电脑改名，调整每台电脑同时处理的新任务和后续修改数量。

#### 自己切过去

在「工作」里点项目列表上方的电脑标签。侧栏收起时，点「电脑」图标，选择电脑和会话。展开时，拖动标签上方的侧栏右边缘调整宽度，双击复位。

- 项目、会话、模型、技能和记忆都来自**选中的电脑**。设置页会标出电脑名。远程会话只能上传附件副本，不能引用本机原件。
- 外观、语言和 Queen 设置保留在**当前窗口**。点回本机标签即可返回。

派活需要 Queen 在线。已接入的电脑之间直接连接，Queen 离线时仍可切换。目标电脑要在线并运行 Formicand。直连默认使用端口 `47822`，可用 `FORMICAND_COMPUTER_PORT` 修改。连接失败时，查看[直连和防火墙排查](../.pi/skills/formicand-docs/references/other-computers.md#切不过去或突然断开)。

### 跨电脑查看进度

「工作」显示当前电脑的项目。「观测」汇总所有在线电脑的任务，切换电脑时仍保留全局视图。下图里，工作站正在等你确认海报方向，点「去回答」就能打开那台电脑上的会话。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/observe-zh-dark.webp">
    <img src="assets/screenshots/observe-zh-light.webp" width="100%" alt="观测总览同时显示 MacBook Pro 和工作站上运行的三个任务。顶部的「去回答」打开工作站上等待回复的会话。">
  </picture>
</p>

在左侧「观测范围」选电脑或项目来缩小范围。点「需求」查看历次开发与合入记录，点「运行」查看执行中的任务。离线电脑只显示状态。

## 浏览器侧栏

在 macOS 或 Windows 的 Chrome、Edge 中安装支持侧栏的 [Formicand 扩展](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif)，并在同一台电脑上运行 Formicand。点扩展图标打开侧栏，它会自动连接桌面端。

每个标签页各自记住打开的会话。切换标签页或在桌面端选另一条会话，原来的任务会继续运行。切回时可接着看逐步显示的回复。进度行显示当前动作、操作总数和失败次数，点击可展开查看各项操作的状态。向上滚动可停在原处阅读，回到底部会继续跟随。

发送时，Formicand 保存每个网页主文档中已加载的可读正文。长页会分块保存在本机会话中，Maestro 可以按关键词查找或逐段读取，包括页尾。只选取一段文字时，仅保存选文。看到「页面仍在加载」或「仅含已加载的行」时，先等网页加载完或滚动到所需位置，再发送相关内容。

为 Atlas 选择地图服务时，可以在侧栏同时选中两家供应商的 API 文档，问一个具体问题。

> 这两家地图服务对离线缓存各有什么限制？给每条结论标上原文出处。

1. **选网页**。点输入框上方的标题，在当前窗口选择最多 5 个标签页。点 × 可移除网页。只想讨论一段话时，在网页上选中文字后点「选取」。
2. **带着资料提问**。点 `+` 最多添加 5 个文件，合计不超过 2 MiB。超过两个文件时可展开列表，点 × 移除文件。点底部模型名调整推理强度，再点浮层里的模型名可以按供应商选择或搜索模型。选中的网页内容和附件会交给该模型处理。
3. **核对引文**。在扩展侧栏里，把鼠标停在引用编号上，或用 Tab 键聚焦编号，就能预览摘录。点击编号或按回车，浏览器会切回原标签页或重新打开网址，高亮唯一匹配的原文。展开回复下方的「引用来源」可查看全部摘录，同一编号只列一次。即使网页改过或原文有多处，摘录仍可查看。
4. **回到桌面端继续**。点「在桌面端打开」，同一条会话会出现在侧栏的「浏览器」分组。桌面端追问会沿用保存的网页内容。点引用编号看摘录，再选「在浏览器中定位」核对原文。也可以把空闲会话移到项目中，或点「在浏览器中继续」回到扩展。

<details>
<summary>点扩展图标后没有侧栏，或连接不上桌面端</summary>

- 如果当前扩展只显示弹窗，可先停用旧版，在扩展管理页开启「开发者模式」，点「加载已解压的扩展程序」。macOS 选 `Formicand.app/Contents/Resources/app/browser-extension`，Windows 选 `%LOCALAPPDATA%\Formicand\BrowserHandoff\extension`。同一浏览器配置只启用一个版本。
- 确认桌面端正在本机运行，并在扩展选项里勾选「自动连接本机会话」。如果侧栏已关闭，再点一次工具栏里的 Formicand 图标。

</details>

## 命令行安装

**Queen** 负责对话和派活，**服务器版 Formicand** 在项目目录里执行任务。两者可以装在同一台机器上，都支持 Linux（x64、arm64）、Apple 芯片的 Mac 和 Windows（x64）。用日常账户运行安装命令，无需 root 或管理员权限。

### 用命令安装 Queen

已安装 `Formicand Queen.app` 或从 Windows 安装程序安装了 Queen 时，直接用自带的 `queen` 命令即可。Mac 上的路径是 `~/.local/bin/queen`。

Linux 和 Mac（[脚本](../scripts/agent-install.sh)）：

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.sh | sh
```

Windows 在 PowerShell 里运行（[脚本](../scripts/agent-install.ps1)）：

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.ps1 | iex
```

脚本会下载并校验安装包，注册登录后自动启动的服务，再询问模型、联网搜索和配对设置。可以跳过，稍后运行 `queen setup`。重复运行安装命令即可升级。命令行版没有菜单栏图标和配对窗口，在 Mac 和 Windows 上也不能操作桌面窗口。

<details>
<summary>Queen 常用命令和启动排查</summary>

在 Queen 主机上运行以下命令。修改设置后，运行中的 Queen 会直接使用新设置。

| 命令                                     | 用途                                           |
| ---------------------------------------- | ---------------------------------------------- |
| `queen model`                            | 填地址和 Key，从列表里选模型，试连后保存       |
| `queen search`                           | 选用哪几家联网搜索，填各家的 Key               |
| `queen profile edit`、`queen memory`     | 修改个性化说明，查看、修改或删除记忆           |
| `queen pair`、`queen devices`            | 接入电脑（终端开着等待确认），查看、改名和移除 |
| `queen config`、`queen doctor`           | 列出设置，诊断配置问题并给出修复建议           |
| `queen start`、`stop`、`restart`、`logs` | 启停后台服务、查看日志                         |

不带参数运行 `queen` 列出全部命令。提示找不到 `queen` 时，Linux 和 Mac 把 `~/.local/bin` 加进 `PATH`，Windows 重开一个终端。Linux 没有 `systemd` 用户服务时，可运行 `queen serve` 并保持进程运行。需要操作 Linux 桌面时，还要有图形会话，并在 `PATH` 中安装 `computer-use-linux`。

</details>

### 安装到没有桌面的服务器

服务器版可以接收 Queen 派来的工作，也可以从桌面端切过去操作。它无法反向操作别的电脑。服务器版和桌面版共用 `~/.formicand`，同一台电脑只装其中一个。先在服务器上准备 Git 和项目所需的工具链。

Linux 和 Mac（[脚本](../scripts/server-install.sh)）：

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.sh | sh
```

Windows 在 PowerShell 里运行（[脚本](../scripts/server-install.ps1)）：

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.ps1 | iex
```

1. 如果 Queen 和服务器在同一个系统账户下运行，可以直接接入。跨机器时，先让两台机器加入同一个 Tailscale 网络。
2. 安装脚本询问配对码时，在 Queen 主机运行 `queen pair`，将配对码粘贴到服务器终端，再回主机核对指纹并确认。如果安装时跳过了配对，在服务器运行 `formicand pair`。
3. 在桌面端切到这台服务器，打开「设置 → 模型」添加模型。添加项目时填服务器上的完整路径，或填 Git 地址克隆。

<details>
<summary>服务器版常用命令</summary>

| 命令                                         | 用途                           |
| -------------------------------------------- | ------------------------------ |
| `formicand status`                           | 看是否在运行、有没有连上 Queen |
| `formicand pair`、`unpair`                   | 接入 Queen，取消配对           |
| `formicand start`、`stop`、`restart`、`logs` | 启停后台服务、查看日志         |
| `formicand update`                           | 立即升级，平时空闲时自动升级   |
| `formicand uninstall`                        | 删除服务、命令和程序，保留数据 |

</details>

## 配置

### 模型与角色

工作区支持 Chat Completions、Responses 和 Anthropic Messages 接口。用本地模型时，先确认服务已启动，且运行后端的电脑能访问模型地址。

<details>
<summary>使用 OpenAI 官方 API，或提示达到消费上限</summary>

使用 OpenAI 官方 API 时，建议选 Responses。连接到 `https://api.openai.com/v1` 的 GPT-5.4 及更新型号时，即使选择了 Chat Completions，Formicand 也会通过 Responses 发送带工具的请求，以保留推理强度。旧会话可直接点「重试」。

如果对话提示已达到消费上限，请按提示在模型服务商的控制台核对 API Key、项目或组织的限额。额度恢复后，回到原会话点「重试」。

</details>

| 想调整什么                     | 在哪里改                                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 当前会话的模型和推理强度       | 点输入框旁的模型名。从下一轮生效，其他会话保留各自的选择。                                                                    |
| 所有项目的默认模型             | 打开「设置 → 模型 → 默认模型」，点角色旁的模型名。Maestro 只用 API 供应商，Executor、Reviewer 和自定义 Agent 也可选本机程序。 |
| 角色的模型、技能、MCP 和提示词 | 在「设置 → Agent」选全局或某个项目。项目单独设置的字段优先。                                                                  |
| 提示词润色、自动标题与换窗摘要 | 在「设置 → 模型 → 默认模型 → 辅助模型」选择。默认「跟随会话模型」，也可指定一个 API 模型，无需设置推理强度。                  |
| 外观和语言                     | 在「设置 → 通用」选跟随系统、浅色、深色、Ecosia 或 Yuna，也可切换中英文。                                                     |
| 字体大小                       | 在「设置 → 通用」拖动滑块预览，松开即应用。可选 90% 到 150%，本机默认 100%。                                                  |

<details>
<summary>切换模型和推理强度</summary>

点输入框右下角的模型名，浮窗会定位到当前模型。左边选 API 供应商，右边选模型。也可在顶部搜索模型名、编号或供应商，结果右侧显示来源。「最近用过」在本机按所连接的电脑保存最近 8 项，点一项同时恢复来源、模型和强度。相同来源的同一模型只保留最后一次选择，失效的记录会隐藏。

点按或拖动底部滑条调整推理强度。切换模型时，手动选择的强度会靠到最近的可用档位。只有一档或不支持调整时会隐藏滑条。选择立即更新，浮窗保持打开。按 Tab 在搜索、来源、模型和强度之间移动，用方向键选择、回车应用，按 Esc 关闭。

在「默认模型」里，选择模型或调整强度后立即保存。点「沿用」可恢复继承。要为单个项目调整角色，打开「设置 → Agent → 管理 Agent → 项目」，选项目和角色，编辑后点「保存」。

</details>

<details>
<summary>管理本机程序和 API 供应商</summary>

在「设置 → 模型」左侧选 Claude、Codex 或 Antigravity。切换电脑后，这里显示所选电脑上的程序。

- 需要登录时点「打开终端登录」，缺少程序时点「查看安装方法」。完成后点「… → 重新检测」。程序提供额度时，页面显示已用比例和可用的重置时间，超过 80% 时变色。
- 用页首开关启用或停用程序。每个模型可设置「默认强度」和「显示」。关闭「显示」会从选择列表隐藏这个模型。程序位置不对时，点「… → 更换程序位置」，填写可执行文件的绝对路径，或恢复「自动检测」。
- 角色没有单独指定权限时使用程序的「默认权限」。「自动处理」按 Formicand 的规则检查操作，「完全访问」会跳过这些检查。默认沿用本机程序的技能和 MCP 服务。
- Claude 订阅用户可打开「以 Formicand 标识运行」。此项默认关闭，使用 API Key 登录时不可选。点旁边的说明图标可查看影响。

在「API 供应商」下按供应商或模型搜索，可筛出已停用的供应商。点开供应商后，用开关启停，点「修改」编辑连接并保存。点「获取模型」补充模型，或在模型列表旁点「手动添加」。列表较长时，点「查看全部」或直接搜索。

</details>

<details>
<summary>管理 Agent、角色默认值、技能和 MCP</summary>

「设置 → Agent」先显示 Maestro。点「管理 Agent」，在全局或项目列表里选角色，右侧图标标出模型来源。点模型栏可同时选模型和推理强度。项目里单独设置过的模型旁会列出全局选择。点「跟随全局」只恢复模型和强度，点「保存」生效。要一次清除这个角色的全部项目设置，点「全部跟随全局」。

自定义 Agent 选「沿用」时，可写角色跟随 Executor，只读角色跟随 Reviewer。右侧显示实际模型。上级角色换了程序，这里也会更新工具和运行权限。用本机程序时，文件和命令由程序自带的工具处理，还可勾选 `browse_workspace`、`search` 和 `visit`。换回 API 供应商后能看到原来的工具选择。只读限制和已指定的工具清单继续生效。

也可以让 Maestro 列出本机可用的程序和模型，再请它创建或修改 Agent。点会话确认卡里的模型即可更换，确认后按卡片上的选择保存。拒绝或只发修改意见会保留原来的定义。

需要登录时点「去登录」。额度用完后可等到显示的恢复时间，或点「换一个」。模型已下架时点「重新选」。派活被拒时会话会显示原因。派活成功后，在侧栏、会话的处理过程和「观测」里都能核对启动时的程序和模型，点开派活行可看详情。

未指定模型时，Maestro 使用首个已启用供应商的首个模型，Executor 和 Reviewer 跟随 Maestro。新会话会优先沿用最近一次仍可用的手动选择。

Maestro 默认使用全部技能和已启用的 MCP 服务。内置子 Agent 默认配有 `domain-modeling`、`codebase-design` 和 `computer-use` 技能，默认不连接 MCP。桌面和浏览器操作工具由 Maestro 使用。

可以直接告诉 Maestro 或 Queen 要添加或移除的技能和 MCP 服务。在审批卡片里核对来源和操作，密钥填入专用字段。改了技能、MCP、记忆、联网搜索设置（含密钥）或项目的 AGENTS.md 后，在已有工作区会话中单独发送 `/reload`，从下一轮生效。

</details>

<details>
<summary>配置文件、环境变量和网络</summary>

### 配置文件

桌面端自行启动的后端默认使用 `~/.formicand/model-config.json`。独立启动时，设置了 `FORMICAND_CONFIG` 就使用指定文件，否则依次查找启动目录下的 `.formicand/config.json`、`config.json` 和数据目录下的 `config.json`，只读第一份存在的文件。参见 [config.example.json](../config.example.json)。

| 用途                         | 配置项或环境变量                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------- |
| 数据目录、工作目录和端口     | `FORMICAND_HOME`、`FORMICAND_WORKSPACE`、`FORMICAND_UI_PORT`                                  |
| 覆盖模型服务、模型 ID 和密钥 | `FORMICAND_API_BASE`、`FORMICAND_MODEL`、`FORMICAND_API_KEY`                                  |
| 接口格式                     | `FORMICAND_MODEL_API` 可设为 `openai-completions`、`openai-responses` 或 `anthropic-messages` |
| 上下文与输出                 | `contextWindow`、`mainMaxTokens`、`subagentMaxTokens`                                         |
| 空闲退出与命令超时           | `mainIdleTimeoutMs` 默认 1800000 毫秒，`commandTimeoutMs` 默认 1800000 毫秒                   |

子助手的本机程序设置保存在可选的 `localPrograms` 中，按 `claude`、`codex`、`antigravity` 分开。用 `executablePath` 指定 `claude`、`codex` 或 `agy` 的绝对路径。`enabled` 和 `inheritUserConfig` 默认开启，`hiddenModels` 隐藏指定模型，`modelEfforts` 按模型编号保存默认推理强度。只有 Claude 支持 `formicandEntrypoint`，默认关闭。登录由程序自己完成，配置中无需填写账号或令牌。

Executor 和 Reviewer 在 `profileId` 中保存 `local:程序#模型编号`，自定义 Agent 使用 `profile`。内置子助手的 `localTools` 只控制三个附加工具，省略时全部可用，空数组关闭全部三项。自定义 Agent 的 `tools` 是完整的工具清单，包含允许的文件和命令工具。`runPermission` 可选 `auto`（自动处理）或 `full`（完全访问）。内置角色的项目设置逐项继承全局设置，角色或自定义 Agent 未选权限时采用该程序的默认值，默认为 `auto`。Maestro、路由和辅助模型只接受 API 供应商的模型。

在后端所在电脑上登录 Claude Code、Codex 或 Antigravity，检测程序提供的模型。例如，Codex 列出 `gpt-5.4-mini` 时，可给 Executor 设置 `"profileId": "local:codex#gpt-5.4-mini"`。Claude 提供 `sonnet` 时，使用 `"profileId": "local:claude#sonnet"`。子助手沿用本机登录，无需另配 API 密钥。派活后可在会话里核对程序和模型。开启 `formicandEntrypoint` 且检测到订阅时，Claude 以 Formicand 标识运行。

Antigravity 需要 `agy` 1.5.1 或更高版本。在终端运行 `agy acp --login` 登录，再到设置中重新检测。如果列表中有 `gemini-4-neon`，可用 `"profileId": "local:antigravity#gemini-4-neon"`。检测和每次派活各用独立的临时目录。返工需要的会话保留在 Formicand 的子助手会话目录中。

关闭 `inheritUserConfig` 后，子助手仍可读取项目的 `AGENTS.md`、`CLAUDE.md` 和分配给 Agent 的技能、MCP 服务。Claude 不自动添加提交署名、拉取请求署名或会话链接。Codex 关闭 `config.toml` 中的个人 MCP、插件、应用、技能和自定义指令，提交时去掉 Codex 的标准合著者尾注。Antigravity 跳过个人技能、MCP 服务和全局指令，提交时去掉 Antigravity 的标准合著者尾注。开启时沿用各程序的署名设置。

沿用本机配置时，Codex 保留个人 MCP 服务的名称和设置。分配给子助手的同名服务使用会话别名，两者的命令和请求头分开。派活和返工都会尊重已有的项目信任或不信任设置，不会向 `config.toml` 添加信任记录。

关闭继承时，Codex 优先使用临时配置目录，通过链接共用本机的登录文件和登录锁。使用临时目录时，即使本机配置损坏，子助手也能继续工作。无法读取的信任记录按缺失处理。仅用系统钥匙串登录或系统不允许创建文件链接时，子助手会自动使用原 `CODEX_HOME`，在会话内关闭上述个人设置。此时会话保存在本机 Codex 目录，全局 `AGENTS.md` 或 `AGENTS.override.md`、模型供应商和网络设置仍可能生效。

自动处理会检查受保护路径和其他工作副本。Codex 可以联网，写入范围包括当前工作区、对应的 Git 目录和产出目录。Formicand 自动回答权限请求。完全访问会跳过可写角色的沙箱和写入检查，请只用于可信任务。Codex 的内置 Reviewer 可以在独立的临时检出里运行测试、生成缓存并写入产出目录。它没有编辑工具，也不能写入原项目和共享的 Git 目录。自定义只读 Agent 保持只读。

两档都支持途中指导和暂停。Claude 在下次调用工具前暂停。Codex 和 Antigravity 中断当前轮，恢复后在原会话继续。Antigravity 会等当前轮及后台工作结束，再把途中指导和同伴消息逐条发到原会话。Codex 子助手关闭个人通知和自定义钩子，使用派活选定的推理强度。Antigravity 等待模型回复超过 15 秒时会提示。Codex 和 Antigravity 自动重试时，进度会提示模型繁忙、网络连接中断或请求过于频繁等原因。连续重试时，同一原因只显示一次。程序不可用时，Maestro 会收到原因。额度耗尽时可按程序报告的恢复时间再派活。返工会续接原来的会话。更换程序后，请新派任务，并把原任务要点写进任务书。

联网搜索会把搜索词同时发给已开启的服务，并合并结果。默认开启免密钥的 [Exa](https://exa.ai)、[Tavily](https://tavily.com)、[Firecrawl](https://www.firecrawl.dev)、[AnySearch](https://www.anysearch.com) 和 [Keenable](https://app.keenable.ai/)。[DeepSeek](https://api-docs.deepseek.com) 填了密钥（或沿用 DeepSeek 模型连接的密钥）才能开。某家当天免费次数用完会休息到世界时零点，填了自己密钥的账户额度用完，一小时后再试。读网页先在本机读，读不到再交给 Firecrawl 等服务。密钥用环境变量 `FORMICAND_EXA_API_KEY`、`FORMICAND_TAVILY_API_KEY`、`FORMICAND_FIRECRAWL_API_KEY`、`FORMICAND_ANYSEARCH_API_KEY`、`FORMICAND_KEENABLE_API_KEY`、`FORMICAND_DEEPSEEK_SEARCH_API_KEY` 指定，`FORMICAND_WEB_SEARCH_SERVICES=exa,tavily` 指定只用哪几家，设 `webSearch.enabled` 为 `false` 或 `FORMICAND_WEB_TOOLS=0` 可关闭。代理配置 `httpProxy`、`httpsProxy`、`noProxy` 分别由 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 环境变量优先覆盖。本机回环地址绕过代理。

Queen 派来的新活占这台电脑的常驻名额，默认同时最多 3 件；接着做已有的活，如答复、返工和合入，占接续名额，默认最多 2 件。两类各自排队，等人答复的活不占名额。用 `"mainCapacity": { "resident": 2, "continuation": 1 }` 分别设置，每项最多 32；接续设为 0 时两类共用常驻名额。其他外部 Maestro 会话配置后才启用，共用这些名额。

</details>

## 更新与数据

### 更新

在 **设置 → 通用 → 关于** 检查更新，也可以调整自动检查和下载。macOS 发布版、Windows 安装版和 Linux AppImage 支持从 GitHub Releases 获取更新，含预发布版。macOS 请运行「应用程序」里的副本。等任务结束后点「立即重启」。Queen 在 **设置 → Queen → 版本** 单独更新。

### 更换 Windows 安装位置

首次安装时，点安装窗口左下角的「更改」选择文件夹。已经装好的，重新运行安装包，点「更改」选新文件夹，再点「移动」。设置、会话和项目不受影响，快捷方式会指向新位置，以后的更新也装在那里。二合一安装包会把已装的 Formicand 和 Queen 一起移过去。

请选本机硬盘上不需要管理员权限的文件夹。网络位置、U 盘、`Program Files` 和 OneDrive 同步的文件夹不能用，窗口会说明原因。移动没有完成时，应用仍留在原来的位置。这里只移动程序，[数据](#数据与备份)仍在原处，要移动数据见[更换数据位置](#更换数据位置)。

### 数据与备份

覆盖安装通常会继续使用原有数据。升级或迁移前，先等任务结束，停止相关写入，分别备份以下内容。如果改过目录或连接了外部数据库，请以实际配置为准。

| 内容                                   | 默认位置                                    |
| -------------------------------------- | ------------------------------------------- |
| 工作区配置、会话、附件、记忆和开发副本 | `~/.formicand/`                             |
| Queen 的对话、设备、记忆和配置         | 运行 Queen 的主机上的 `~/.formicand-agent/` |
| 源码和项目文件                         | 添加项目时选择的文件夹或克隆目录            |

主应用的模型和搜索密钥以明文保存在后端的 `credentials.json`，由文件权限限制访问。请妥善保管备份。换电脑后，保存在系统凭据存储中的密钥可能需要重新填写。

使用多台电脑时，记得分别更新 Queen 和每台电脑上的 Formicand。安装了相同版本号的早期测试包时，请手动安装新构建。旧版审查记录的处理见 [beta.2 升级说明](releases/0.1.0-beta.2.md#升级前)。

<details>
<summary>清理空间</summary>

「设置 → 存储空间」显示数据占了多少，并按大小列出各会话的工作文件，也就是 Agent 干活时下载、安装和生成的文件。点「清理」后先检查再确认，删除后无法恢复。

- 聊天、运行记录、附件和交付的文件都会留下。聊天里直接指向工作文件的链接会打不开，接着做时可能要重新下载。
- 其中的代码副本带着没保存的改动时，确认窗口会提醒。你的项目文件夹和里面的分支不受影响。
- 正在进行、排队或还有后台工作的会话不能清理。Formicand 不会自动删除这些文件。

</details>

### 更换数据位置

先等任务结束，再到 **设置 → 存储空间**，点「数据位置」右边的「更改」选文件夹，确认后点「移动并重新打开」。Formicand 会关闭，显示移动进度，移完自动打开。数据放在所选位置的 `Formicand` 文件夹里，选的是空文件夹就直接用它（选整个磁盘时仍会新建 `Formicand`）。

- 可以放在本机磁盘或移动硬盘上。网络磁盘、U 盘、iCloud 和 OneDrive 等自动同步的文件夹、空间不够的磁盘不能用，页面会说明原因。
- 移动硬盘的格式要是 Mac 的 APFS 或 Mac OS 扩展、Windows 的 NTFS、Linux 的 ext4 等。很多移动硬盘出厂是 exFAT，不能用。
- 中途断电、出错或停止移动，数据仍在原来的位置。新位置能正常打开后，才会删除旧的那份。提示「移动没有完成」时，两块磁盘都接上再点「重试」。
- 原来的位置会留下一个指向新位置的链接，请不要删除，Formicand 靠它找到数据。
- 数据放在移动硬盘上时，硬盘没接上会提示「找不到数据所在的磁盘」，接上后点「重试」。关闭窗口后后台可能还在运行，拔硬盘前先等任务结束并推出硬盘，系统提示正在使用时不要强行拔出。

这里只移动 `~/.formicand/`，不移动项目文件夹和 Queen 的数据。只能在数据所在的电脑上操作。

<details>
<summary>归档和删除项目</summary>

「归档项目」会隐藏项目及其会话，重新添加原文件夹即可恢复。单独归档的会话在「设置 → 已归档会话」恢复。

**删除项目会永久移除会话、需求记录、开发副本和项目记忆。** 原项目文件夹内的用户文件会保留。删除会话或项目时，如果还有未交付的试改，会先提醒，确认后一并删除，无法恢复。想留下试改，先让 Maestro 交付，或只归档不删除。

</details>

### 项目数据

项目、需求、审查和合入记录默认存入 `~/.formicand/runtime/project-data.sqlite`。多台电脑共用一份时，可以连接共享后端。任务文件、会话内容和开发副本留在执行任务的电脑上。详见[数据布局](development.md#数据布局)。

重新添加原文件夹时，Formicand 会沿用可核实的项目身份。如果文件夹仍绑定着另一个工作区的项目，添加窗口会显示原项目名称。要继续使用它的台账，选择 **恢复原项目**。要创建独立项目，请换一个文件夹。原有会话文件留在原工作区。

<details>
<summary>配置共享台账、备份和恢复（源码环境）</summary>

多个后端共用项目数据时，可以配置 `projectData.authority` 的 `url` 和 `token`，在持有台账的后端上备份和恢复。

下面的命令只备份项目台账。进入已构建的 Formicand 源码目录，使用与目标后端相同的启动配置。先运行 `npm run data -- paths` 核对配置和目录，再选择一个尚未使用的备份文件名。

```sh
npm run data -- backup --to ~/backups/project-data.json
```

**恢复将用快照覆盖目标台账中所有项目的相关记录，之后新增或修改的记录会丢失。** 先核对快照和数据库结构版本，停止向该库写入的所有后端，把当前状态另存一份。确认要整体恢复时再执行下面的命令。

```sh
npm run data -- restore --from ~/backups/project-data.json
```

**从 PostgreSQL 换到 SQLite。** 0.2.0 起不再支持 PostgreSQL。配置里仍指定它时后端不会启动，原数据库不会改动。

1. 保持原来的配置，在 0.1.0 的源码目录运行上面的备份命令。桌面版的配置文件是 `~/.formicand/model-config.json`，备份和恢复前都要先用环境变量 `FORMICAND_CONFIG` 指定它。输出里的 `engine` 是 `postgres` 才说明备份对了库。
2. 从配置文件的 `projectData` 里删掉 `engine` 和 `postgres`。用环境变量指定的，去掉 `FORMICAND_PROJECT_DATA_ENGINE` 和 `FORMICAND_PROJECT_DATA_URL`。
3. 在 0.2.0 的源码目录运行上面的恢复命令，再启动 Formicand，核对项目和需求。确认无误前保留原数据库。

</details>

## 内置能力

Maestro 可以读写文件、执行命令、查看和裁剪图片、检索历史会话、使用用户与项目记忆，并按需加载扩展工具。工作区内的子 Agent 在独立进程中执行任务，可向 Maestro 提问或与同伴沟通。

### 浏览器

- **隔离浏览器**。Formicand 和 Queen 都随包提供 Chromium，使用独立的临时会话，不读取个人浏览器的登录状态。在嵌入页面中点击后，如果无法核实点击位置，Agent 会先重新查看这一页，再决定下一步。
- **已登录网页**可在 macOS 或 Windows 的 Chrome、Edge 中安装 [Formicand 扩展](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif)。切换到商店版前，先停用手动加载的旧版。普通操作在独立标签组的后台副本中进行，沿用当前登录状态。发送、删除等操作会真实生效。要中止操作，请在 Formicand 中停止任务。
- **在浏览器里对话**。用[浏览器侧栏](#浏览器侧栏)选择多个网页、追问和定位引文，也可回到桌面端继续同一条会话。

<details>
<summary>读取当前页、查找记录和连续操作</summary>

- **读取当前页**时，支持原页读取的扩展可以直接读取主文档当前可见的正文、选区或你点名的普通草稿字段。连接后无需逐个标签页确认。原页保持只读，未保存的内容不会同步到按网址打开的副本。读取结果可能进入模型请求和会话记录，详见[扩展隐私政策](browser-extension-privacy.md#简体中文)。
- **查找工作页上的记录**时，支持区域查询的扩展可以按行标题或指定列查找，例如按「订单号」查找 `00120`，再只读选中行的正文和控件。列表和详情可以分别翻页。虚拟列表只覆盖网页已经显示或加载到页面里的记录。
- **连续操作**时，Maestro 可以在一次脚本调用中填写多个字段、按完整名称回读工作页上的普通文本框或单选下拉框，再按完整或部分名称等待目标控件出现。等待控件时，支持变化通知的扩展可在工作页更新后提前复查。局部查询漏掉相邻控件时，脚本会在原范围内补查一次。点击按钮后若页面仍显示旧内容或按钮暂时禁用，脚本可再读一次页面，不会重复点击。

</details>

### 操作本机窗口

- **macOS 14+** 在「设置 → 工具 → 内置工具 → 窗口访问」开启屏幕录制与辅助功能。macOS 15.2+ 选窗后可见实时预览和 Agent 指针。
- **Windows 10（build 19041+）或 11 x64** 在安装版中可操作所选窗口，查看状态悬浮框和虚拟光标。部分不接受后台输入的窗口会切到前台。
- **Linux** 桌面端可用隔离浏览器。Queen 的窗口操作需要图形会话和[额外组件](#用命令安装-queen)。

纯文本模型可以按控件名称读取和操作窗口与网页。依赖截图或坐标的操作需要支持图像的模型。

同一时间只有一个任务能控制桌面。终端、密码管理器、钥匙串、系统授权弹窗和 Formicand 自身等受保护窗口会返回 `window_blocked`。窗口限制只约束界面操作。任务中断后，对已发出的操作先核对实际结果，再决定是否继续。

详细参数、QuickJS 脚本和恢复规则见[内置能力手册（英文）](en/README.md#built-in-capabilities)和 [computer-use 技能](../.pi/skills/computer-use/SKILL.md)。

## 隐私

Formicand 不收集遥测数据。除以下情况外，只有使用者或负责安装、运行程序的人明确要求时，程序才会向其他联网系统发送信息。

- 你配置的模型服务会收到处理任务所需的对话、附件或工具结果。搜索、网页访问和链接预览会请求搜索服务或目标网站，包括页面标题和站点图标。
- 连接远程 Queen 时，消息和所选附件会传到 Queen 主机。切换到另一台电脑的项目后，消息和上传的附件会传到那台电脑。浏览器扩展的数据使用见[隐私政策](browser-extension-privacy.md)。
- 安装版从 GitHub Releases 检查和下载更新。后端每天最多从 [models.dev](https://models.dev) 刷新一次模型资料。
- Linux 版 Electron 的拼写检查会从 Google 下载词典。Windows 和 macOS 使用系统拼写检查。
