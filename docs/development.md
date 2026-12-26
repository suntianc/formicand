# 开发

改代码前先读 [AGENTS](../AGENTS.md) 和目标目录的开发指引。下文命令从仓库根目录运行。安装见[产品说明](../README.zh-CN.md)，用法见[使用手册](guide.md)。

- **第一次运行**　[环境](#环境) · [运行和调试](#运行和调试) · [定位故障](#定位故障)
- **找改动位置**　[代码地图](#代码地图) · [各层职责](#各层职责) · [后端接口](#后端接口) · [页面约定](#页面约定)
- **跟踪一次请求**　[进程与生命周期](#进程与生命周期) · [Queen 与执行节点](#queen-与执行节点) · [需求交付流程](#需求交付流程)
- **排查状态和权限**　[数据布局](#数据布局) · [项目数据](#项目数据) · [信任边界](#信任边界) · [跨平台行为](#跨平台行为)
- **交付改动**　[日常修改流程](#日常修改流程) · [检查命令](#检查命令) · [打包和发布](#打包和发布) · [文档约定](#文档约定)

## 环境

使用 Git、Node.js ≥ 22.19.0 和 npm。按 [锁文件](../package-lock.json) 安装依赖。以下示例在 macOS 或 Linux 上用一个空目录隔离开发数据。

```sh
npm ci
FORMICAND_HOME="$(mktemp -d)"
export FORMICAND_HOME
npm run desktop
```

Windows PowerShell 中，在 `npm ci` 和 `npm run desktop` 之间设置 `$env:FORMICAND_HOME = Join-Path $env:TEMP ([guid]::NewGuid().ToString())`。

开发版和安装版默认共用数据目录和单实例锁。要复用刚才的测试数据，在同一终端沿用该变量。若已另设桌面、工作区、配置或凭据路径，先按[数据布局](#数据布局)核对各项实际指向。测试使用临时目录和本地假模型。

- **macOS** 使用 Apple Silicon、macOS 14+ 和 Xcode Command Line Tools。Windows 原生编译要求见[跨平台行为](#跨平台行为)。
- **文档样本** 使用 Python 3.11 和 [测试依赖](../scripts/document-requirements.txt)。用 `FORMICAND_PYTHON` 指向安装了依赖的解释器。运行时需要的媒体工具见[附件读取](#附件读取)。
- **首次运行浏览器测试** 先执行 `npx playwright install chromium`。环境问题按[项目坑点](pitfalls/README.md)排查。

## 运行和调试

| 要做的事                | 入口                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------- |
| 启动开发版              | `npm run desktop` 构建并启动桌面端                                                 |
| 只改渲染器              | `npm run build:web-assets` 后刷新，或另开终端运行 `npm run watch:web-assets`       |
| 编译后端和 Queen 运行时 | `npm run build:runtime`                                                            |
| 重建桌面与原生辅助程序  | `npm run build`，然后重启受影响的进程                                              |
| 单独管理本机后端        | 构建后运行 `node dist/src/cli/backend.js status`，启动和停止分别用 `start`、`stop` |
| 查看命令行用法          | `node dist/src/cli/server.js --help`、`node dist/agent/cli.js --help`              |

单独构建 Queen 的[原生辅助程序](../scripts/build-agent-host.mjs)用 `npm run build:agent-host`。构建产物在 `dist/`、`build/`、`.tmp/` 和 Web 资源的 `generated/` 目录。修改源码后用 [npm 脚本](../package.json)重新生成。

**macOS 调试。** `npm run desktop:install-dev` 安装 `~/Applications/Formicand Dev.app`，读取当前检出的代码。移动仓库后重新安装。验证屏幕录制和辅助功能时从 Finder 或 `npm run desktop` 启动，避免把授权记到终端。固定开发签名用登录钥匙串中的 `Formicand Local` 或 `FORMICAND_DEV_SIGNING_IDENTITY` 指定的证书，见[开发启动器](../scripts/desktop-dev.mjs)。

**更新源码。** 在有上游的分支运行 `node scripts/update-source.mjs . --check` 查看更新。需要更新并重建桌面端时，在干净工作树运行 `node scripts/update-source.mjs . desktop`。安装包升级走[发布与更新](#打包和发布)。

## 代码地图

按要改的行为找入口，沿链接查看调用方、实现和测试。按目录查模块见[各层职责](#各层职责)，按请求路径查服务见[后端接口](#后端接口)。

### 会话、模型与工具

- **消息发出后没进入 Run**　[发送与草稿](../web/assets/controllers/conversation-delivery.js) → [会话路由](../src/dashboard/task-conversation-routes.ts) → [Run 服务](../src/dashboard/run-service.ts) → [运行回归](../test/dashboard-run-service.test.js)。
- **Maestro 读到的指令不对**　[基础提示词](../.pi/prompts/formicand-main.md) → [项目说明](../.pi/runtime/project-instructions.ts) → [会话装配](../.pi/runtime/main-extension.ts) → [真实 Pi 提示词测试](../test/main-system-prompt-pi.test.js)。
- **新增工具或修改可见范围**　[领域工具](../.pi/runtime/tools/) → [工具分组](../.pi/runtime/tools/capabilities.ts) → [按工作保存的选择](../src/runtime/task-tool-selection.ts) → [能力测试](../test/task-capabilities.test.js)。
- **委派、回答或结算**　[协调工具](../.pi/runtime/tools/coordination.ts) → [子代理后端](../src/dashboard/subagent-backend.ts) → [进程结算](../src/runtime/subagent-processes.ts) → [收件箱送达测试](../test/p46-subagent-inbox-delivery.test.js)。
- **换上下文窗口或找回历史**　[交接页](../src/runtime/session-handoff.ts) → [共享换窗逻辑](../src/kit/session/context-windows.ts) → [进度显示](../web/assets/context-window-progress.js) → [换窗回归](../test/context-window-dashboard-pi.test.js)。
- **调整清理或归档时机**　[Maestro 和子角色](../.pi/runtime/session-context.ts)、[Queen](../agent/brain/extension.ts) → [共享预算与批次选择](../src/kit/session/context-budget.ts) · [近期用量与回读](../src/kit/session/context-feedback.ts) → [预算单测](../test/context-budget.test.js) · [Pi 预算回归](../test/context-budget-pi.test.js)。
- **配置或密钥未生效**　[核对启动入口](#数据布局) → [配置解析](../src/runtime/config.ts)和[凭据文件](../src/security/host-credentials.ts) → [数据目录测试](../test/data-home.test.js)。
- **模型选择浮窗**　[工作区输入框](../web/assets/controllers/composer-model.js)与 [Agent 模型栏](../web/assets/controllers/agent-model-field.js)共用[浮窗](../web/assets/controllers/model-popover.js)、[来源与最近记录](../web/assets/controllers/model-sources.js)和[可见模型列表](../web/assets/controllers/model-results.js)。[程序状态](../web/assets/controllers/local-programs.js)按需读取，在 `localProgram.changed` 到达时更新。回归见[输入框](../e2e/p45-model-picker.spec.js)、[Agent 设置](../e2e/agent-model-popover.spec.js)和[缓存与隔离](../test/model-popover.test.js)。
- **设置 → 模型**　[供应商和首次连接](../web/assets/controllers/model-providers.js)负责页面切换、获取模型和全选当前筛选结果。[模型列表](../web/assets/controllers/model-provider-view.js)复用行节点，保留切换筛选前的勾选。[角色与辅助模型](../web/assets/controllers/model-defaults.js)共用模型选择浮窗，[本机程序设置](../web/assets/controllers/model-program-settings.js)通过[程序状态](../web/assets/controllers/local-programs.js)订阅检测结果并保存设置。切换技能和 MCP 继承时，[程序详情](../web/assets/controllers/model-program-view.js)保留原有行，模型选择浮窗等新配置确认登录后再列出模型。验收见[模型设置](../e2e/model-settings.spec.js)、[供应商](../e2e/model-providers.spec.js)和[辅助模型](../e2e/utility-model.spec.js)。
- **模型连接和重试**　[模型选择](../web/assets/controllers/composer-model.js) → [启动选择](../src/dashboard/main-launch-choice.ts) → [连接测试](../src/kit/model/connection-test.ts) 或 [请求重试](../src/runtime/main-request-retry.ts) → [跨服务器密钥测试](../test/model-base-url.test.js)。
- **Agent 设置与确认**　[目录和编辑器](../web/assets/controllers/agent-settings.js)与[会话确认卡](../web/assets/controllers/agent-proposal-model.js)共用[模型栏](../web/assets/controllers/agent-model-field.js)。[管理工具](../.pi/runtime/tools/agents.ts)经 [Agent 路由](../src/dashboard/agent-routes.ts)列出模型，[提案处理](../src/dashboard/proposal-answer.ts)验证并保存选择。核对[设置](../e2e/agent-program-settings.spec.js)、[确认卡](../e2e/agent-proposal-model.spec.js)和[派活与观测](../e2e/agent-program-activity.spec.js)。
- **子助手的本机程序**　[选择编码](../src/local-agents/selection.ts)和[程序设置](../src/local-agents/settings.ts) → [角色解析](../src/runtime/role-models.ts)和[Agent 定义](../src/runtime/agent-definitions.ts) → [选择与继承测试](../test/local-agent-selection.test.js)。检测从[程序状态](../src/local-agents/programs.ts)进入，核对[可执行文件查找](../src/platform/local-program-executable.ts)、[终端登录](../src/platform/local-program-login.ts)、[协议测试](../test/local-program-probes.test.js)和[平台与打包测试](../test/local-program-platform.test.js)。
- **本机程序派活与续接**　[派活校验](../src/runtime/subagent-dispatch.ts) → [进程宿主](../src/runtime/agent-process.ts) → [运行进程](../src/local-agents/runner.ts) → [Claude 流式会话](../src/local-agents/claude/agent.ts)、[Codex 会话](../src/local-agents/codex/agent.ts)或 [Antigravity 会话](../src/local-agents/antigravity/agent.ts) → [事件合并](../src/local-agents/events.ts)和[结算](../src/runtime/subagent-settlement.ts)。工具与权限见[共用工具](../src/runtime/subagent-tools.ts)、[回环 MCP 服务](../src/local-agents/tools.ts)、[暂停与写入检查](../src/local-agents/controls.ts)和[进程回收](../src/platform/local-program-owner.ts)。[派活行](../web/assets/tool-presentation.js)读取[进度](../src/runtime/progress.ts)中的程序和模型。验收见[会话显示](../e2e/tool-lifecycle.spec.js)、[真实派活](../test/local-claude.test.js)、[设置与隔离](../test/local-claude-settings.test.js)、[Claude 续接与接管](../test/local-claude-lifecycle.test.js)。
- **Codex app-server**　[启动与隔离](../src/local-agents/codex/launch.ts) → [双向 JSONL](../src/local-agents/codex/transport.ts) → [会话权限与 MCP](../src/local-agents/codex/config.ts) → [轮次、指导与中断](../src/local-agents/codex/turn.ts)。工具请求走[审批检查](../src/local-agents/codex/approvals.ts)，通知走[事件转换](../src/local-agents/codex/messages.ts)。另见 [Git 工作副本与署名](../src/local-agents/git.ts)、[错误与额度](../src/local-agents/codex/errors.ts)、[派活测试](../test/local-codex.test.js)、[配置重载、信任与登录隔离](../test/local-codex-config.test.js)和[续接、接管与失败恢复](../test/local-codex-lifecycle.test.js)。
- **Antigravity ACP**　[隔离目录与登录](../src/local-agents/antigravity/profile.ts) → [协议收发](../src/local-agents/antigravity/protocol.ts) → [会话与模型配置](../src/local-agents/antigravity/session.ts) → [轮次与指导](../src/local-agents/antigravity/turn.ts)。[工具映射](../src/local-agents/antigravity/tool-calls.ts)统一原生工具名和参数。[钩子进程](../src/local-agents/antigravity/hook-client.ts)通过[回环接口](../src/local-agents/antigravity/hook.ts)与 ACP 共用[权限判断](../src/local-agents/antigravity/permissions.ts)和[写入检查](../src/local-agents/guard.ts)。[消息与用量](../src/local-agents/antigravity/messages.ts)、[失败与额度](../src/local-agents/antigravity/errors.ts)和[后台任务](../src/local-agents/antigravity/background.ts)结合[原生记录](../src/local-agents/antigravity/native.ts)判断结果。Codex 和 Antigravity 共用 [JSONL 分帧](../src/local-agents/provider-line-reader.ts)和 Git 署名处理。验收见[派活](../test/local-antigravity.test.js)、[钩子与拒绝恢复](../test/local-antigravity-permissions.test.js)、[命令目录、只读工具、联网与暂停](../test/local-antigravity-tools.test.js)、[流式警告、会话读取和额度](../test/local-antigravity-resilience.test.js)、[隔离与并发](../test/local-antigravity-config.test.js)、[收尾与失败](../test/local-antigravity-outcomes.test.js)和[返工与接管](../test/local-antigravity-lifecycle.test.js)。
- **模型请求报错**　[错误分类](../web/assets/request-error.js)根据服务商错误码和流式错误消息区分消费上限与请求限流 → [工作区错误卡](../web/assets/controllers/conversation-failure.js)和 [Queen 错误卡](../web/assets/controllers/personal-agent-view.js) → [原请求重试回归](../e2e/request-recovery.spec.js)。
- **OpenAI 工具调用**　[模型服务](../src/kit/model/model-provider.ts)按[接口兼容规则](../src/kit/model/openai-tools.ts)将 OpenAI 官方标准地址上 GPT-5.4 起带工具的 Chat 请求交给 Responses，保留推理档位。两种接口均去掉 `browser_handoff` 参数最外层的 `anyOf`，[本地校验](../src/kit/browser/handoff-schema.ts)保留每种操作的必填参数。回归见[工具协议](../test/browser-handoff-wire-schema.test.js)和[跨协议重试](../test/main-request-retry.test.js)。
- **联网搜索**　[设置页](../web/assets/controllers/web-search-settings.js) → [设置服务](../src/dashboard/web-search-settings.ts) → [执行配置](../src/runtime/web-search-config.ts) → [搜索服务测试](../test/web-search-services.test.js)。
- **MCP 配置与授权**　[路由](../src/dashboard/mcp-routes.ts) → [服务](../src/dashboard/mcp-service.ts)和[授权回答](../src/dashboard/mcp-answer.ts) → [配置读写](../src/runtime/mcp-config.ts) → [密钥测试](../test/mcp-secrets.test.js)。
- **文件搜索结果不一致**　[Maestro](../.pi/runtime/tools/file-search.ts) 和 [Queen](../agent/brain/file-search.ts) 共用[磁盘搜索](../src/kit/search/file-search.mjs)。另查[项目索引](../src/runtime/indexed-file-search.ts)和 [Pi 搜索回归](../test/file-search-pi.test.js)。

### 项目、交付与文件

- **项目目录或台账归属**　[项目清单](../src/workspace/project-catalog.ts) → [目录绑定](../src/workspace/project-bindings.ts) → [项目数据服务](../src/workspace/project-data-service.ts) → [绑定测试](../test/project-bindings.test.js)。
- **试改、审查和合入**　[台账工具](../.pi/runtime/tools/project-ledger.ts)和[开发工具](../.pi/runtime/tools/project-development.ts) → [开发路由](../src/dashboard/project-development-routes.ts) → [Direct 工作树](../src/dashboard/direct-workspace-service.ts)或[正式开发](../src/dashboard/project-development-service.ts) → [交付回归](../test/project-development-streamline.test.js)。
- **上传、引用与看图**　[附件卡片](../web/assets/ui/attachment-cards.js) → [输入存储](../src/workspace/input-store.ts) → [附件读取器](../src/kit/attachments/reader.ts)或[看图工具](../src/tools/read-image.ts) → [附件回归](../test/builtin-attachments.test.js)。
- **项目文件和交付物预览**　[文件中心](../web/assets/controllers/artifact-catalog.js) → [只读面板](../web/assets/controllers/artifact-controller.js) → [文件路由](../src/dashboard/task-file-routes.ts) → [预览服务](../src/workspace/file-preview.ts) → [阅读器用例](../e2e/file-reader.spec.js)。
- **存储空间**　[设置页](../web/assets/controllers/storage-settings.js) → [路由](../src/dashboard/storage-space-routes.ts) → [统计与清理服务](../src/dashboard/storage-space.ts) → [清理范围和代码副本检查](../src/workspace/task-scratch.ts) → [清理测试](../test/storage-space.test.js)。扫描和删除在[独立进程](../src/workspace/disk-usage-process.ts)中运行。
- **更换数据位置**　[设置页](../web/assets/controllers/storage-settings.js) → [位置检查](../desktop/data-place.cjs) → [移动窗口](../desktop/data-move-window.cjs) → [分步移动与续做](../desktop/data-move.cjs) → [复制与核对](../src/workspace/folder-copy.ts) → [移动测试](../test/data-move.test.js)和[桌面用例](../e2e/data-move-desktop.spec.js)。

### Queen 与多台电脑

- **配对或重连**　[配对页](../web/assets/controllers/personal-agent-pairing.js) → [桌面连接](../desktop/personal-agent.cjs)或[服务器版连接](../src/server-edition/queen-link.ts) → [共用设备连接](../src/kit/link/paired-device.ts) → [配对测试](../test/agent-pairing.test.js)。
- **切换电脑**　[电脑标签](../web/assets/controllers/computer-tabs.js) → [电脑列表](../web/assets/controllers/computers.js) → [桌面宿主](../desktop/personal-agent.cjs) → [电脑直连](../src/kit/link/computers.ts)。新电脑返回目录后，[项目列表](../web/assets/controllers/project-controller.js)整体入场。见[直连测试](../test/computer-window.test.js)和[切换用例](../e2e/computers.spec.js)。
- **多电脑侧栏**　宽屏「工作」视图里，[选中的电脑标签和会话列表](../web/assets/styles/work/computers.css)与主面板共用底色。[侧栏调宽](../web/assets/sidebar-layout.js)只在列表上方露出的右边缘响应拖动。
- **让 Queen 派活**　[派活工具](../agent/brain/node-tools.ts) → [派活记录](../agent/node-jobs.ts) → [目标节点](../src/dashboard/node-jobs.ts) → [节点任务测试](../test/node-jobs.test.js)和 [Queen 侧栏用例](../e2e/queen-side.spec.js)。
- **对话和交互回复**　[发送区](../web/assets/controllers/personal-agent-composer.js) → [服务接口](../agent/service-routes.ts) → [大脑](../agent/brain/brain.ts) → [消息视图](../web/assets/controllers/personal-agent-view.js) → [跨端对话用例](../e2e/personal-agent.spec.js)。
- **命令和配对窗口**　[Queen 命令表](../agent/commands/usage.ts)与[配对窗口](../agent/window/)共用[服务设置](../agent/settings.ts)。窗口资源由[构建脚本](../scripts/agent-window-assets.mjs)装配，见[窗口用例](../e2e/queen-window.spec.js)。

### 桌面、网页与窗口操作

- **渲染和滚动**　[会话视图](../web/assets/controllers/conversation-view.js)按[消息轮次](../web/assets/controllers/conversation-rounds.js)组织内容。发送后历史页移除最早几轮时，[增量渲染](../web/assets/controllers/conversation-parts.js)先对齐保留的轮次，复用已有节点。另见[虚拟滚动](../web/assets/controllers/conversation-viewport.js)、[流式更新](../web/assets/controllers/conversation-stream-view.js)和[会话视图测试](../test/conversation-view.test.js)。
- **代码引用**　[Markdown 解析](../web/assets/markdown.js)区分 Maestro 正文中的代码位置、带说明的列表和独立文件。[文件引用](../web/assets/rich-blocks.js)按链接目标合并重复行号，[回复样式](../web/assets/styles/reply.css)负责行内排版、路径省略和列表分列。见[解析测试](../test/markdown.test.js)、[行内排版](../e2e/p45-polish-basics.spec.js)和[文件定位用例](../e2e/markdown-links.spec.js)。
- **工具详情**　[事件摘要](../src/runtime/tool-event-summary.ts)与 [Queen 的工具记录](../agent/brain/tool-activity.ts)共用[标题统计](../src/kit/tool-display-summary.ts)，在压缩前计数。[文本处理](../src/kit/tool-text.js)供摘要和界面共同识别文件续读提示、列表上限和笔记标题。Maestro 和 Queen 共用[工具行](../web/assets/controllers/conversation-activity-view.js)、[命令和文件](../web/assets/tool-content.js)、[搜索与网页](../web/assets/tool-search.js)、[团队和派活](../web/assets/tool-collaboration.js)、[项目与设置](../web/assets/tool-records.js)、[电脑和浏览器](../web/assets/tool-control.js)、[图片说明](../web/assets/tool-pictures.js)、[按需加载图片](../web/assets/controllers/tool-images.js)、[详情视图](../web/assets/ui/tool-details.js)和[展开与原始记录切换](../web/assets/controllers/tool-detail-controls.js)。超长代码、终端输出、文件列表和可分段的文章复用[文件阅读器](../web/assets/controllers/preview-lines.js)按滚动位置绘制。回归见[执行记录验收](../e2e/execution-display.spec.js)。
- **保持阅读位置**　[左侧栏](../web/assets/controllers/sidebar-fold.js)和[文件预览](../web/assets/controllers/reader-tools.js)改变正文宽度前，用[会话布局](../web/assets/controllers/conversation-layout.js)记录当前行或跟随底部的状态。左侧栏在按下时按目标宽度排版并恢复位置，动画中再次点击时重新取样。见[侧栏开合](../e2e/sidebar-fold.spec.js)和[流式跟随](../e2e/p45-stream-scroll.spec.js)。
- **子助手执行详情**　[侧栏](../web/assets/controllers/project-controller.js)和[派活行](../web/assets/controllers/conversation-activity-view.js) → [只读会话](../web/assets/controllers/subagent-conversation.js) → [消息与状态](../web/assets/controllers/subagent-view.js)。复用主会话的活动视图和工具详情。消息按游标逐页显示，长轮次在一组并行工具结束后分段。验收见[派活、续接与分页](../test/subagent-conversation.test.js)、[切换与未读](../e2e/agent-program-activity.spec.js)和[窄屏与历史回读](../e2e/subagent-conversation.spec.js)。
- **启动或复用后端**　[启动日志](#定位故障) → [桌面连接](../desktop/backend.cjs) → [实例身份](../src/dashboard/backend-instance.ts) → [后端连接测试](../test/desktop-backend.test.js)。
- **启动画面**　[连接与重试](../desktop/startup-feedback.cjs) → [信号接力](../desktop/startup-relay.cjs) → [桌面启动验收](../e2e/startup-desktop.spec.js)。首次连接超过 1.5 秒才显示，重试时立即显示。启动窗口禁用脚本，连接失败或系统开启减少动态效果时显示静态图。
- **系统窗口与 IPC**　[窗口策略](../desktop/window-policy.cjs) → [主进程](../desktop/main.cjs) → [预加载桥](../desktop/preload.cjs) → [桌面边界测试](../test/desktop-boundary.test.js)。
- **隔离浏览器**　[Pi 工具](../.pi/runtime/tools/browser-use.ts) → [输入协议](../src/kit/browser/browser-contracts.ts) → [浏览器会话](../src/kit/browser/browser-use.ts) → [浏览器测试](../test/browser-use.test.js)。
- **Chrome 扩展侧栏**　[侧栏](../scripts/browser-handoff/extension/sidebar.js) → [自动连接本机](../scripts/browser-handoff/extension/sidebar-worker.js) → [桌面转发](../desktop/browser-sidebar.cjs) → [后端归属](../src/dashboard/browser-sidebar.ts) → [网页引用](../src/runtime/browser-pages.ts)。侧栏按标签页保存选择，与桌面端共享 Task。`detail` 用 `cursor` 中的 Run 和下一条位置接续[运行输出](../src/runtime/runtime-output.ts)，只传正文增量与阶段，跨消息边界回读快照。[侧栏正文](../scripts/browser-handoff/extension/sidebar-messages.js)统一处理流式和定稿 Markdown。定稿后按编号预览摘录、定位原文，在回复下方按编号列出全部引用。回归见[侧栏会话](../test/browser-sidebar.test.js)、[引用交互](../e2e/browser-sidebar.spec.js)和[扩展实测](../test/browser-sidebar-native.test.js)。
- **侧栏网页与进度**　[采集与定位](../scripts/browser-handoff/extension/sidebar-pages.js)共用可读正文边界。`pagePart` 上传长页分块，`send` 按顺序提交各块的哈希。[会话快照](../src/runtime/browser-snapshots.ts)放在 Task 的 `sessions/main/browser-pages/` 下，按段编号。[网页工具](../.pi/runtime/tools/workspace.ts) `read_browser_page` 通过 `id`、`start`、`limit` 和可选的 `query` 读取，返回 `nextStart` 时可续读。见[长页回归](../test/browser-sidebar-pages.test.js)。[进度行](../scripts/browser-handoff/extension/sidebar-progress.js)与桌面端共用[动作名称和分类](../scripts/browser-handoff/extension/tool-labels.js)及[思考动效](../scripts/browser-handoff/extension/thinking-motion.js)，侧栏只接收动作名称、计数和状态。
- **侧栏输入框**　[附件列表](../scripts/browser-handoff/extension/sidebar-files.js)使用自绘文件图标。[扩展](../scripts/browser-handoff/extension/sidebar-model.js)和 [Queen](../web/assets/controllers/personal-agent-composer.js)共用[两页式选择器](../scripts/browser-handoff/extension/model-picker.js)和[样式](../scripts/browser-handoff/extension/model-picker.css)。工作区与 Agent 浮窗通过[桌面适配层](../web/assets/controllers/model-picker.js)复用其中的强度滑条。回归见[侧栏模型选择](../test/browser-sidebar-connection.test.js)、[扩展交互](../e2e/browser-sidebar.spec.js)和 [Queen 会话](../e2e/personal-agent.spec.js)。
- **桌面端的浏览器会话**　[分组与网页图标](../web/assets/ui/browser-session.js) → [展开与收起](../web/assets/controllers/project-controller.js) → [图标配色、悬停、键盘焦点与窄栏样式](../web/assets/styles/formicand/browser-sessions.css)。会话列表、输入框和回复来源共用扩展保存的 PNG。通过[像素采样](../web/assets/link-previews.js)识别透明底的黑白单色图标，用所在位置的文字色绘制，彩色和自带底色的图标保留原色。回归见[浏览器会话](../e2e/browser-sessions.spec.js)。
- **CUA 脚本和本机窗口**　[脚本接口](../src/tools/cua-script-guest.js) → [QuickJS 调度](../src/tools/cua-script.ts) → [窗口会话](../src/kit/computer/computer-use.ts) → [平台驱动](../src/kit/computer/computer-platform.ts) → [窗口回归](../test/computer-use.test.js)。

## 架构

桌面和服务器版运行同一套工作后端。每个执行节点持有自己的任务、运行进程和工作树。Queen 是独立应用，可以同时连接多台电脑。项目台账能在后端之间共享，正在运行的会话留在执行节点。

- **本机会话**　渲染器 → 桌面宿主 → 本机后端 → Run → Maestro / 子代理
- **[切换电脑](#直接操作另一台电脑)**　桌面宿主 → 直连目标电脑 → 目标后端的页面接口
- **[派发任务](#queen-派活与对话)**　Queen 大脑 → Queen 服务 → 执行节点 → 目标后端的接活接口

### 各层职责

| 层       | 负责                                             | 入口                                                                                                                  |
| -------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 桌面     | 窗口、可信 IPC、会话凭据、连接本机后端           | [主进程](../desktop/main.cjs) · [后端连接](../desktop/backend.cjs)                                                    |
| 渲染器   | 页面装配、草稿、导航、事件订阅                   | [app](../web/app.js) · [控制器](../web/assets/controllers/)                                                           |
| 命令行   | 进程认领、服务启停、配对和升级                   | [本机后端](../src/cli/backend.ts) · [服务器版](../src/cli/server.ts)                                                  |
| 后端     | HTTP/SSE、服务装配、Run 编排                     | [application](../src/dashboard/application.ts) · [routes](../src/dashboard/routes.ts)                                 |
| 运行时   | 调度、派单、收件箱、恢复和进程退出               | [Coordinator](../src/runtime/coordinator-runtime.ts) · [ProcessHost](../src/runtime/process-host.ts)                  |
| Pi       | 区分 Maestro 与子代理，装配提示词、工具和上下文  | [扩展入口](../.pi/extensions/formicand.ts) · [分派](../.pi/runtime/extension.ts)                                      |
| 数据     | 领域类型、工作区、事件、文件锁与数据库适配       | [domain](../src/domain/) · [workspace](../src/workspace/) · [storage](../src/storage/)                                |
| Queen    | 独立服务、设备管理、对话与派活                   | [命令行](../agent/cli.ts) · [服务](../agent/service.ts)和[接口](../agent/service-routes.ts) · [大脑](../agent/brain/) |
| 共享能力 | 模型、上下文、附件、搜索、浏览器、窗口和设备通信 | [kit](../src/kit/)                                                                                                    |

依赖从应用指向共享能力。`agent/` 跨应用只能引用 `src/kit/`，其他应用代码不能导入 `agent/`，类型导入同样受限。`src/kit/` 不反向引用应用，`src/runtime/` 不引入 Dashboard，`src/gui/` 不引入 HTTP 或 CLI。跨层改动先看 [Pi 依赖边界](../AGENTS.md#pi-依赖边界)和[架构回归](../test/architecture-boundaries.test.js)。

## 进程与生命周期

**后端按数据目录复用。** 关闭桌面客户端后，后端和工作中的 Agent 可以继续运行。重新连接时，[宿主](../desktop/backend.cjs)核对实例身份与构建号。同一安装位置的旧后端空闲时可替换，有活在跑或安装位置不同时提示用户处理。后端在使用中崩溃（进程没了，实例记录还在）时，页面读取失败会请宿主自动重启它，5 分钟内最多一次。后端正常停止会删掉实例记录，宿主不会自动拉起，由用户在横幅点「重试」；停止超时被强制结束或收尾出错的会留下记录，按崩溃处理。设置页或对话框开着、Queen 的审批卡片里填了密钥时先不恢复，窗口隐藏时也要等它再次显示。启动问题见[定位故障](#定位故障)。

**更换数据位置要重启两次。** 数据目录同时是桌面端 Chromium 的运行目录，开着时搬不了。应用只在旁边的 `<数据目录>.move/journal.json` 写下要去哪里，然后重启。记录在旧应用退出前最后一刻才写。下次启动在打开任何数据之前先进移动窗口，等旧应用的进程退出，拿住后台启动锁，按 `requested → copying → switching → opening → cleaning` 推进：

- 同一块盘直接改名，跨盘先复制并逐个核对，再把原数据移到 `<数据目录>.move/original`。
- 切换后原处是一个链接（Windows 用目录联接），它是数据位置的唯一记录。旧事件、Git 登记里的完整路径经它仍然有效，所以比较路径时要用 [realPlace](../src/kit/real-place.ts) 取真实位置，不能只比字符串。
- 重启后先看原数据还在不在原处使用：还在就删掉复制的那份，数据不动；已经换过去就接着做完，打不开则停掉后台再换回原处。没有确认原数据回到原处之前，不删任何一份，记录也留着，供用户重试。应用在新位置正常启动后，才删除原数据。
- 链接指向的位置不在时，启动停在「找不到数据所在的磁盘」，不会新建空数据。

**一次 Run 的消息如何送达**

1. 后端按[会话选择](../src/dashboard/main-launch-choice.ts)确定模型和推理强度，恢复或启动 Maestro。界面称为 Maestro，内部角色和消息仍用 `main`。一轮回复结束后进程可以留驻，空闲退出后由下一条消息接续。
2. `call_subagent` 将工作项写入当前 Run 的持久队列。后端按依赖启动独立的 Pi 或[本机程序运行进程](#本机程序接口)，结算后回调 Maestro。需要等待时用 `wait_for_subagents`。后端重启按持久记录接管，避免重复派单。
3. 追加消息、回调和提问的回答先写入目标收件箱。进程空闲时收到唤醒，回合边界重读，写入会话后再确认送达。暂停期间保留回答，停止本轮会取消待答问题。
4. [后台命令](../.pi/runtime/tools/jobs.ts)沿用当前工作目录和写入权限。结束时由[结束报告](../src/runtime/job-notices.ts)投递 `job.finished`。检查完成状态时同时看未结派单、后台任务、待答问题、未读消息和已落盘的输出。

**切换模型、重试与换窗**

- 任务的 `model` 记录模型名，`mainSelection` 记录供应商配置和推理强度。重试先核对[请求快照](../src/storage/main-request-store.ts)和 [Pi 兼容性](../src/runtime/main-request-retry.ts)。同版本按原字节重放，遇到上述 OpenAI 工具兼容问题时，按需修正旧工具定义，或从快照中的原对话和工具重新序列化为同一服务器的 Responses 请求。[请求记录](../src/runtime/model-request-recording.ts)保存实际发送的协议和正文。Pi 版本变化时重新装配上下文。回归见[模型请求测试](../test/main-request-retry-pi.test.js)。
- [系统提示词](../.pi/runtime/main-prompt-sources.ts)按会话装配，[工作目录](../.pi/runtime/main-context-prompt.ts)随请求更新。`/reload` 让下一轮重读配置和项目说明。`/compact`、自动换窗和请求超限的进度记在 Run 的 `main.window_*` 事件中。
- [换窗交接](adr/0002-window-handoff-keeps-summary-and-records.md)保留总结、用户原话、当前工作、待办和笔记。超限时可直接从持久记录重建。[工作归属](../src/runtime/session-work.ts)跟随当前 Pi 分支。
- [自动清理](../src/kit/session/context-windows.ts)按 Pi 对当前模型生效的预留量算换窗前的空间。关闭自动压缩时按整个窗口算。近期输入增长只能提高工作缓冲。批量清理兼顾最低收益和目标水位。最近五条和最近三步的结果先保留，高压时其他结果不够清，才动这三步里模型已经看过的。刚返回、还没随请求发给模型的，只有清完其他结果后下一次请求仍放不下时才清，补足缺口就停。为了放下这次请求，可以低于最低收益清理。清完仍免不了换窗时，这些结果原样留给换窗摘要。普通压力下才比较同优先级候选的缓存重建量。每批的估算及后续回执见[离线统计](../scripts/eval/README.md)。模型摘要仍由换窗流程生成。
- [工具结果归档](../src/kit/session/tool-results.ts)的单条上限是 2 万字符，占用超过七成后再收紧。同一步的总量只受换窗前剩余空间限制，结果按返回顺序占用，不按并行数量平分。平分会让每份都被截断，模型随之越读越碎。新文本按 UTF-8 字节估算，清理已入窗的结果按 Pi 的消息估算。归档保留原文位置，清理只替换选中结果的正文，保留原调用和条目 ID，不依赖笔记。`read_history` 按剩余额度分页，用返回的结束位置续读，原文偏移按 UTF-16 码元计。最近回读的来源和分页临时保留。
- 缺少编号时用 [search_history](../src/kit/session/session-history.ts) 查原文。用 `role: "assistant"` 和 `tool` 查指定工具的调用，单独传 `tool` 查其输出。`before` 只限制返回的条目，配对使用完整历史。`id` 指向命中条目。同条消息优先定位匹配调用，多个调用放在 `calls` 中，按工具名和片段选择。仅在本轮结果唯一时提供 `resultId`，作为 `read_history` 的 `id` 读取输出。搜索偏移量只属于命中条目。见 [Pi 回读回归](../test/session-history-pi.test.js)。
- `clear_context` 的 `inspect` 查看[候选结果](../src/kit/session/context-review.ts)，`mark` 标记清理顺序，`window` 请求换窗。重要结论写进[会话笔记](../src/runtime/session-notes.ts)。筛选规则与[保护规则](../.pi/runtime/session-context.ts)要一起验证。

### Queen 与执行节点

[设备协议](../src/kit/link/api.ts)分开维护 Queen 接口 `AGENT_API`、可选能力 `AGENT_FEATURES` 和节点接口 `NODE_API`。新增能力先协商，再启用。接口不兼容时同步客户端版本判断，保留状态查询和升级路径。

**配对与通讯录。** 同机通过[本机通道](../src/kit/link/local.ts)核对身份。跨机由 [Queen 监听](../agent/link-server.ts)和[配对流程](../agent/pairing.ts)处理。[服务接口](../agent/service-routes.ts)按设备类型限制范围。用户给设备起的名字存在 `devices.json`，经 `PUT /devices/<指纹>/name` 修改，随通讯录下发。设备通过 `PUT /computers/self` 上报直连端口，Queen 根据连接来源确定地址。`GET /computers` 持续下发[通讯录](../agent/directory.ts)，每行一份完整清单。[设备端](../src/kit/link/paired-device.ts)把它存到 `personal-agent.json` 的 `directory`，Queen 离线或应用重启后仍可使用。

#### 直接操作另一台电脑

1. [桌面宿主](../desktop/personal-agent.cjs)把 `/personal-agent/computers/<设备指纹>/api/…` 经[直连](../src/kit/link/computers.ts)发到目标电脑。目标端用自己的会话访问后端。上传、下载和事件都能流式传输，凭据留在本机。
2. 没建立连接时返回 502 和 `computer_offline`。请求送出后断线或目标后端不可达时返回 502 和 `computer_unreachable`。写操作先[查回执](#断线重试与冲突)。若 Queen 显示对方在线但无法直连，先看对方是否上报过端口，以区分旧版本和网络故障。
3. 服务器版由[后端自己连接](../src/server-edition/queen-link.ts)，配对类型为 `server`。它只接收获准连入的电脑身份，能接活和被操作，不能主动操作其他电脑。`formicand pair` 调用[本机配对接口](../src/dashboard/queen-link-routes.ts)，需要宿主凭据。[服务器命令](../src/cli/server.ts)拒绝带有 `FORMICAND_RUN_ID` 的 Agent 进程。

#### Queen 派活与对话

- **派活。** 大脑通过[派活工具](../agent/brain/node-tools.ts)调用[派活记录](../agent/node-jobs.ts)，由[目标后端](../src/dashboard/node-jobs.ts)按同一任务编号去重。Queen 只能跟进自己派出的活，不能代答 `ownerOnly` 提案。结果和提问通过原连接回传。
- **执行名额。** 新活和后续回答、补充分别使用[常驻与接续名额](../src/domain/main-capacity.ts)，默认 3 和 2。接续设为 0 时共用常驻名额。本机主动开的会话不计入。只剩提问待答时释放名额。复用会话时，未合入的工作树和提问仍归原任务，见[常驻会话测试](../test/node-job-residents.test.js)。
- **Queen 对话。** [命令与设置](../agent/commands/)和[大脑进程](../agent/brain/)各有入口。主动重载时，旧进程退出即报告 `starting`，新进程完成 Pi 初始化后才报告 `ready`。见[重载回归](../test/agent-brain.test.js)。回复中的产出由[产出记录](../agent/outputs.ts)登记。交互卡片的显示、提交与恢复见[页面约定](#页面约定)。配对、撤销授权和切换设备的操作见 [Queen 使用说明](guide.md#formicand-queen)。

## 需求交付流程

这里描述产品内 Maestro 如何处理用户项目。修改 Formicand 仓库本身时，按[日常修改流程](#日常修改流程)操作。

[需求代表长期功能](adr/0001-requirement-is-a-long-lived-feature.md)，一次开发记录一次交付。先用用户原话查询台账，再按实际改动路径查过去的合入记录。公共文件只作线索，读完功能的 `context` 再确定归属。别名记录功能的其他叫法。无归属的改动使用 `misc`。

### 按需加载工具

[内置交付技能](../.pi/skills/requirement-delivery/SKILL.md)按用户目标选择模式。[工具组](../.pi/runtime/tools/capabilities.ts)决定本次请求可见的工具，后端仍核对工作归属和权限。

| 目标                 | 模式与入口                                              | 结果                       |
| -------------------- | ------------------------------------------------------- | -------------------------- |
| 查询、排查、只读审查 | `read` → `project_read`                                 | 返回结论和依据             |
| 单独登记长期功能     | 查重后启用 `project_create`                             | 写入台账后收回创建能力     |
| 预览、连续微调       | `preview` → `project_preview`                           | 保留可接续的草稿           |
| 正式交付             | `development` → `project_read` 和 `project_development` | 记录候选、审查、合入与交付 |
| 整理台账或操作看板   | 单独启用 `project_admin`                                | 更新对应记录               |

切换工作或换窗时重新核对工具、模型能力与授权。[文件和命令工具](../.pi/runtime/tools/main-files.ts)使用当前工作树。恢复请求时要核对[工作目录状态](../src/runtime/checkout-state.ts)，已有的执行委派仍绑定派单时的目录。

### Direct 连续调整

- **选择草稿。** `direct` 默认接续当前草稿。`draftId: "new"` 另开独立工作树，`"list"` 只列出草稿，传具体编号切回已有草稿。[本地索引](../src/dashboard/direct-draft-index.ts)按项目和会话维护归属，恢复时核对工作树、分支和起始提交。
- **预览和移交。** `preview_direct` 用临时 Git 索引收集起始提交以来的提交、工作区修改和未忽略的新文件，保留真实暂存区。展示可截断，审查规则使用完整路径。要求合入时，`promote_direct` 携带需求、目标和完成条件移交原工作树。移交中断先核对来源草稿编号和两端记录，已有派单执行时不能移动工作树。
- **删除。** 删除会话或项目遇到 `direct_changes` 时，可取消或明确放弃（`direct=discard`）。放弃会删除本地副本。原仓库失联时无法判断有没有修改，同样先询问。旧版本保留的草稿仍在 `direct/` 下，[清理残留登记](../src/dashboard/direct-workspace-service.ts)时跳过 `saved-XXXXXX` 里的副本。

回归从 [Direct 流程](../test/direct-workflow.test.js)和[预览交互](../e2e/direct-preview.spec.js)开始。

### 正式交付

1. **准备。** 创建或接续需求下的开发记录，在独立工作树实现、验证并提交。继续已有开发时先核对现场，有遗留工作树时查看 `unintegratedWorkspaces`。
2. **确定审查方式。** [审查服务](../src/dashboard/development-review-start-service.ts)用开发基线的 `AGENTS.md` 检查实际差异。命中[独立审查](../AGENTS.md#独立审查)或用户要求时，使用 `freeze_candidate` 冻结提交。采用文档登记表的项目同时检查登记。已经送审的候选不能改走自查。
3. **验收候选。** 内置 Reviewer 用 `submit_review` 提交 `pass` 或 `changes_requested`，问题写明位置、证据、影响和阻塞依据。自定义 Reviewer 只给文字回复时用 `complete_review` 记录。修复后提交新候选，用 `previousReviewId` 关联复审。
4. **验收合并结果。** [合入服务](../src/dashboard/project-development-merge-service.ts)在临时工作树组合目标与候选。本机自查可用 `request_merge`、`selfCheck: true` 和 `mergeChecks`。新工作树需要[先安装依赖](pitfalls/merge.md)，检查命令保持 HEAD、暂存区和已跟踪文件不变。跨后端或需要单独验收时，区分已执行的 `checks` 和合并后执行的命令。目标推进时重新组合验证。
5. **记录结果。** 返回 `pending` 后由后端唤醒 Maestro。进程中断先查[恢复通知](../src/dashboard/check-recovery.ts)和合入记录，再判断是否重试。合入后同步历史和交付记录，业务规则变化时更新需求说明。

`pause` 保留现场，`resume` 接续。`withdraw` 撤回开发并取消对应的看板卡片。合入或撤回后等工作项全部结束，再由[清理服务](../src/dashboard/development-site-cleanup.ts)回收工作树和分支。回归见[合入发布](../test/project-merge-publish.test.js)、[暂停与恢复](../test/development-pause.test.js)和[现场清理](../test/development-site-cleanup.test.js)。

## 数据布局

排查前先分清**哪台电脑执行、哪种入口启动、使用哪个数据目录**。默认根目录是 `~/.formicand/`，由 [data-home.cjs](../scripts/data-home.cjs) 解析。下文路径都相对此目录，除非显式覆盖。

| 入口                       | 数据和配置来源                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面开发版与安装版         | [桌面配置](../desktop/profile.cjs)优先取 `FORMICAND_DESKTOP_DATA`，其次是 `FORMICAND_HOME`。宿主为其启动的后端指定 `model-config.json`         |
| 服务器版 `formicand serve` | [启动入口](../src/cli/server.ts)使用 `FORMICAND_HOME` 和 `model-config.json`                                                                   |
| 从源码独立运行后端         | [配置解析](../src/runtime/config.ts)依次查 `FORMICAND_CONFIG`、项目的 `.formicand/config.json`、项目的 `config.json`、数据目录的 `config.json` |
| Queen                      | 独立目录 `~/.formicand-agent/`，用 `FORMICAND_AGENT_HOME` 改位置。模型、设备、记忆、派活和工作文件与工作后端分开                               |

[凭据文件](../src/security/host-credentials.ts)默认在生效的配置文件旁，名为 `credentials.json`。`FORMICAND_CREDENTIALS` 可单独覆盖。`FORMICAND_WORKSPACE`、`FORMICAND_GLOBAL_INDEX` 和 `PI_CODING_AGENT_DIR` 也可单独设置。排障只记录路径和状态，隐藏密钥、会话凭据和请求原文。

### 单个任务

`workspace/index.sqlite` 索引本机项目、目录绑定和会话。下表路径相对 `workspace/<taskId>/`。

| 查找内容                                          | 位置                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 任务与 Run                                        | `task_events.jsonl` 是任务事件。`runs/<runId>/` 保存运行事件、派单、收件箱和结果                                                                                                                                                                                                               |
| 输入和下载                                        | `inputs/<uploadId>/` 保存附件副本和元数据，引用原件时只存元数据。`visual/images/` 保存截图和读取的图片，[浏览器下载](../src/kit/browser/task-download.ts)放在 `visual/downloads/`                                                                                                              |
| 工作与交付                                        | Maestro 用 `agents/main/work/`，子代理用 `agents/subagents/<id>/`。子代理把候选文件放在 `deliverables/`，Maestro 验收后用 [publish_artifact](../.pi/runtime/tools/workspace.ts) 发布到 `artifacts/`。用户清理会话的工作文件时，各 `work/` 和审查副本 `review-site/` 先移入 `.cleaning/` 再删除 |
| Pi 会话                                           | Maestro 用 `sessions/main/pi/`，子代理按调用保存在 `sessions/<agentId>/pi/<callId>/`                                                                                                                                                                                                           |
| [工具选择](../src/runtime/task-tool-selection.ts) | `sessions/main/tool-groups/<哈希>.json` 按工作保存。无工作编号时用 `sessions/main/tool-capabilities.json`                                                                                                                                                                                      |
| [请求重试](../src/storage/main-request-store.ts)  | `sessions/main/request-retry.json` 含未脱敏的请求快照，不随日志发送                                                                                                                                                                                                                            |

### 后端与桌面

以下路径相对数据根目录。

- **后端状态**　在 `runtime/` 下查实例 `backend-instance.json`、[项目库](#项目数据) `project-data.sqlite`、开发现场 `development-workspaces/` 及其 `direct/` 草稿。`events/` 存事件账本，`operations/` 存写操作回执。
- **队列与限额**　`runtime/main-capacity/state.json` 记录运行名额与排队情况，`runtime/node-jobs.json` 记录 Queen 派来的活。因限流或额度耗尽而暂停使用的搜索服务见 `runtime/web-search-rests.json`。
- **桌面状态**　`client-sessions.json` 保存[会话凭据](../desktop/session-credentials.cjs)，`composer-drafts.json` 保存[输入草稿](../desktop/composer-drafts.cjs)，`ui-preferences.json` 保存[界面偏好](../desktop/ui-preferences.cjs)。
- **配对**　`personal-agent.json` 保存配对记录、通讯录和设备密钥。桌面加密保存密钥，服务器版以文件权限 `0600` 保护原始密钥。两者互换时重新配对。
- **运行记录**　`pi/` 保存 Pi 状态，`memory/` 按用户和项目保存[记忆](adr/0003-memory-is-user-and-project-scoped.md)，`logs/` 保存[启动和后端日志](#定位故障)。

## 项目数据

[本机索引](../src/storage/local-index.ts)保存本机项目和会话状态。[项目数据服务](../src/workspace/project-data-service.ts)持有共享项目、台账、看板、开发、审查和合入记录。服务启动时按[配置](../src/storage/project-data/config.ts)打开 SQLite，执行[版本迁移](../src/storage/project-data/migrations.ts)。其他后端可通过[远程客户端](../src/workspace/project-data-remote.ts)共用项目库。远端不可用时仍可列出本机项目和会话。

**目录绑定。** 添加或移动项目时，[绑定服务](../src/workspace/project-bindings.ts)核对后端、项目 ID 和目录，先确认共享记录，再写本机索引。本机写事务不等待网络。远端响应丢失时，用同一组身份和目标目录回查。日常读取和启动 Run 不改绑定。

- `POST /api/projects` 返回 `409 project_directory_conflict` 且提供 `details.restoreProject` 时，使用 `restoreProjectId` 重试。显式映射共享项目用 `projectId`，两者不能同传。`GET /api/projects/:id/directory` 只读本机绑定。
- 共享部署先升级持有台账的服务，再升级客户端后端。迁移旧记录时保留项目和会话归属，覆盖旧目录已被复用、远端断线和恢复原项目的[测试](../test/project-catalog.test.js)。
- 合入记录的路径取自合并提交相对第一父提交的差异。`NULL` 表示尚待[从 Git 补录](../src/workspace/merge-path-backfill.ts)，`[]` 表示已核实为空。缺失提交时保留待补录状态。

**备份与恢复。** 在源码目录用 `npm run data -- paths` 核对目标库。项目库快照用 `npm run data -- backup --to PATH`，恢复用 `npm run data -- restore --from PATH`。恢复前确认目标和现有备份。任务、附件、模型设置和 Queen 数据另按[数据与备份](guide.md#数据与备份)处理。维护入口见 [project-data.mjs](../scripts/project-data.mjs)。

## 后端接口

本节指监听在 `127.0.0.1` 的工作后端。Queen 的设备接口另见 [agent/service.ts](../agent/service.ts)。先从[总路由](../src/dashboard/routes.ts)确认请求入口与身份，再查下表中的领域路由。路由负责校验、调用服务和映射响应。

| 请求路径或前缀                                                   | 用途和实现                                                                                                                                                                                                                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/backend`、`/api/session`                                   | 实例身份、[授权、查看与撤销会话](../src/dashboard/session-routes.ts)                                                                                                                                                             |
| `/api/tasks`                                                     | [消息和 Run](../src/dashboard/task-conversation-routes.ts)、[任务生命周期](../src/dashboard/task-lifecycle-routes.ts)、[派单](../src/dashboard/subagent-routes.ts)                                                               |
| `GET /api/tasks/:id/agents/:agentId/conversation`                | [单次派活的执行记录](../src/runtime/subagent-conversation.ts)，由[任务生命周期路由](../src/dashboard/task-lifecycle-routes.ts)校验                                                                                               |
| `/api/projects`、`/api/project-clones`                           | [本机目录](../src/dashboard/project-catalog-routes.ts)、[克隆与重试](../src/dashboard/project-clone-routes.ts)                                                                                                                   |
| `/api/project-data`、`/api/projects/:id/ledger`                  | [共享记录、绑定、台账与看板](../src/dashboard/project-data-routes.ts)                                                                                                                                                            |
| `/api/tasks/:id/developments`                                    | [开发记录](../src/dashboard/project-development-routes.ts)、[审查](../src/dashboard/development-review-routes.ts)、[合入](../src/dashboard/development-merge-routes.ts)、[交付](../src/dashboard/development-delivery-routes.ts) |
| `/api/composer`、`/api/uploads`                                  | [补全和润色](../src/dashboard/composer-routes.ts)、[附件上传与下载](../src/dashboard/upload-routes.ts)                                                                                                                           |
| `/api/tasks/:id/project-files`、`…/project-file`                 | [目录分页、路径搜索与单文件读取](../src/dashboard/task-file-routes.ts)                                                                                                                                                           |
| `/api/browser-sidebar`、`/api/tasks/:id/browser-project`         | [浏览器会话](../src/dashboard/browser-sidebar-routes.ts)的网页分块、提问、进度与空闲会话的项目归属                                                                                                                               |
| `/api/model-settings`、`/api/models`、`/api/web-search-settings` | [供应商、模型、推理档位和搜索配置](../src/dashboard/model-settings-routes.ts)                                                                                                                                                    |
| `/api/local-programs`                                            | [程序状态、重新检测、保存设置、终端登录](../src/dashboard/local-program-routes.ts) · [接口测试](../test/local-program-api.test.js)                                                                                               |
| `/api/agents`、`/api/skills`、`/api/mcp`                         | [自定义 Agent](../src/dashboard/agent-routes.ts)、[技能](../src/dashboard/skill-routes.ts)、[MCP](../src/dashboard/mcp-routes.ts)                                                                                                |
| `/api/memory`、`/api/tasks/:id/history`                          | [记忆](adr/0003-memory-is-user-and-project-scoped.md)、[同项目会话历史](../src/dashboard/history-routes.ts)                                                                                                                      |
| `/api/storage-space`                                             | [占用统计和工作文件清理](../src/dashboard/storage-space-routes.ts)，Run 凭据不能调用                                                                                                                                             |
| `/api/computer`、`/api/host`                                     | [执行端窗口能力](../src/dashboard/computer-routes.ts)、宿主操作和本机原件授权                                                                                                                                                    |
| `/api/node`、`/api/main-capacity`                                | [项目、资源与派活](../src/dashboard/node-routes.ts)、[运行名额](../src/dashboard/main-capacity-routes.ts)                                                                                                                        |
| `/api/queen-link`、`/api/self-update`                            | 服务器版的[配对管理](../src/dashboard/queen-link-routes.ts)和[升级](../src/dashboard/self-update-routes.ts)，仅供本机宿主                                                                                                        |

### 工具详情与图片

- Queen 的对话记录保留约 4000 字符的工具输出。命令保留末尾，改文件保留差异，派活和搜索只记录展示字段，整份列表共用长度上限。可选的 `toolSummary` 保存截短前的统计，`clipped` 标记内容不全。旧记录没有计数且正文以「…」结束时，界面省略行数。回归见[会话工具详情](../test/tool-activity-details.test.js)。
- 客户端展开工具行时，按需从[会话服务](../src/dashboard/task-conversation-service.ts)读取 `GET /api/tasks/:taskId/tool-call?callId=…&runId=…`。详情中的图片保留说明，二进制内容单独读取。旧记录请求文字详情时可省略 `runId`。
- `GET /api/tasks/:taskId/tool-call/image?runId=…&callId=…&index=0` 从[指定 Run](../src/runtime/tool-image.ts)中查找唯一匹配的已结束调用。`index` 从 0 开始，只计图片。图片列表或未变动的截图可以沿用该工具结果登记的本任务图片引用，并核对摘要。Run 凭据不能调用这个接口。
- 支持 `tool-images` 的 Queen 通过 [`GET /brain/tool-image`](../agent/service-routes.ts) 向所有者和配对的客户端提供图片，同样传这三个参数，`runId` 填本轮对话的 ID。[内存缓存](../agent/brain/tool-images.ts)只为仍在对话中的调用取图，最多保留 128 次调用、32 MiB 编码内容，重启后清空。
- 两个取图接口使用[同一套校验](../src/kit/tool-image.ts)，三个查询参数必须各出现一次，不接收文件路径、网址或其他参数。参数无效返回 400，找不到图片返回 404。成功时返回 PNG、JPEG、GIF 或 WebP，响应标记为 `no-store`。回归见[工具取图测试](../test/tool-image.test.js)。

### 本机程序接口

- `GET /api/local-programs` 立即返回 `{ programs, refreshing, serverTime }`。`serverTime` 是后端的 Unix 时间戳（毫秒）。每项含 `program`、生效的 `settings`、`status`、`models` 和 `refreshing`。已知时附带检测时间、路径、版本、登录状态、套餐和额度窗口。`limits[].usedPercent` 是已用百分比，`resetsAt` 是 ISO 时间。每个模型都有 `id`、`profileId`、`levels` 和 `hidden`，有可用默认档位时返回 `defaultEffort`。Antigravity 用模型的 `quotaGroup` 对应额度窗口的 `group`。模型命中已用完的额度时返回 `exhaustedLimit`，与派活共用判断。页面按后端时间在额度恢复 1 秒后重新读取状态，若仍返回同一恢复时间，每隔 2 秒复查一次，最多复查两次。
- `POST /api/local-programs/refresh` 传 `{}` 检测所有启用项，或传 `{ "program": "codex" }` 指定一个。读取复用一分钟内的缓存，刷新保留旧结果，同一程序共用在途请求，完成后 750 毫秒内的手动刷新也复用结果。单次检测限时 20 秒。`unknown` 表示尚无结果，其余状态为 `ready`、`disabled`、`not_installed`、`outdated`、`not_logged_in`、`timeout` 和 `error`。
- `POST /api/local-programs/settings` 用 `{ "program": "codex", "settings": { "runPermission": "auto" } }` 替换该程序的所有覆盖项，`settings` 传 `{}` 恢复默认值。配置字段见[使用手册](guide.md#配置文件)。`POST /api/local-programs/login` 仅接受 `program`，在执行端终端运行固定的 `claude auth login`、`codex login` 或 `agy acp --login`。返回的 `opened` 表示启动了终端，登录完成后需重新检测。Run 凭据不能修改程序设置、启动登录或直接写入 `/api/agents`。Maestro 可以用 `manage_agent` 提交自定义 Agent 提案，由用户确认后保存。
- `GET /api/tasks/:id/agents/:agentId/conversation` 以 `runId` 和 `callId` 匹配指定 Run 的队列项。返回任务、状态、模型标识和可见事件。将响应的 `next` 作为下次的 `after`（相对本次派活起点的字节数），`more` 为真时继续取下一页。重试期间按最新启动记录更新模型图标。
  - 展开工具时传 `toolCallId` 和首个对应事件的 `toolOffset`，即使后续步骤复用同一工具 ID，也能读取指定调用的详情。客户端取图时在这四个标识后加 `imageIndex`，从 0 开始只计图片。图片只从本次派活的对应工具结果读取，沿用[主会话的图片检查](../src/runtime/tool-image.ts)，Run 凭据不能取图。日志路径失效或读取期间被移走时返回 404。
  - 续接时[派活服务](../src/runtime/subagent-dispatch.ts)在入队锁内检查队列和[上次进程的结算状态](../src/runtime/subagent-processes.ts)。上次进程仍在收尾时拒绝续接，结束后再将 `agent-output.log` 的当前长度写入 `queue.json` 的可选字段 `traceOffset`。首条从零读取，后续以相邻偏移分隔。旧队列缺少必要边界时省略无法归属的事件。
- `GET /api/agents/models` 等待已有探测，向 `manage_agent` 返回 `localPrograms`，只列出已启用、已登录且有可选模型的程序。模型条目提供 `profile`、编号、名称和可用强度，排除隐藏和已知额度耗尽的模型。内置子助手可在 `POST /api/agents/builtin` 中用 `settings.localTools` 配置 `browse_workspace`、`search` 和 `visit`，与 API 工具分开保存。
- 仅确认创建或修改 Agent 的 Inbox 提案时，回答可带 `agentModel`。它整体替换 `profile`、`model`、`thinking`，传 `{}` 恢复沿用，省略则按原提案保存。保存前重新验证完整定义和原文件，最终选择随 `proposalOutcome` 返回。派活若因程序不可用被拒，工具结果使用 `local_program_unavailable`。启动后按 `call.model_selected` 记录的程序和模型展示详情。
- 客户端在[已有 SSE 订阅](#断线重试与冲突)收到 `localProgram.changed` 后重新读取状态，载荷只含 `program` 和 `refreshing`。`GET /api/models?role=executor` 或 `role=reviewer` 另返 `localPrograms`，排除停用程序和隐藏模型。主对话的模型与供应商列表保持独立。`GET /api/agents` 按需在后台检测已引用的程序。隐藏模型仍可引用，只有已知停用、缺失、未登录、版本过低或下架时才提示。

[Claude](../src/local-agents/claude-probe.ts) 通过 SDK 初始化和用量控制请求读取状态，[Codex](../src/local-agents/codex-probe.ts) 向 `app-server` 请求 `account/read`、`model/list` 和 `account/rateLimits/read`，[Antigravity](../src/local-agents/antigravity-probe.ts) 通过 ACP 空会话读取模型和强度，使用版本支持的用量命令。探测使用独立临时目录和[筛选后的环境](../src/local-agents/environment.ts)，保留 `HOME`，不发送模型提示，不读取或复制登录凭据。

派活前复用一分钟内的检测结果。缺失或过期时，同一程序共用一次探测，从探测启动起最多等 4 秒。超时或状态未知时交给程序执行。停用、未安装、未登录、模型下架或额度用完时直接报错。运行中收到的额度错误在回调 Maestro 前更新缓存。

三种本机程序的运行进程继承开发环境，使用登录 shell 的 PATH，移除父会话、宿主变量和 API 密钥。选定的 MCP 服务通过 SDK 初始化消息交给 Claude，密钥保留在各服务的请求头或环境字段中。`call.model_selected` 记录 `program`、`model` 和 `thinkingLevel`。会话目录中的 `local-session.json` 保存程序、会话编号、模型和版本。返工复用原程序的会话编号，跨程序续接会在入队前被拒绝。

Codex 通过标准输入输出运行 `codex app-server`。每个运行进程持有一个会话，启动或续接后检查模型、明确指定的推理强度、目录、沙箱和审批策略，再用 `mcpServerStatus/list` 核对 Formicand 工具。HTTP 服务的令牌通过 `bearer_token_env_var` 引用，并从命令环境排除。按当前进程的 `config/read` 结果保留已有 MCP 服务名。重名时给委派服务分配会话别名，握手和工具提示使用别名，工具事件用原名。途中消息由 `turn/steer` 确认。收到 `error.willRetry` 时按已知错误类别显示固定提示，直到下一次工作进展前，同类提示只显示一次。暂停使用 `turn/interrupt`，恢复时在原线程里开下一轮。同一线程内只要执行过命令，收到正常的 `turn/completed` 后就要确认后台终端列表为空，包括暂停恢复后的新轮次。失败时，`agent-stderr.log` 只记录本地发出的协议方法、错误类别、已知短语和退出状态。

`thread/start` 和 `thread/resume` 用 `config/read` 核对工作目录及主仓库的信任记录，缺少记录时仅在可写会话的 `config.projects` 中授予信任。命名权限同时设置 `permissions` 和会话内的 `default_permissions`，以便 Codex 重载配置。可写角色在工作区、产出目录和对应的 Git 元数据目录有写权限，受保护路径另设为只读。内置 Reviewer 仅能在临时检出和产出目录写入测试结果。只有具备编辑权限的完全访问模式跳过审批。

启动时关闭 Codex 的 `notify` 和 hooks。未指定强度时在默认协作模式中清除启动时的强度覆盖，让模型使用自己的默认值。关闭继承时，临时 `CODEX_HOME` 链接原 `auth.json`、`auth.lock` 和该任务的会话存储。仅当个人配置中可能有影响本次派活的信任记录时，才另启只读查询。查询失败或超过 4 秒就继续使用隔离配置。如果没有登录文件或系统拒绝创建文件链接，就在原目录启动，通过会话配置禁用个人服务和指令，详见[本机程序设置](guide.md#配置文件)。Codex 0.180.0 的提交署名策略来自账号。关闭继承时通过子进程的 Git 环境转交原有钩子，并在创建提交前移除标准 Codex 尾注。

Antigravity 从 `agy` 1.5.1 起通过 `agy acp` 接入。探测和派活均保留 `HOME`、系统钥匙串、SSH 与文件登录选择。程序通过[文件链接](../src/platform/copied-files.ts)使用原登录文件，Windows 用同卷硬链接和目录联接。独立的 `--gemini-dir` 隔离 `config` 下的设置、迁移标记、项目信任、技能索引与 MCP 配置，以及 `antigravity-cli` 下的安装标识、状态文件、会话摘要库、内置资源、缓存、守护进程目录和工具清单。日志用 `--log-file` 指向临时目录。只有派活会把 `brain`、`conversations`、`implicit` 和 `media_cas` 接到子助手会话下的 `antigravity` 目录，供返工使用。进程结束后回收临时目录，运行进程被强杀时由后端结算清理。非默认登录目录跳过可能读取其他账号的独立额度命令。

开启继承时，临时目录引用个人技能，合并全局指令和 MCP 服务。Agent 选择的服务通过 ACP 传入，回环工具用临时 `config/mcp_config.json` 的 `timeoutSeconds` 为 `ask_main` 留足时间。启动和续接均等待命令列表与经过认证的 `tools/list`，核对模型和强度。ACP 客户端关闭文件和终端代理。关闭继承时沿用 Git 钩子，过滤标准 Antigravity 合著者尾注。

自动处理和只读角色使用原生 `default` 模式。在隔离目录的 `config/hooks.json` 注册 `PreToolUse`，由运行进程检查角色工具、文件、命令和 MCP 可见性。钩子用宿主解释器，回环凭据只写入临时文件。钩子执行失败时 `agy` 会放行，所以 `antigravity-cli/settings.json` 还启用 `toolPermission: strict`，通过 `session/request_permission` 再次检查。若拒绝导致整批终止且没有最终回复或审查结论，原会话最多连续补发两轮提示，列出拒绝和未执行的操作。可写角色的完全访问只用 `--dangerously-skip-permissions`，保留程序选择的模式。两档均不继承个人钩子。

返工优先用 `session/resume`，只有 `session/load` 可用时先排除旧会话回放。暂停发送 `session/cancel`，途中消息等当前轮结束后逐条用 `session/prompt` 发送。收到 `end_turn` 后检查错误警告、会话库本轮新增的错误步骤、未完成工具、后台命令及子代理报告。后台工作跨过轮次回复时，等程序报告后续回复完成。`usage_update` 的上下文占用不计入本轮令牌。`agent-stderr.log` 记录操作、原因类别和状态码，过滤服务端原文。仅明确的额度失败按当前模型写入额度缓存。[额度检测](../src/local-agents/antigravity-probe.ts)区分共享额度、模型和已知的模型组。检测到额度恢复后只清除本次检测开始前的对应拒绝。

### 断线、重试与冲突

- **事件订阅。** 先用 `GET /api/events/snapshot` 取得快照和 `cursor`，再请求 `GET /api/events/stream?cursor=…` 订阅 SSE。断线从已处理的游标续接。缺少有效游标返回 400，游标不属于当前序列或已过保留期返回 409，需重新取快照。联查[目录事件](../src/dashboard/catalog-events.ts)、[事件账本](../src/dashboard/event-ledger.ts)和[工作页连接](../web/assets/controllers/work-backend.js)。
- **写操作。** 支持 `operationId` 的命令丢失响应时，同一调用方用 `GET /api/operations/:operationId` 查回执。确需重发时复用原编号。版本冲突先保留草稿、重读状态，再决定怎样合并。
- **回答提问。** `POST /api/tasks/:id/human/:requestId/answer` 接受 `answer` 或按题目顺序排列的 `parts`，跳过选填题用 `null`。提案按整项作决定，MCP 密钥单独提交。请求已关闭或 Run 已更换时处理 409，见[回答服务](../src/dashboard/human-answer.ts)。
- **输入框润色。** `POST /api/composer/polish` 接收非空 `draft` 及选用的项目、模型、最近一轮正文、附件名和引用路径，返回 `{ text }`。[润色服务](../src/dashboard/prompt-polish.ts)不创建任务。断线时取消生成，[控制器](../web/assets/controllers/composer-polish.js)在失败时保留原稿。[小蚁](../web/assets/styles/composer-polish.css)跟随按钮状态，仅在润色中循环播放[动效](../web/assets/styles/motion.css)。

## 信任边界

- **本机访问。** [HTTP 入口](../src/dashboard/http.ts)检查 Host 和请求携带的 Origin，[访问控制](../src/dashboard/local-access.ts)区分宿主与会话，Run 和 Queen 链路也有各自的凭据。新接口必须按调用方检查权限。Run 凭据不能调用 `/api/node`、`/api/storage-space` 或浏览器侧栏，客户端会话不能代替宿主管理服务器配对和更新。回归见 [HTTP 边界](../test/http-boundary.test.js)和[服务器版](../test/server-edition.test.js)。
- **跨机访问。** [监听器](../src/kit/link/listener.ts)只绑定 `127.0.0.1` 和本机 Tailscale 地址。Queen 默认用 `47821`（`FORMICAND_AGENT_LINK_PORT`）。电脑需要接受直连时才监听，默认用 `47822`（`FORMICAND_COMPUTER_PORT`），端口占用时另选空闲端口。配对同一 Queen 即建立信任，移除设备后各端在收到新通讯录时断开它。
- **节点接口。** [执行节点](../src/kit/link/node-server.ts)把 Queen 的 `/node/…` 请求送到 `/api/node/…`。来自主人其他电脑的直连只能访问页面的 `/api/…`，排除 `host`、`node` 和 `session`。详见[电脑直连](#直接操作另一台电脑)。
- **桌面权限。** 渲染器没有 Node 权限，特权操作由可信 IPC 处理。桌面宿主在执行节点上处理窗口授权，Agent 不能自行授予。窗口访问设置只约束窗口操作，shell 命令仍拥有执行账户的系统权限。
- **模型凭据。** [服务器判断](../src/kit/model/model-settings.ts)比较 URL 的协议、主机和端口。跨服务器改址需要新密钥，保存、试连和列模型都要检查。从已配对设备改 Queen 地址时要求重新填写密钥。[启动时](../src/runtime/role-models.ts)若 `FORMICAND_API_BASE` 将已配密钥的连接指向另一台服务器，需同时设置 `FORMICAND_API_KEY`。新配置写入失败时恢复原密钥。日志和错误中不输出凭据或完整配置。
- **本机文件。** 选择文件、注册原件引用和打开本机目录经宿主确认归属。请求路径、操作目标和原件身份要在执行端复核，详见[附件读取](#附件读取)。

## 共享能力

### 附件读取

先判断执行端拿到的是副本还是原件引用，再区分 Agent 解析、界面预览和原件下载。三条路径分别验收。

- **保存。** [选择与拖放](../web/assets/controllers/attachment-picker.js)默认上传副本。显式引用或按住 Option / Alt 拖入时保留原件。Maestro 按上传 ID 读取，宿主通过 `POST /api/host/attachment-reference` 注册原件，读取时[重新核对](../src/kit/attachments/reference.ts)。
- **跨设备。** [Queen 附件](../agent/brain/attachments.ts)按路径读取。只有核实同机且对端声明 `local-references` 后，才能经本机通道注册原件。配对链路使用 `references/<id>`，文件副本经 `/brain/files` 分块上传。[附件草稿](../web/assets/controllers/queen-attachments.js)按设备指纹隔离。
- **解析。** `read_attachment` 在 Maestro 使用 `id`，在 Queen 使用 `path`。文本按 `offset` 续读，分页文档用 `page`。[压缩包](../src/kit/attachments/archive.ts)用 `entryStart` 列成员、`entry` 选成员，界面只下载压缩包原件。两端共用[格式识别](../src/kit/attachments/formats.ts)和[解析工作线程](../src/kit/attachments/parser.ts)。
- **预览。** [PDF](../src/kit/attachments/pdf-page-worker.ts)按页渲染，[现代 Office](../src/kit/attachments/office.ts)、[旧版 Office](../src/kit/attachments/legacy-office.ts)和[图片转换](../src/kit/attachments/image-worker.ts)使用随包组件。HEIC、HEIF、AVIF 的[文件响应](../src/dashboard/file-response.ts)用 `raw=1&display=1` 返回转换图片，单独的 `raw=1` 或 `download=1` 保留原件。
- **音视频。** [媒体脚本](../scripts/read-attachment.py)在执行端调用 Python 3.11、`ffmpeg` 和 `ffprobe`。`time` 以秒定位，`render` 抽帧。`transcribe` 另需 `pywhispercpp`、NumPy 和 `FORMICAND_WHISPER_MODEL` 指向的本地 Whisper GGML 模型。解释器默认 `python3`，可用 `FORMICAND_PYTHON` 指定。

### 浏览器与脚本

| 通道          | 改动入口                                                                                                             | 需要保持的约束                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 隔离浏览器    | [工具](../src/kit/browser/browser-tools.ts) · [读取](../src/kit/browser/browser-reads.ts)                            | 按页面与框架定位，导航后重新观察                         |
| Chrome 工作页 | [连接协议](../src/kit/browser/handoff-schema.ts) · [页面身份](../scripts/browser-handoff/extension/page-identity.js) | 保留原页和工作页的身份区分，按连接协商能力               |
| 扩展侧栏      | [桌面桥](../desktop/browser-sidebar.cjs) · [桌面会话](../web/assets/controllers/browser-sessions.js)                 | 按浏览器配置隔离，同一个 Task 共享历史，后端凭据留在宿主 |
| CUA 脚本      | [工具定义](../.pi/runtime/tools/cua-script.ts) · [调度器](../src/tools/cua-script.ts)                                | 复用已授权的通道和目标，执行预算按脚本单元计算           |

**隔离页。** 安装包使用随包 Chromium，开发环境可指定 `FORMICAND_BROWSER_EXECUTABLE` 的绝对路径。改 Playwright 时同时核对[浏览器定位](../src/kit/browser/chromium-executable.ts)、[桌面打包](../scripts/stage-browser.mjs)、[Linux 服务器浏览器](../scripts/linux-browser/stage.mjs)和许可。框架内输入分别看[点击](../src/kit/browser/frame-action.ts)、[滚动](../src/kit/browser/frame-wheel.ts)和[回执](../src/kit/browser/frame-receipt.ts)。

**工作页。** Native Messaging 在连接时协商页面身份、局部观察、原页读取和输入能力。改动时联查[授权](../scripts/browser-handoff/extension/browser-grant.js)、[原页读取](../scripts/browser-handoff/extension/source-read.js)、[控件注册](../scripts/browser-handoff/extension/element-registry.js)与[动作回读](../src/kit/browser/handoff-calls.ts)。macOS 启动桌面端时注册[通信宿主](../desktop/browser-handoff.cjs)，Windows 在[安装或升级](../scripts/browser-handoff/install.ps1)时注册。测试覆盖[协议](../test/browser-handoff-wire-schema.test.js)和[授权](../test/browser-handoff-grant.test.js)。

**恢复。** 动作已发出或结果不明时，先检查当前页面和回执再决定是否继续。重新绑定要核对 `pageId` 或 `sessionId`。定位失败查[工作页恢复](../src/tools/cua-chrome-recovery.ts)。直接工具与脚本共享[观察协议](../src/kit/browser/browser-observation.ts)，一起验证两端的读取、等待、失效引用和动作反馈。

### 跨平台行为

[窗口布局](../desktop/window-policy.cjs)和[宿主能力](../desktop/host-capabilities.cjs)决定本机如何显示。[窗口驱动](../src/kit/computer/computer-platform.ts)和授权取决于执行节点。切换电脑后重新读目标节点的 `/api/computer/status`。设计依据见[跨平台架构决定](adr/0004-desktop-platform-capabilities.md)。

| 平台        | 桌面窗口                            | 原生操作与构建要求                                                                                                      |
| ----------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| macOS arm64 | `inset`，系统按钮在左               | [Swift Helper](../src/gui/macos-helper.swift) 和 [Cua Driver](../src/kit/computer/macos-cua.ts)，核对屏幕录制与辅助功能 |
| Windows x64 | `overlay`，系统按钮在右，关闭到托盘 | build 19041+ 的安装版通过[私有管道和驱动](../src/kit/computer/windows-driver.ts)操作选定窗口                            |
| Linux x64   | `native`，系统标题栏                | 桌面端可用隔离浏览器。Queen 操作窗口另需图形会话和 [computer-use-linux](../src/kit/computer/linux-driver.ts)            |

- [窗口会话](../src/kit/computer/computer-use.ts)串行处理[观察](../src/kit/computer/computer-observation.ts)、[等待](../src/kit/computer/computer-wait.ts)和[输入](../src/kit/computer/computer-dispatch.ts)。同时核对[禁止访问的窗口](../src/kit/computer/window-blocklist.ts)、[执行权限](../src/security/execution-permissions.ts)与会话释放。文本模型可使用语义控件，截图与坐标动作依赖模型能力。
- Windows 构建 `npm run build:computer-use` 需要 Rust/Cargo 的 `x86_64-pc-windows-msvc` 工具链、MSVC 和 Windows SDK。原生动效另用 [node-gyp 构建](../scripts/build-desktop-motion.mjs)，需 Python 和 Visual Studio C++ 工具。
- 进程退出按[进程组](../src/platform/process-group.ts)处理。Windows [后台作业](../src/tools/jobs.ts)通过 [Job Object](../src/platform/windows-job-object.ts)管理进程树。排查命令结束后仍有子进程时同时看启动、身份核验和停止路径。

## Pi 命令执行适配

[命令工具选择](../src/kit/shell-tools.ts)在 Windows 为允许 bash 的角色同时提供 PowerShell，系统缺少 bash 时只提供 PowerShell。[写入目标解析](../src/tools/powershell-writes.ts)沿用受保护路径规则。搜索缺少 `rg` 或 `fd` 时查[搜索适配器](../scripts/search-tool-adapter.mjs)和内置磁盘搜索。

Maestro 和子代理的 shell 命令使用 `AI_AGENT=formicand`，长输出写入 `formicand-bash-*.log`。升级或回滚 Pi 时，同步核对 [Shell 策略](../scripts/cli-shell-policy.json)中的版本、源码哈希和替换位置。运行 `npm run build:runtime`，再跑 [shell 身份](../test/cli-shell-identity.test.js)、[会话兼容](../test/p46-session-compat-pi.test.js)和 [Pi 升级回归](../test/p46-pi-upgrade-pi.test.js)。默认能力、深路径导入和回滚注意事项见 [Pi 运行时坑点](pitfalls/pi-runtime.md)。

## 页面约定

沿用[仓库界面设计](../AGENTS.md#界面设计)。入口只装配控制器，功能状态由控制器持有。异步结果写回前核对设备、任务、草稿和导航是否仍匹配。流式渲染复用已有 DOM，保留焦点、展开状态和阅读位置。

**切换电脑。** [电脑列表](../web/assets/controllers/computers.js)从宿主接收直连状态，读取前将缓存的设备显示为离线。能否操作由直连决定。[管理连接](../web/assets/controllers/management-client.js)切换后端时按电脑隔离会话、草稿和选中项。读取附件或发送消息期间不能切换。断线后自动重连，移除当前设备后回本机。其他在线电脑只订阅目录。查看[远端电脑](../web/assets/ui/remote-computer.js)时隐藏本机专用操作，引用本机原件改为上传副本。应用角标只统计本机会话。

### 组件、排版与动效

- 复用[菜单](../web/assets/ui/menu.js)、[下拉选择](../web/assets/ui/select-menu.js)、[弹窗](../web/assets/ui/modal.js)、[确认弹窗](../web/assets/ui/confirm-dialog.js)、[搜索框和列表空状态](../web/assets/ui/list-view.js)及[短表单](../web/assets/dialogs.css)。Agent、技能和记忆设置页的范围切换、项目选择、信任和翻页由[设置列表框架](../web/assets/controllers/settings-directory.js)提供。提供明确的控件标签、图标按钮的可访问名称和键盘焦点。危险操作写清后果。
- [桌面外观](../desktop/appearance.cjs)保存偏好，[首屏脚本](../web/assets/controllers/appearance.js)在加载样式前设置 `data-appearance` 和 `data-theme`。前者保留用户选择，后者表示当前深浅色。Ecosia 和 Yuna 使用浅色控件，[配色样式](../web/assets/styles/formicand/color-themes.css)覆盖窗口、阅读区和图表的颜色。
- 颜色和浮层用 [formicand.css](../web/assets/formicand.css) 的语义令牌。字体见 [fonts.css](../web/assets/fonts.css)。界面用 `--ui-font`，正文用 `--ui-text-font`，代码块、终端和设备指纹用 `--ui-mono`。更新[字库](../web/assets/fonts/)时同步许可并测试离线加载和中英文回退。
- 默认界面正文 15 px、控件 14 px、辅助文字 12 px、栏目标题 16 px、面板和弹窗标题 18 px。回答正文 16 px、行高 26 px。调整时一并验证用户字号缩放、文件名省略和中英文混排。
- 时长用 [`--motion-*`](../web/assets/ui.css)，脚本动效在 [motion.js](../web/assets/ui/motion.js) 登记。[播放选择](../web/assets/ui/native-motion.js)决定使用 Web 或[桌面桥](../desktop/motion.cjs)。同一实例只走一种实现。隐藏、卸载和切换「减少动态效果」时停止或降级。
- 标题栏安全区和拖拽范围集中在 [desktop-titlebar.css](../web/assets/styles/formicand/desktop-titlebar.css)。在浅色和深色、1440 / 1280 与 474 / 320 宽度检查菜单位置、对比度、标题截断和横向溢出。系统按钮和面板开关另跑[桌面标题栏用例](../e2e/p45-titlebar-desktop.spec.js)。

### 自绘图标

先从[交互式图库](../design/exports/formicand-icons/index.html)选用现有图形。缺图时按[界面设计](../AGENTS.md#界面设计)登记「待补图标」。维护图库时区分两类来源。

- **通用图标。** [SVG 符号表](../web/index.html)使用 24 × 24 画布和 `currentColor` 分层，动态引用走 [icon](../web/assets/ui/icons.js)。新增图形在图库对应分组登记同名 `data-name` 和中文名。[电脑系统图标](../web/assets/ui/computer-usage.js)按系统标识选择。
- **文件图标。** [文件符号表](../web/assets/file-icons.svg)复用折角纸张和内部图形。标准版命名为 `i-type-名称`，小于 20 px 使用 `i-type-名称-small`。在 [fileTypes](../web/assets/ui/file-icons.js) 登记类别、显示名、扩展名和特殊文件名。链接、引用菜单和附件卡片共用 `fileIcon`，首次使用时加载符号表。预览和下载能力独立判断。

Formicand 品牌标记共用 `i-formicand-mark`。只有[设置页签名](../web/assets/styles/settings/page-head.css)通过 `--formicand-mark-dot` 把右上角圆点设为橙色，欢迎页和更新提示沿用文字颜色。

[本机程序标志](../web/assets/controllers/model-sources.js)在模型设置和模型选择浮窗中共用[品牌配色](../web/assets/styles/model-popover.css)。Antigravity 按明暗使用两档蓝色，独立于审查状态色。回归见[模型设置](../e2e/model-settings.spec.js)。

运行 `npm run sync:icons` 同步扩展侧栏、官网、图库和选择框背景。`npm run build:web-assets` 会先执行同步，`npm run sync:icons -- --check` 只检查差异。Queen 配对窗口和文档站各自在构建时内联所需图形。回归见[图标引用测试](../test/ui-icons.test.js)和[离线下载用例](../e2e/icon-gallery.spec.js)。

### 消息与文件预览

- [阅读列](../web/assets/styles/layout/reading-column.css)和输入框共用左右边距。[滚动条](../web/assets/ui/scrollbars.js)占用右侧留白，展开过程时消息与附件保持原宽。见[宽度回归](../e2e/conversation-width.spec.js)。
- [输入补全](../web/assets/controllers/composer-menu.js)按光标和查询选择引用。发送后按消息 ID 或上传 ID 合并[正式消息](../web/assets/controllers/session-catalog.js)。失败内容回到所属草稿。恢复历史时核对[消息折叠](../web/assets/controllers/conversation-user-text.js)、[代码块复制](../web/assets/ui/code-blocks.js)和[未读状态](../web/assets/controllers/session-attention.js)。
- 网页来源从成功的 `visit` 中[提取](../src/kit/web/visit-source.ts)，[来源列表](../web/assets/ui/reply-sources.js)按本轮读取顺序去重。正文链接与来源共用[预览队列](../web/assets/link-previews.js)，站点图标失败时保留原链接和标题。预览队列按像素判断图标要不要垫底：自带底色的图标在来源列表里铺满圆形，深色主题下只给看不清的深色图标垫浅色底，圆底镂空的只透出镂空处。
- [文件面板](../web/assets/controllers/artifact-controller.js)共用[格式分派](../web/assets/controllers/artifact-preview-content.js)、[文内查找](../web/assets/controllers/reader-search.js)和[阅读位置](../web/assets/controllers/reading-position.js)。查 HTML 隔离看 [preview-html](../web/assets/controllers/preview-html.js)，查 Word / Excel 排版看 [office-preview](../web/assets/controllers/office-preview.js)，查切换文件后显示旧内容看[预览请求](../web/assets/controllers/preview-requests.js)。

### Queen 交互回复

仅 Queen 的 [Markdown](../web/assets/markdown.js) 启用交互块。普通会话和普通 JSX 围栏仍展示代码。模型通过 [ui_reference](../agent/brain/ui-reference.ts) 按需读取用法。

- `ui` 使用严格 JSON。[渐进解析](../web/assets/genui/spec.js)展示已完整的组件，围栏结束后才允许发送。[渲染](../web/assets/genui/render.js)负责变量、表达式和图表，新增组件写在[展示](../web/assets/genui/parts-display.js)或[控件](../web/assets/genui/parts-control.js)里。定稿、换主题和恢复历史时，[视图](../web/assets/ui/genui-blocks.js)保持区块身份与控件值。
- `POST /brain/messages` 可随消息提交 [choice](../agent/brain/incoming.ts)。按原回复、区块和按钮组去重。排队中用 `pendingChoices` 同步，出队后随 `message.source.choice` 持久化。重连时先恢复已选记录，再对照队列。
- `queen-jsx` 仅作本地演算。[沙箱](../web/assets/genui/jsx-sandbox.js)在完整围栏可见时启动 [Worker](../web/assets/genui/jsx-worker.js)。解析和 QuickJS 执行都在 Worker 中，虚拟机不调用宿主。[页面](../web/assets/genui/jsx-dom.js)只创建允许的元素和属性，演示不能给 Queen 发消息。

修改交互块时跑[组件测试](../test/genui.test.js)和[浏览器用例](../e2e/genui-interactive.spec.js)，覆盖流式定稿、联动、重连、键盘和隔离。

## 日常修改流程

1. 从[代码地图](#代码地图)确认复现路径、负责模块、直接消费者和已有测试。跨目录修改读各自的 `AGENTS.md`。先复现，再修改负责该行为的模块。
2. 持久格式、HTTP、事件和 IPC 改动同时核对写入端、读取端和旧数据。明确迁移与恢复策略。异步行为检查取消、重复送达、迟到结果和退出恢复。
3. 按[改动范围](#检查命令)选择检查，按[文档约定](#文档约定)更新对应说明。提交时写清问题与结果、影响模块、实际命令、失败、跳过和未验证范围。

### 跨平台改动的分工与交接

共享业务逻辑和页面只维护一份实现。系统差异放在桌面宿主、平台工具或驱动里。纯策略测试可在任一支持的开发环境运行，安装包在目标系统和架构构建。

交接时确认接收方能取得同一提交，记录 SHA、平台、架构、命令、产物和结果。标题栏、权限、输入、签名、安装与升级在具备对应能力的环境验证。覆盖表见[桌面平台覆盖](testing.md#桌面平台覆盖)。

## 检查命令

默认从最贴近改动的测试开始。用例筛选、隔离方式和专项测试见[测试指南](testing.md#日常跑测试)。

| 验证场景           | 运行方式                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| 仅修改文档         | `npm run check:docs` 和 `npm run format:check`，检查本地链接、锚点和改动文件的格式                      |
| 指定行为           | `npm run test:unit -- --file test/artifact-store.test.js`。可重复 `--file`，也可改用 `--match artifact` |
| 日常行为改动       | `npm run verify` 构建运行时和 Web，执行静态检查与发版执行器自测                                         |
| 大范围改动或发版   | `npm run verify:full` 完整构建，执行静态检查、执行器自测和确定性 Node 回归                              |
| 页面或桌面流程     | `npm run test:browser` 完整构建后运行 Playwright                                                        |
| 已构建的桌面目录包 | `node scripts/desktop-smoke.mjs --basic` 在当前系统做冒烟检查。macOS 扩展验收用 `npm run test:desktop`  |
| 发布验收           | `npm run test:release -- --list` 列出分组、平台要求和手工项，再按[发版验收](testing.md#发版验收)执行    |

[verify](../scripts/verify.mjs) 的轻量和完整模式都可加 `-- --list` 预览步骤。`npm run check:source` 检查私有配置、凭据、个人路径和生成文件。

`npm run test:release` 默认复用确定性用例。用 `npm run test:release -- --native` 加入当前系统的原生测试，追加 `--packages` 构建当前平台安装包。真实模型、系统授权和干净安装分别记录证据。

### Lint 规则

单独运行 `npm run lint` 或 `npm run check:extensions` 前先运行 `npm run build:runtime`，让 Pi 扩展引用的类型与源码一致。`npm run check:js` 的文件范围见 [tsconfig.checked-js.json](../tsconfig.checked-js.json)。

[ESLint](../eslint.config.mjs)检查依赖方向、丢弃错误、无效条件、多余断言和异步误用。只有 `ENOENT` 才按文件缺失处理，可用 [whenMissing](../src/platform/missing-file.ts)。解析错误与权限、I/O 故障分别处理。后台错误没有调用方接收时写日志。[例外基线](../eslint-suppressions.json)保持为空，必要的逐处例外写明依据。

[格式检查](../scripts/format.mjs)默认选中相对 HEAD 的已暂存、未暂存和未忽略的新文件。在干净工作树上设置 `FORMAT_BASE` 以检查基线到 HEAD 的变动。例如，检查最近一次普通提交可用 `FORMAT_BASE=HEAD^ npm run format:check`。全仓检查用 `npm run format:check:all`。

## 分支和合并

长期分支为 `main`。功能和修复使用临时分支，合并用 `git merge --no-ff`。核对合并结果与验证过的内容，重新构建。临时分支的合入与清理见[贡献约定](../CONTRIBUTING.md)和[本地验证与交付](../AGENTS.md#本地验证与交付)。用户版本由固定 tag 和 Release 标识。

[常规 CI](../.github/workflows/test.yml) 在 PR 和推送到 `main` 时执行桌面策略测试与 `npm run check:ci`。[桌面冒烟](../.github/workflows/desktop-smoke.yml)按路径、计划或手动触发，在三种目标系统检查目录包。Windows 另验安装路径和代码更新回退。

## 打包和发布

Claude SDK 使用本机的 `claude`。[npm 覆盖项](../package.json)以无可用版本的范围排除 SDK 声明的每个可选平台包。`package-lock.json` 里 SDK 条目的 `optionalDependencies` 也要去掉，否则 npm 11 的 `npm ci` 会报 `Missing … from lock file`。升级 SDK 后重新检查这两处，锁文件中不应出现 `claude-agent-sdk-*` 平台包，并分别用 npm 10 和 npm 11 运行 `npm ci`。桌面和服务器版共用[排除规则](../scripts/unused-files.cjs)防止打包残留副本，保留其他包的可选依赖。

先确定要验证的是本地目录包、安装与升级，还是公开发版。各平台在目标系统和架构上执行 `npm ci`。支持范围以[安装说明](../README.zh-CN.md#安装)和对应版本的验收记录为准。

### 桌面包

`npm run desktop:pack` 在 `.tmp/release/` 生成目录包。`npm run desktop:dist` 生成当前系统的分发文件。命令分派见 [package-desktop.mjs](../scripts/package-desktop.mjs)。

| 目标        | 目录包入口                   | 分发文件                                               |
| ----------- | ---------------------------- | ------------------------------------------------------ |
| macOS arm64 | `mac-arm64/Formicand.app`    | `release/` 下的 DMG、主应用与 Queen 各自的更新 ZIP     |
| Windows x64 | `win-unpacked/Formicand.exe` | `.tmp/release/` 下的 NSIS 安装程序，组合安装包需另构建 |
| Linux x64   | `linux-unpacked/formicand`   | `.tmp/release/` 下的实验版 AppImage                    |

**macOS。** [测试标识](../scripts/mac-package-identity.mjs)用于 `desktop:pack`、未设置 `RELEASE_TAG` 的 `desktop:dist` 和单独执行的 `npm run agent:package:mac`。测试 DMG 中两个应用分别显示为 Formicand Test 和 Formicand Queen Test。测试标识不隔离数据，另设 `FORMICAND_DESKTOP_DATA` 和 `FORMICAND_AGENT_HOME`。

`npm run desktop:install` 会替换并启动本机主应用，保留正式标识，默认目标为 `/Applications/Formicand.app`。指定其他位置可追加 `-- --destination "$HOME/Applications/Formicand.app"`，父目录须已存在。[安装器](../scripts/install-mac.mjs)在同卷暂存，检查签名、版本和[进程归属](../scripts/mac-install-runtime.mjs)，等工作空闲再切换。新窗口及后端就绪后才清理旧包，启动失败时尝试恢复。该命令不打包 Queen。

**Windows。** 在 `npm run desktop:dist` 后运行 `npm run agent:package:windows`。[组装脚本](../scripts/package-windows-setup.mjs)生成主应用与 Agent 二合一的 `Formicand-<版本>-win-x64-setup.exe` 和 Agent 独立安装包 `formicand-agent-<版本>-win-x64-setup.exe`。主应用的 `-win-x64.exe` 供单独安装和完整更新使用。发布页的下载表同时列出三者。主应用优先用系统自带的 `tar` 解压。系统的 `tar` 不支持 LZMA 时改用 NSIS 插件，目标目录为空就直接解压到位，非空才先解压到临时目录再复制。改动安装流程时同步检查 [NSIS](../scripts/windows-nsis/)、[Agent 安装](../scripts/windows-setup/install-agent.ps1)与[浏览器宿主注册](../scripts/windows-browser-handoff.nsh)。

三个安装包共用一个[安装窗口](../scripts/windows-setup/window.cs)，设计稿在 `design/formicand.pen` 的「Windows 安装界面」页。双击安装包（不带任何参数）时，[接入脚本](../scripts/windows-setup/window.nsh)释放并打开窗口，窗口再用 `/S` 重新运行同一个安装包，二合一另加 `--only=formicand` 或 `--only=queen`，一次装一个。自动更新、`/S` 和 `/D=` 带参数，不经过窗口，窗口打不开时退回 NSIS 自己的页面。改动时注意以下几点。

- **安装位置**由窗口用 `/D=` 传给安装包，放在最后且不加引号。二合一传两个应用的上级文件夹，单独包传应用自己的文件夹。不带 `/D=` 的安装和更新沿用注册表里 `InstallLocation` 记的位置。
- **移动位置**先在新位置装好并核对，再删旧的，中途失败就留在原处。快捷方式、任务栏固定、登录启动、PATH 和浏览器登记都要跟着改。其他代码要找已安装的应用时，读注册表，不要假定默认位置。

- **进度**取安装进程及其子进程实际写入的字节数，与打包时记下的解压后大小和临时文件大小相比。空间检查用同一组数字。
- **失败原因**由退出码和日志说明。11 表示程序没停下来，其余提示查看 `%TEMP%\Formicand-setup.log`。安装脚本新增失败分支时，用 `formicandSetupLog` 写明原因。
- **编译**由[构建脚本](../scripts/build-setup-window.mjs)调用系统自带的 C# 5 编译器完成。界面字体从桌面端的字库转成 TrueType，只保留窗口源码里出现的字。
- **看界面**时运行 `build\formicand-setup-window.exe --render=<目录>`，把中英文、深浅色的每个状态画成 PNG。[点击验收](../scripts/windows-setup-window-smoke.ps1)在干净的 Windows 上选位置安装、移动、更新再卸载，逐步截图，CI 会对主应用单独包运行一次。加 `-Previous <旧版安装包>` 改为从旧版移动。

**依赖与许可。** 主应用按[依赖清单](../scripts/package-dependencies.mjs)归档 JS 包。Pi、原生组件和外部工具需要保留可访问的真实路径。依赖里运行时用不到的文件统一写在[裁剪清单](../scripts/unused-files.cjs)，桌面、Queen 和服务器版共用。往清单里加规则前，先确认没有代码引用这些文件。随包浏览器的语言包全部保留，网站靠它得知系统语言。检查桌面与 Queen 各自的运行时依赖、随包浏览器及[第三方声明](../THIRD_PARTY_NOTICES.md)。

### 服务器版与命令安装的 Queen

在 Linux x64 / arm64、macOS arm64 或 Windows x64 上依次运行以下命令。

```sh
npm run build:runtime
npm run build:web-assets
npm run server:package
```

[打包脚本](../scripts/package-server.mjs)默认同时打出 [formicand-server](../scripts/stage-server.mjs) 和 [formicand-agent](../scripts/stage-agent.mjs)。只打一个可追加 `-- formicand-server` 或 `-- formicand-agent`。产物和 SHA-256 在 `.tmp/release/`，Windows 为 ZIP，其他平台为 tar.gz。包中包含 `node/` 与 `app/`，Windows 还带[守护程序](../src/kit/install/native/windows-keeper.cs)。

- **安装。** 服务器版的 [sh](../scripts/server-install.sh) / [PowerShell](../scripts/server-install.ps1) 和 Queen 的 [sh](../scripts/agent-install.sh) / [PowerShell](../scripts/agent-install.ps1) 复用[安装逻辑](../src/kit/install/setup.ts)与[版本目录](../src/kit/install/versions.ts)。安装脚本可用 `FORMICAND_VERSION` 或 `FORMICAND_AGENT_VERSION` 指定版本。已有同产品桌面版时先核对安装与数据归属。
- **常驻。** [Linux](../src/kit/install/systemd.ts) 用 systemd 用户服务，[macOS](../src/kit/install/launchd.ts) 用 LaunchAgent，[Windows](../src/kit/install/windows.ts) 用登录启动的守护程序。服务重启要允许接管执行中的任务。卸载移除程序、命令和服务，保留用户数据。
- **升级。** [更新器](../src/kit/install/updater.ts)核对更高版本、平台和校验值，等待空闲再切换。命令安装先执行新版 `self-check`，保留 `previous`，切换 `current`。排查反复崩溃时对照[试运行记录](../src/kit/install/trial.ts)、[服务恢复](../src/kit/install/supervisor.ts)和[数据格式](../src/server-edition/data-format.ts)。服务连续运行两分钟后确认新版本。数据格式已变化时禁止自动退回旧版本，见[升级回归](../test/update-trial.test.js)。

### 品牌图标校验

[主应用](../web/assets/brand/formicand-icon.png)与 [Queen](../web/assets/brand/queen-icon.png)各用一张透明背景的 1024 × 1024 PNG 母版。应用图标的验收对象是最终分发文件。界面内的 SVG 见[自绘图标](#自绘图标)。

- [Mac 校验](../scripts/mac-release-icons.mjs)从母版重建 ICNS，读取最终 DMG 和两份更新 ZIP，核对应用标识、`Info.plist` 与实际图标。构建记录保存母版和 ICNS 的 SHA-256。上传前与发版提交再次核对。
- [Windows 和 Linux 校验](../scripts/desktop-release-icons.mjs)读取安装程序的全部图标尺寸及 AppImage 的桌面入口、图标链接与 PNG。Windows 组合包使用主应用图标，Agent 独立包使用 Queen 图标。

### 发版步骤

1. **定范围。** 按[贡献约定](../CONTRIBUTING.md#pr审阅与发布)和[发版验收](testing.md#发版验收)核对支持平台、通过项、失败项及待验收项。已公开的 tag 和附件保持不变，任何分发内容变化都用更高版本。
2. **更新文档和版本。** 对照上一公开版本到当前候选的变化，按[交付约定](../AGENTS.md#本地验证与交付)更新[产品说明技能](../.pi/skills/formicand-docs/SKILL.md)。将 `VERSION` 设为本次版本号（不带 `v`），用 `npm version "$VERSION" --no-git-tag-version` 同步清单和锁文件，连同代码、文档提交。
3. **启动构建。** 把通过检查的提交推送到 `main`，再手动运行[发版工作流](../.github/workflows/release-mac.yml)：`gh workflow run release-mac.yml --ref main -f version="$VERSION"`。默认构建所选分支的最新提交，指定其他提交时加 `-f commit=<完整提交号>`。[元数据校验](../scripts/release-metadata.mjs)要求填写的版本、包版本、锁文件与检出提交一致。`0.x` 和含预发布后缀的版本标为 Pre-release。
4. **生成草稿。** 草稿只记录提交号，[不打标签](../AGENTS.md#持续集成与发布)。GitHub 上已有这个版本的标签但没有公开版本时，工作流会停下并提示删除。默认构建全部平台，加 `-f all_desktop=false` 只构建 Mac。工作流核对各平台构建记录和校验值，再由[草稿脚本](../scripts/release-draft.mjs)上传。内部 Mac 测试另用 [Internal Mac package](../.github/workflows/internal-mac.yml)。
5. **复核后发布。** 检查草稿的版本、Pre-release 标记、附件、签名与校验文件、升级步骤和已知限制。发布前从草稿 Assets 取包验收，确认后手动发布，GitHub 会在草稿记录的提交上创建 `v<新版本>` 标签。公开版本不可覆盖。

**本地发版与草稿上传。** [release:local](../scripts/release-local.mjs) 要求工作区干净，并以当前提交构建。上传草稿前，先把该提交推送到 GitHub。`npm run release:local -- "v$VERSION"` 在 Windows / Linux 上准备当前平台的桌面附件，在 macOS arm64 上会检查并上传 GitHub 草稿。仅生成本地分发文件时用 `npm run desktop:dist`。

**签名。** Mac 测试可用 ad-hoc，公开构建要符合[签名策略](../scripts/mac-signing.mjs)。固定证书模式检查 [Formicand Release 的指纹](../scripts/mac-release-certificate.json)，使用 `FORMICAND_MAC_SIGNING_IDENTITY`，必要时指定 `FORMICAND_MAC_SIGNING_KEYCHAIN`。更换证书会影响现有安装的升级和系统授权。固定自签名、未公证的版本要明确说明。Windows 正式版校验 Authenticode 和时间戳，无证书的预发布版注明未签名。

**发布说明。** 参照仓库中的 `.github/RELEASE_TEMPLATE.md` 和[版本示例](releases/0.2.0.md)撰写 `docs/releases/<版本>.md`。「本版变化」前 1 至 3 条用于应用内展示，升级提醒和已知限制放在下载区之前。[产物脚本](../scripts/release-artifacts.mjs)用 `{{DOWNLOADS}}` 和 `{{BUILD_LINKS}}` 插入下载、源码和校验链接。已有草稿默认保留人工编辑的正文，手动选择 `replace_notes` 才会覆盖。

### 桌面更新与回退

[版本选择](../desktop/release-updates.cjs)只提示更高的已发布版本，含预发布版。[更新偏好](../desktop/update-preferences.cjs)记录自动下载和跳过版本。安装前核对任务空闲状态。

- [Mac 更新](../desktop/mac-release-update.cjs)检查安装位置、版本、校验值和签名身份。不能安全替换时引导到发布页。
- Windows 运行时指纹兼容时可用[代码包](../scripts/windows-code-package.mjs)更新，另查 [CAB 下载和校验](../desktop/windows-code-update.cjs)与[试运行状态](../desktop/windows-release-state.cjs)。版本指针按桌面数据目录区分。新版连接后端并确认输入界面就绪后才清理上一版，试运行失败回退。系统可能显示基础安装版本，应用「关于」显示运行中的代码版本。
- Linux 核对 AppImage 及更新元数据。平台支持、签名和原生安装结果分开记录。

## 文档约定

每条规则只在一处维护，其他文档用相对链接引用。修改功能、命令、配置、路径或接口时，在同一改动里按最终实现更新说明和示例，删除失效步骤。示例使用占位符和通用路径。未完成范围与下一步留在开发记录。

- **产品操作** 同步[中文](guide.md)和[英文](en/guide.md)手册及[产品说明技能](../.pi/skills/formicand-docs/SKILL.md)。浏览器、窗口操作、CUA 脚本与恢复的英文正文保留在 [docs/en/README.md](en/README.md#built-in-capabilities)，确保安装态的技能可以读取。
- **开发和测试** 只维护中文标准。代码地图写清「改哪里、谁调用、跑哪个测试」。参数、默认值和平台差异优先链接实际实现。测试步骤写在[测试指南](testing.md)，可复现的环境问题写进[坑点索引](pitfalls/README.md)。
- **架构选择** 影响长期兼容性的决定写入 [ADR](adr/)，被取代的决定和删除的文档记在[架构决定历史](adr-history.md)。
- **新增、移动或删除文档** 同步[文档登记表](../AGENTS.md#文档)、[文档入口](README.md)和受影响的链接。核对[链接检查范围](../scripts/check-docs.mjs)及[站点导航](site/navigation.mjs)。改动安装包内的阅读入口时，运行[随包指南回归](../test/shipped-guides.test.js)。

文档站单独安装依赖。在仓库根目录运行 `npm --prefix docs/site ci`，然后用 `npm --prefix docs/site run preview` 本地预览，或用 `npm --prefix docs/site run build` 生成 `.tmp/docs-site/`。链接检查不执行命令示例，命令还要对照相应目录的 `package.json`、脚本和 CLI 帮助。

## 定位故障

| 现象                         | 先查                                                     | 下一步                                            |
| ---------------------------- | -------------------------------------------------------- | ------------------------------------------------- |
| 启动慢或连接不上             | 该数据目录的 `logs/desktop-startup.jsonl`                | 用同一 `attempt` 对照 `logs/backend.log`          |
| 没能移动数据                 | `logs/data-move.jsonl` 和 `<数据目录>.move/journal.json` | 按 `failed`、`cause` 和停住的阶段定位，先别删文件 |
| 切换电脑时提示离线或返回 502 | [直连状态与错误码](#直接操作另一台电脑)                  | 检查通讯录、直连端口和目标后端                    |
| 异步结果覆盖了新会话         | [页面状态](#页面约定)与导航标识                          | 核对设备、任务、草稿归属和请求返回顺序            |
| 重启后会话、草稿或附件不见了 | [实际数据目录](#数据布局)、当前设备和本机索引            | 核对任务、草稿、附件归属，保留原文件              |
| 任务卡住或恢复后重复执行     | [Run 事件、收件箱和完成条件](#进程与生命周期)            | 逐项核对派单、提问、后台命令、已读回执和进程身份  |
| 收不到更新或写入返回 409     | [游标、命令回执](#断线重试与冲突)和[目录绑定](#项目数据) | 区分订阅失效与写入冲突，再决定重取或重试          |
| 模型连不上或模型切换不生效   | [配置来源](#数据布局)、供应商、协议、模型和地址          | 区分普通启动与原请求重试，核对密钥所属服务器      |
| 文件能下载但读不了           | [副本、引用、格式和执行端依赖](#附件读取)                | 分别复现 Agent 读取、预览、下载                   |
| 合入前可用，合入检查失败     | [临时工作树依赖](pitfalls/merge.md)和实际合并提交        | 核对锁文件、构建产物、检查命令和目标分支的变化    |

**启动日志读法。** [宿主](../desktop/startup-feedback.cjs)的 `elapsedMs` 是本次连接的累计时间，`stageMs` 是距上一步的时间。依次核对 `window_ready`、`lock_acquired`、`backend_spawned`、`port_ready`、`renderer_loaded`。复用实例时查 `existing_port_ready`。新后端用 [`application_ready` 和 `port_listening`](../src/cli/backend-startup-trace.ts)区分服务装配和监听时间。升级重启从 `update_restart` 或 `update_at_quit` 追到下一次 `window_ready`，失败先看 `reason` 和 `update_failed`。
