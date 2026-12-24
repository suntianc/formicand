<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.webp">
    <img src="docs/assets/readme-hero-light.webp" width="100%" alt="Formicand · Intelligence in concert.">
  </picture>
</p>

<h1 align="center">跨电脑 AI 工作台</h1>

<p align="center">
  自选模型，和 Maestro 一起写代码。<br>
  让 Queen <a href="docs/guide.md#派活和切换电脑">分派任务</a>，随时<a href="docs/guide.md#跨电脑查看进度">查看进度</a>。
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
  <a href="#formicand-queen">Queen</a> ·
  <a href="docs/guide.md">使用手册</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/workspace-zh-dark.webp">
    <img src="docs/assets/screenshots/workspace-zh-light.webp" width="100%" alt="在 MacBook Pro 的 Atlas 项目中，Maestro 展示离线搜索的实现。右侧列出独立审查进度、完成标准、文件差异和性能报告。">
  </picture>
</p>

<p align="center"><sub>截图中的项目和测量数据均为示例。</sub></p>

<p align="center">
  <a href="docs/guide.md#从试改到交付"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-delivery-zh-dark.webp"><img src="docs/assets/readme/card-delivery-zh-light.webp" width="408" alt="从试改到交付。同一条会话里试改、看差异、做审查，满意再合入。"></picture></a>
  <a href="docs/guide.md#文件预览"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-files-zh-dark.webp"><img src="docs/assets/readme/card-files-zh-light.webp" width="408" alt="边看文件边聊。报告、文档和代码在右侧打开，左边接着追问。"></picture></a>
  <a href="docs/guide.md#派活和切换电脑"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-computers-zh-dark.webp"><img src="docs/assets/readme/card-computers-zh-light.webp" width="408" alt="跨电脑派活。让 Queen 把任务交给另一台电脑，也可以自己切过去。"></picture></a>
  <a href="docs/guide.md#浏览器侧栏"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-browser-zh-dark.webp"><img src="docs/assets/readme/card-browser-zh-light.webp" width="408" alt="在浏览器里提问。选几个网页一起问，点引用编号就能核对原文。"></picture></a>
</p>

## 上手

### 安装

从 [GitHub Releases](https://github.com/suntianc/formicand/releases) 下载安装包。**只在本机做项目，装 Formicand 就够了。**

| 平台                      | 安装方式                                           |
| ------------------------- | -------------------------------------------------- |
| macOS 14+ · Apple Silicon | 打开 DMG，把 `Formicand.app` 拖入「应用程序」。    |
| Windows 10 / 11 · x64     | 运行文件名以 `-win-x64-setup.exe` 结尾的安装程序。 |
| Linux · x64（实验版）     | 将 AppImage 放在可写目录，添加执行权限后打开。     |

<details>
<summary>首次打开遇到系统提示</summary>

- **macOS** 测试版用项目自己的发版证书签名，未经 Apple 公证。若系统拦截，核对下载来源和应用名后，按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 到「系统设置 → 隐私与安全性」查看打开选项。
- **Windows** 测试版未签名，SmartScreen 可能显示“未知发布者”。先核对下载来源和发布页的校验值。主窗口点 `×` 会收进系统托盘，单击图标恢复，右键可退出。

</details>

### 第一次使用

1. **连接模型。** 打开 **设置 → 模型 → 添加供应商**，填写 API Key，选一个支持流式响应和工具调用的模型。点「检查」会实际调用一次模型，看到「连接通过 · 工具调用可用」就能开始。[详细步骤](docs/guide.md#连接模型)
2. **添加项目。** 点侧栏「项目」旁的 `+`，选本地文件夹或克隆 Git 仓库。项目自带的 Agent 和技能可能运行脚本，了解来源后再信任。
3. **新建会话。** 点项目名旁的 `+`，把下面这句话发给 Maestro。

> 看看这个项目的根目录，列出入口文件和启动命令，告诉我判断依据。只读，不要修改文件。

## Formicand Queen

Queen 是常驻在一台电脑上的个人助手。把几台电脑接入同一个 Queen，在哪台上都能接着同一段对话，也能让她把任务派给另一台电脑。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queen-zh-dark.webp">
    <img src="docs/assets/screenshots/queen-zh-light.webp" width="100%" alt="Queen 用两条曲线对比 Atlas 的搜索延迟。下方的滑块调节预警线，右侧的动态列出两台电脑上的任务和待回答的问题。">
  </picture>
</p>

[安装和接入 Queen](docs/guide.md#安装-queen) · [派活和切换电脑](docs/guide.md#派活和切换电脑) · [安装到没有桌面的服务器](docs/guide.md#安装到没有桌面的服务器)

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

[开发入口](AGENTS.md) · [架构](docs/development.md#架构) · [测试](docs/testing.md) · [打包和发布](docs/development.md#打包和发布) · [参与贡献](CONTRIBUTING.md)

## 代码签名说明（Code signing policy）

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

Windows 签名流程覆盖安装程序和 `Formicand.exe`，当前未签名的测试包会在发布页标明。macOS 发布版使用项目自己的证书。[GitHub Actions](.github/workflows/release-mac.yml) 从仓库源码构建安装包。

[suntianc](https://github.com/suntianc) 担任提交者、审查者和签名批准人。仓库改动（包括构建脚本和工作流）由提交者完成或审查。签名前，批准人核对构建产物与对应标签的源码。

Formicand 不收集遥测数据。除[隐私说明](docs/guide.md#隐私)列出的情况外，只有使用者或负责安装、运行程序的人明确要求时，程序才会向其他联网系统发送信息。

## 致谢与许可

Formicand 最初基于 [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS) 开发，感谢原项目贡献者。自有代码采用 [MIT 许可](LICENSE)，第三方组件的许可和例外见[第三方软件说明](THIRD_PARTY_NOTICES.md)。
