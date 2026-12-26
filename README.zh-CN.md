<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/hero-dark.webp">
    <img src="docs/assets/motion/hero-light.webp" width="100%" alt="Formicand · Intelligence in concert. 金属环先是一整圈，再分成三段，最后围住橙色的 Queen。">
  </picture>
</p>

<h1 align="center">跨电脑 AI 工作台</h1>

<p align="center">
  自选模型，和 Maestro 一起写代码。让 Queen 把活派到你的任意一台电脑。<br>
  <sub>MIT 开源 · 数据存在自己的电脑上 · 不收集遥测</sub>
</p>

<p align="center">
  <a href="https://github.com/suntianc/formicand/releases">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/download-zh-dark.webp">
      <img src="docs/assets/readme/download-zh-light.webp" width="288" alt="下载 Formicand，支持 macOS、Windows 和 Linux">
    </picture>
  </a>
</p>

<p align="center">
  <a href="#上手">上手</a> ·
  <a href="#为什么选-formicand">同类对比</a> ·
  <a href="#让-queen-派活给任意一台电脑">Queen</a> ·
  <a href="#在浏览器里提问点编号就回到原文">浏览器扩展</a> ·
  <a href="#字体和图标也是自家的">字体和图标</a> ·
  <a href="docs/guide.md">使用手册</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <img src="docs/assets/motion/themes-zh.webp" width="100%" alt="同一个工作台窗口依次换上浅色、Ecosia、Yuna 和深色四套主题。Maestro 正在说明离线搜索的结果，右侧是需求进度、完成标准和改动。">
</p>

<p align="center"><sub>四套主题，换起来从左上角铺开。图中的项目和数据均为示例。</sub></p>

## 说一句话，一直做到合入

