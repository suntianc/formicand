# Formicand 开发入口

中文 | [English](AGENTS.en.md)

本指南供开发者和编码 Agent 使用。安装见[产品说明](README.zh-CN.md)，用法见[使用手册](docs/guide.md)。产品内 Agent 的提示词和技能在 `.pi/` 中维护。

## 开始一项修改

开发环境使用 Node.js 22.19.0 或更高版本，用 `npm ci` 安装依赖。

1. 从[仓库地图](#仓库地图)找到负责该功能的模块，沿[代码地图](docs/development.md#代码地图)核对实现、调用方和测试。
2. 阅读目标目录的 `AGENTS.md`，跨目录修改时阅读各方指引。按工具、路径和接口查阅[坑点索引](docs/pitfalls/README.md)，确认是否需要[独立审查](#独立审查)。
3. 根据代码、测试和[架构](docs/development.md#架构)确认当前行为与验收范围。先复现问题，再按[代码规则](#代码规则)修改。涉及 Pi 或界面时，分别核对[依赖边界](#pi-依赖边界)和[界面设计](#界面设计)。
4. 按[本地验证与交付](#本地验证与交付)整理文档、运行检查、报告结果并完成合入后的清理。

跨平台改动按[分工与交接](docs/development.md#跨平台改动的分工与交接)确定共享实现、目标机验证和交接提交。

## 仓库地图

| 目录                                            | 职责                                       | 约束入口                                 |
| ----------------------------------------------- | ------------------------------------------ | ---------------------------------------- |
| `src/cli/`、`src/server-edition/`               | 后端和服务器版 `formicand` 命令入口        | [代码地图](docs/development.md#代码地图) |
| `src/dashboard/`                                | 本地 HTTP/SSE、服务装配和 Run 编排         | [服务指引](src/dashboard/AGENTS.md)      |
| `src/runtime/`                                  | Task/Run、调度、恢复、模型与 Pi 会话       | [运行时指引](src/runtime/AGENTS.md)      |
| `src/gui/`、`src/security/`                     | 原生小程序与执行权限                       | [窗口访问](docs/guide.md#操作本机窗口)   |
| `src/kit/`                                      | 两个应用共用的能力包，不导入应用代码       | [代码地图](docs/development.md#代码地图) |
| `agent/`                                        | personal Agent 独立应用，只导入 `src/kit/` | [代码地图](docs/development.md#代码地图) |
| `src/domain/`、`src/storage/`、`src/workspace/` | 领域类型、事件、工作区与产出物             | [数据布局](docs/development.md#数据布局) |
| `.pi/`                                          | 产品运行时的 Pi 装配、领域工具和技能       | [Pi 指引](.pi/AGENTS.md)                 |
| `web/`                                          | 桌面渲染器的界面与控制器                   | [前端指引](web/AGENTS.md)                |
| `desktop/`                                      | Electron 窗口、可信 IPC、本地后端生命周期  | [桌面指引](desktop/AGENTS.md)            |
| `test/`、`e2e/`                                 | Node 回归与浏览器/原生验收                 | [测试指引](test/AGENTS.md)               |
| `docs/`                                         | 用户指南、开发约定和接口参考               | [文档指引](docs/AGENTS.md)               |
| `scripts/`、`.github/`                          | 构建、验证、打包、CI                       | [开发指南](docs/development.md)          |

## 代码规则

### 模块职责

- 在现有服务、控制器或 `.pi/runtime/tools/` 中扩展功能。`web/app.js`、Coordinator 和 Pi 扩展入口负责装配，避免在入口堆积业务分支。
- 桌面渲染器通过 HTTP/SSE 访问本机后端。共享业务模块不能导入 CLI 入口，运行时层不能反向导入 Dashboard。ESLint 检查这些依赖方向。
- 路由只负责校验、调用服务和映射响应。进程交给 Run/ProcessHost 管理。导入服务模块时不得监听端口、安装信号处理器或发出模型请求。

### 类型、错误与兼容性

- TypeScript 使用 strict 和 ESM。本地 TS 导入保留 `.js` 后缀，桌面宿主保留 `.cjs`。在入口校验外部 JSON、文件、工具参数和 HTTP/IPC 输入。错误信息要能定位问题，且不泄露密钥。
- 处理或向上传递错误。捕获异常时，只有预期错误（如文件不存在）才按数据缺失或损坏处理，其他错误继续抛出。没有调用方接收错误的后台任务要记录日志。
- 直接使用类型已保证的值。ESLint 检查丢弃错误、多余条件和类型断言。`eslint-suppressions.json` 保持为空。确需例外时，在对应位置写 `// eslint-disable-next-line <rule> -- <依据>`。构建前置条件和检查范围见 [Lint 规则](docs/development.md#lint-规则)。
- 改动持久格式、事件、HTTP 或 IPC 时，同步检查生产者和消费者。保留旧字段含义，破坏兼容时写明迁移和恢复策略。

### 文件与数据

- 根目录保留公共入口、许可、示例配置和工具配置。技术文档放在 `docs/`，构建与启动脚本放在 `scripts/`。不要提交生成产物或绑定本机的配置。
- 只格式化本次改动，不顺带重排旧文件、升级依赖或移动无关模块。不要通过修改 Pi 的 `node_modules` 或生成文件修复产品问题。第三方改动记录来源、版本和差异。
- `config.json`、`.formicand/`、`.tmp/`、`applications/`、`workspace/`、`task-*/`、supervisor 锁和用户数据均排除在源码和发布包之外。禁止读取真实密钥、删除运行数据或清理用户任务。测试使用独立临时目录和本地假模型服务。

## Pi 依赖边界

只有持有 Pi 进程的模块可以在运行时导入 `@earendil-works/pi-*`，其余模块只能用 `import type`。允许范围由 [ESLint](eslint.config.mjs) 的 `formicand/pi-import-boundary` 定义，[依赖边界测试](test/architecture-boundaries.test.js)核对中英文清单。

- **扩展与启动器**分别位于 `.pi/` 和 `scripts/`。
- **模型配置**包括 `src/kit/model/connection-test.ts`、`src/kit/model/model-cache.ts`、`src/kit/model/model-levels.ts`、`src/kit/model/model-profile.ts`、`src/kit/model/model-provider.ts`、`src/runtime/main-request-retry.ts`、`src/runtime/model-request-recording.ts`、`src/runtime/role-completion.ts`。只有这些模块可以导入 Pi 包内部深路径，如 `@earendil-works/pi-ai/api/...`。
- **Maestro 会话读写**由 `src/runtime/conversation-fork.ts` 和 `src/runtime/main-message-edit.ts` 负责。Maestro 未运行时，后端可为编辑重发、分叉和离线换窗改写会话。
- **两个应用的 Pi 扩展**共用 `src/kit/session/context-windows.ts` 和 `src/kit/shell-tools.ts`，负责换窗交接、清理旧工具结果、归档大结果和按本机环境选择命令工具。

## 界面设计

### 布局与操作

- 用层级、间距和主操作引导用户。初次使用的人应能看出下一步点哪里、会发生什么。
- 省去口号、教学段落和重复的标签或说明。调整现有界面时，先删去冗余文案，再改进布局和按钮措辞。必要的补充信息优先放在信息图标的提示框中。
- 保留表单标签和读屏所需的可访问名称。删除、支付、提交永久性变更等危险或不可逆操作，必须清楚提示后果。
- 动效、图标和列表优先保证流畅度，在此基础上打磨细节。具体要求见[前端指引](web/AGENTS.md#性能与动效)。

### 通用图标

通用界面图标必须选自 [Formicand 自绘图标库](design/exports/formicand-icons/index.html)。

1. 缺图时，先用库中语义最接近的图标代替，不临时另画或引入第三方图标。
2. 在需求台账的开发记录中用「待补图标」登记所需含义、使用位置和代用图标名。没有关联台账时，在引用处用注释写明同一标记和上述信息。
3. 图库补齐后，替换代用图标，更新记录或移除注释。

## 独立审查

改动命中下表任一路径时，必须由独立 Reviewer 审查，Maestro 自查不足以合入。程序读取开发开始时的规则。每行写一个文件或目录，`*` 只在单个路径段内匹配。

| 路径                                   | 原因                         |
| -------------------------------------- | ---------------------------- |
| `src/storage`                          | 持久格式与迁移               |
| `src/workspace/*-repository.ts`        | 项目数据的读写               |
| `src/dashboard/*-routes.ts`            | HTTP 接口                    |
| `desktop`                              | 桌面宿主、IPC 与后端生命周期 |
| `src/security`                         | 执行权限与宿主凭据           |
| `src/kit/computer/window-blocklist.ts` | 窗口禁止名单                 |

## 本地验证与交付

### 更新文档

每次功能开发完成后，都要在同一变更中按[文档约定](docs/development.md#文档约定)更新并整理对应文档。

- 对照最终实现补齐说明和示例，删除过时内容，修正失效链接。重复说明合并到一处，其他地方链接过去。新增、移动或删除文档时，同步更新[文档登记表](#文档)。
- 涉及用户操作时，同步更新中英文[使用手册](docs/guide.md)和产品说明技能 [formicand-docs](.pi/skills/formicand-docs/SKILL.md)。功能、命令、配置、路径或接口有变动时，同步更新[代码地图](docs/development.md#代码地图)。
- 未完成的范围和下一步记在需求台账的开发记录里，不写进仓库文档。

### 按改动范围验证

| 改动范围                   | 执行方式                                       | 检查内容                                                  |
| -------------------------- | ---------------------------------------------- | --------------------------------------------------------- |
| 仅文档                     | `npm run check:docs` 和 `npm run format:check` | 文档链接、标题锚点和格式                                  |
| 行为改动                   | 先跑相关行为测试，再跑 `npm run verify`        | 运行时与 Web 资源构建、源码卫生、静态检查、发布执行器自测 |
| 影响范围广的修改或发布验收 | `npm run verify:full`                          | 完整构建、发布执行器自测、全量确定性 Node 回归            |

按名称筛选测试文件可用 `npm run test:unit -- --match model`。`npm run check:source` 检查源码中是否混入私有配置、凭据、个人路径、生成文档或废弃文档。完整命令和测试分层见[本地测试指南](docs/testing.md)。

涉及真实生命周期时，不能只用模拟断言验收。浏览器、原生、真实模型和干净安装分别记录结果。

### 提交与合入

- 提交说明写清问题和结果、涉及的模块与接口、实际执行的检查命令、失败项、跳过项和尚未验证的范围。
- **合入后清理。** 任务完成、验收通过并合入 `main` 后，自动删除为本次任务创建的 worktree，再删除对应的本地分支，无需另行确认。若该 worktree 有未提交的改动，或该分支仍有未合入 `main` 的提交，保留两者并说明原因。

### 持续集成与发布

- **日常检查。** PR 和推送到 `main` 时运行桌面纯策略单测和轻量静态检查 `npm run check:ci`。桌面相关路径另触发三平台目录包冒烟，也可定时或手动运行。完整回归按改动范围在本地执行。
- **出草稿前。** 逐条核对上一公开版本到本次候选的提交，更新并提交随安装包发布的 `formicand-docs`。Maestro 据此回答使用问题。按最终实现更新 `references/` 中的功能、入口、按钮、命令和设置，删除已下线内容。新增主题时同步更新 `SKILL.md` 的描述和查询表。
- **草稿不打标签。** 准备、重出或验收草稿时，不要创建或推送版本标签（如 `v0.2.0`）。草稿只记录提交号，确认公开时由 GitHub 创建标签。Windows 和 Linux 的自动更新读取 GitHub 的版本订阅列表，没有公开版本的空标签也会列在其中，排在最前时用户检查更新会报错。
- **发布验收。** 第三方许可清单、分发渠道、签名与公证、干净机器安装、实际模型连接和发布确认分别留证。未完成的检查不能写成通过。
- **版本要求。** 1.0.0 起的正式版须通过对应 P0 检查。1.0 之前的公开 beta 按[贡献约定](CONTRIBUTING.md)声明支持范围、自签名及未公证情况和待验收项。

本项目自有代码采用 MIT，第三方例外见[许可证说明](THIRD_PARTY_NOTICES.md)。完整流程见[打包和发布](docs/development.md#打包和发布)。

## 文档

程序按第一个匹配的路径确定文档类型和[所属领域](GLOSSARY.md#文档领域)。逐项列出路径，不设兜底行。新文档未登记时，程序会阻止冻结终审候选。根目录的 `AGENTS.md`、`CLAUDE.md` 和 `docs/pitfalls/` 下的文档默认已登记。

根目录的 [README.zh-CN.md](README.zh-CN.md) 和 [README.md](README.md) 是同一份产品说明的中英文版本，只写产品概览、安装和第一次使用。详细用法写在[使用手册](docs/guide.md)和[英文手册](docs/en/guide.md)。修改时保持中英文同步。[docs/en/README.md](docs/en/README.md) 是英文文档入口。

| 路径                                | 类型         | 领域         |
| ----------------------------------- | ------------ | ------------ |
| `.pi`                               | instructions | Pi           |
| `agent/brain/system-prompt.md`      | instructions | Queen        |
| `src/runtime`                       | instructions | 运行时       |
| `src/dashboard`                     | instructions | 后端         |
| `web`                               | instructions | 前端         |
| `desktop`                           | instructions | 桌面         |
| `test`                              | instructions | 测试         |
| `docs/AGENTS.md`                    | instructions | 文档         |
| `AGENTS.en.md`                      | instructions | global       |
| `docs/adr`                          | adr          | global       |
| `docs/adr-history.md`               | history      | global       |
| `docs/releases`                     | product      | 发布说明     |
| `docs/pitfalls`                     | pitfalls     | global       |
| `docs/development.md`               | standards    | 开发         |
| `docs/testing.md`                   | standards    | 测试         |
| `CONTRIBUTING.md`                   | standards    | 贡献规范     |
| `CONTRIBUTING.en.md`                | standards    | 英文贡献规范 |
| `GLOSSARY.md`                       | glossary     | global       |
| `README.zh-CN.md`                   | product      | 产品说明     |
| `README.md`                         | product      | 英文产品说明 |
| `THIRD_PARTY_NOTICES.md`            | product      | global       |
| `docs/en/README.md`                 | product      | 英文文档     |
| `docs/guide.md`                     | product      | 使用手册     |
| `docs/en/guide.md`                  | product      | 英文使用手册 |
| `docs/README.md`                    | product      | 文档         |
| `docs/browser-extension-privacy.md` | product      | 浏览器扩展   |
| `docs/hero/README.md`               | product      | 界面         |
| `scripts/eval/README.md`            | product      | 测评         |
| `scripts/eval/repo/README.md`       | product      | 测评示例     |
| `.github/pull_request_template.md`  | product      | 审查模板     |
| `.github/RELEASE_TEMPLATE.md`       | product      | 发布模板     |