Maestro 记下完成标准，自己动手，也会把活分给 Executor。重要的改动由只读的 Reviewer 独立核对，通过了才合入。[从试改到交付](docs/guide.md#从试改到交付)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/build-zh-dark.webp">
    <img src="docs/assets/motion/build-zh-light.webp" width="100%" alt="在输入框写下需求，两个 Executor 沿各自的分支提交改动，Reviewer 逐条核对完成标准，全部通过后合入 main。">
  </picture>
</p>

## 让 Queen 派活给任意一台电脑

Queen 常驻在一台电脑上，记得你说过的话。告诉她哪个项目、要做什么，那台电脑就会开工。遇到问题来问你，做完来汇报。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/queen-zh-dark.webp">
    <img src="docs/assets/motion/queen-zh-light.webp" width="100%" alt="把离线搜索交给 Queen，她派到 MacBook Pro。工作站问海报用竖版还是横版，选好后继续。MacBook Pro 做完，等你决定合入。">
  </picture>
</p>

[安装和接入 Queen](docs/guide.md#安装-queen) · [派活和切换电脑](docs/guide.md#派活和切换电脑) · [装到没有桌面的服务器](docs/guide.md#安装到没有桌面的服务器)

## 回答可以动手调

图表、滑块和数字连在一起。拖一下，结论跟着变，不用再问一遍。[Queen 的交互回复](docs/guide.md#formicand-queen)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/reply-zh-dark.webp">
    <img src="docs/assets/motion/reply-zh-light.webp" width="100%" alt="拖动滑块调整预警阈值，图上的虚线、阈值数字和“从多少个地点起超时”一起变化。">
  </picture>
</p>

## 在浏览器里提问，点编号就回到原文

给 Chrome 或 Edge 装上 [Formicand 扩展](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif)，在侧栏里同时问几个网页。点回答里的编号，原网页上的那句话会标出来。[浏览器侧栏](docs/guide.md#浏览器侧栏)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/browser-zh-dark.webp">
    <img src="docs/assets/motion/browser-zh-light.webp" width="100%" alt="点扩展图标打开侧栏，选中两篇徒步攻略提问。点回答里的编号 1 和 2，分别回到两个网页，对应的句子被标黄。">
  </picture>
</p>

## 每个角色，用你想用的模型

预置 30 个模型供应商，包括本机的 Ollama 和 LM Studio。Executor 和 Reviewer 还可以直接用电脑上登录好的 Claude、Codex 或 Antigravity，走原来的订阅额度。[模型与角色](docs/guide.md#模型与角色)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/models-dark.webp">
    <img src="docs/assets/motion/models-light.webp" width="100%" alt="Maestro、Executor 和 Reviewer 各自换上不同的模型，下方滚过各家模型服务的标志。">
  </picture>
</p>

## 字体和图标，也是自家的

[Formicand Fonts](https://github.com/suntianc/formicand-fonts) 在 Inter、Iosevka 和 Noto Sans CJK 的基础上，为中英文混排重新调过，分界面、正文和代码三款。代码里一个汉字正好占两格，表格对得齐。`0` 和 `O`、`1` 和 `l` 一眼能分清。字体开源，可以单独下载。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/fonts-dark.webp">
    <img src="docs/assets/motion/fonts-light.webp" width="100%" alt="大字依次展示永、g、字、0O 和 1l。右侧是 Sans、Text、Mono 三款字体的中英混排，等宽字体的每个汉字占两格。">
  </picture>
</p>

150 个界面图标和 64 种文件图标都是自己画的。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/motion/icons-dark.webp">
    <img src="docs/assets/motion/icons-light.webp" width="100%" alt="一整面自绘图标，波浪从左扫过，部分图标翻面变成彩色的文件类型图标，再翻回来。">
  </picture>
</p>

## 还有这些小地方

- **小蚂蚁润色。** 输入框右上角探头的小蚂蚁会帮你把草稿写清楚，不满意可以撤销。
- **边看边聊。** 报告、PDF、Word、表格和代码在右侧打开。点回答里 `search.ts` 旁的行号，直接跳到那一行。[文件预览](docs/guide.md#文件预览)
- **操作桌面应用。** 在 macOS 和 Windows 上，Maestro 能在你选的窗口里点击和输入，碰不到终端和密码管理器。[操作本机窗口](docs/guide.md#操作本机窗口)
- **聊再久也接得上。** 模型装不下时自动总结换窗，原来的工具输出还能翻回来查。
- **联网不用先注册。** 默认同时查几家不用密钥的搜索服务，结果合并去重。
- **所有电脑一眼看全。** 「观测」汇总每台在线电脑的进度，哪件事在等你回答，点一下就到。[跨电脑查看进度](docs/guide.md#跨电脑查看进度)

## 为什么选 Formicand

写代码要装编程 Agent，比如 [Codex](https://github.com/openai/codex)、[Claude Code](https://github.com/anthropics/claude-code)、[Grok Build](https://github.com/xai-org/grok-build)、[Antigravity](https://antigravity.google)、[Pi](https://github.com/earendil-works/pi)。同时管几个 Agent，要装 [Orca](https://github.com/stablyai/orca)、[Paseo](https://github.com/getpaseo/paseo)、[T3 Code](https://github.com/pingdotgg/t3code) 这样的工作台。想要常驻助手，还得开通 [dots](https://openai.com/index/introducing-dots/)、[Grok Bot](https://docs.grok.com/grok-bot/overview)、[Muse](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)。

**Formicand 把三样放进一个应用，模型和电脑都由你选。**

|      | Formicand                          | 编程 Agent           | Agent 工作台     | 常驻助手       |
| ---- | ---------------------------------- | -------------------- | ---------------- | -------------- |
| 模型 | **30 个供应商，每个角色单独选**    | 多以自家模型为主     | 看装了哪家       | 由厂商决定     |
| 订阅 | **可以让 Claude 写、Codex 审**     | 多数只用自家的       | 可以用多家的     | 只用自家的     |
| 审查 | **重要改动没过独立审查，合不进去** | 多数能审，合不合你定 | 你看差异来定     | 做完交给你看   |
| 助手 | **Queen 常驻，给各台电脑派活**     | 不是重点             | Orca 有 Bots     | 有             |
| 位置 | **你自己的电脑或服务器**           | 你的电脑，部分有云端 | 你的电脑或服务器 | 厂商的云端电脑 |
| 开源 | **MIT**                            | 部分开源             | 开源             | 不开源         |

<sub>按各产品 2026 年 12 月的公开资料整理，有错欢迎[告诉我们](https://github.com/suntianc/formicand/issues/new/choose)。Formicand 目前还没有手机应用和定时任务。</sub>

## 上手

### 安装

从 [GitHub Releases](https://github.com/suntianc/formicand/releases) 下载安装包。**只在本机做项目，装 Formicand 就够了。**

| 平台                      | 安装方式                                        |
| ------------------------- | ----------------------------------------------- |
| macOS 14+ · Apple Silicon | 打开 DMG，把 `Formicand.app` 拖入「应用程序」。 |
| Windows 10 / 11 · x64     | 下载 `Formicand-<版本>-win-x64.exe` 并运行。    |
| Linux · x64（实验版）     | 将 AppImage 放在可写目录，添加执行权限后打开。  |

<details>
<summary>首次打开遇到系统提示</summary>

- **macOS** 测试版用项目自己的发版证书签名，未经 Apple 公证。若系统拦截，核对下载来源和应用名后，按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 到「系统设置 → 隐私与安全性」查看打开选项。
- **Windows** 测试版未签名，SmartScreen 可能显示“未知发布者”。先核对下载来源和发布页的校验值。主窗口点 `×` 会收进系统托盘，单击图标恢复，右键可退出。

</details>

### 第一次使用

1. **连接模型。** 打开 **设置 → 模型**，选供应商并填写 API Key，选一个支持流式响应和工具调用的模型。点「检查」会实际调用一次模型，看到「通过，工具调用可用」就能开始。[详细步骤](docs/guide.md#连接模型)
2. **添加项目。** 点侧栏「项目」旁的 `+`，选本地文件夹或克隆 Git 仓库。项目自带的 Agent 和技能可能运行脚本，了解来源后再信任。
3. **新建会话。** 点项目名旁的 `+`，把下面这句话发给 Maestro。

> 看看这个项目的根目录，列出入口文件和启动命令，告诉我判断依据。只读，不要修改文件。

## 使用手册

- **日常使用**　[从试改到交付](docs/guide.md#从试改到交付) · [文件预览](docs/guide.md#文件预览) · [浏览器侧栏](docs/guide.md#浏览器侧栏) · [四个角色](docs/guide.md#四个角色)
- **设置**　[模型与角色](docs/guide.md#模型与角色) · [操作本机窗口](docs/guide.md#操作本机窗口) · [配置文件和环境变量](docs/guide.md#配置)
- **数据**　[更新](docs/guide.md#更新) · [备份](docs/guide.md#数据与备份) · [隐私](docs/guide.md#隐私)

不熟悉某个操作时，也可以直接问 Maestro “在 Formicand 里怎么查看改动？” 遇到问题请[反馈](https://github.com/suntianc/formicand/issues/new/choose)。

## 开发

需要 Node.js 22.19.0 或以上版本、npm 和 Git。

```sh
git clone https://github.com/suntianc/formicand.git
cd formicand
npm ci
npm run desktop
```

[开发入口](AGENTS.md) · [架构](docs/development.md#架构) · [测试](docs/testing.md) · [打包和发布](docs/development.md#打包和发布)

## 参与贡献

欢迎报告问题、提建议，也欢迎改代码和文档。

- **报告问题或提建议。** [新建 issue](https://github.com/suntianc/formicand/issues/new/choose)，按模板填写。贴日志前，先去掉密钥和个人信息。
- **小改动。** 修错别字、补文档或修一个明确的问题，直接提 PR。
- **大改动。** 新功能，或会影响接口和已有数据的改动，先开 issue 商量好做法再动手。

提交代码分四步：

1. Fork 仓库，从 `main` 建一个 `feat/` 或 `fix/` 开头的分支。
2. 在[代码地图](docs/development.md#代码地图)里找到要改的模块。改好后补上测试，并更新相关文档。
3. 运行 `npm run verify` 和[相关测试](docs/testing.md)。
4. 向 `main` 提 PR，按模板写清改了什么、跑过哪些检查、还有什么没验证。一个 PR 只做一件事。

代码规则和审查要求见[贡献约定](CONTRIBUTING.md)。提交的代码按 [MIT 许可](LICENSE)发布。

## 代码签名说明（Code signing policy）

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

Windows 签名流程覆盖安装程序和 `Formicand.exe`，当前未签名的测试包会在发布页标明。macOS 发布版使用项目自己的证书。[GitHub Actions](.github/workflows/release-mac.yml) 从仓库源码构建安装包。

[suntianc](https://github.com/suntianc) 担任提交者、审查者和签名批准人。仓库改动（包括构建脚本和工作流）由提交者完成或审查。签名前，批准人核对构建产物与对应标签的源码。

Formicand 不收集遥测数据。除[隐私说明](docs/guide.md#隐私)列出的情况外，只有使用者或负责安装、运行程序的人明确要求时，程序才会向其他联网系统发送信息。

## 致谢与许可

感谢这些开源项目：

- **Agent**　[Pi](https://github.com/earendil-works/pi)
- **浏览器和桌面操作**　[Playwright](https://github.com/microsoft/playwright) · [Cua Driver](https://github.com/trycua/cua)
- **交互图表**　[Vega](https://github.com/vega/vega) · [Vega-Lite](https://github.com/vega/vega-lite)
- **字体**　[Inter](https://github.com/rsms/inter) · [Iosevka](https://github.com/be5invis/Iosevka) · [Noto Sans CJK](https://github.com/notofonts/noto-cjk)
- **模型资料和标志**　[models.dev](https://models.dev) · [Lobe Icons](https://github.com/lobehub/lobe-icons)

Formicand 采用 [MIT 许可](LICENSE)。第三方组件的许可和例外见[第三方软件说明](THIRD_PARTY_NOTICES.md)。
