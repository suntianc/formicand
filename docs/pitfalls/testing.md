# 测试与审查环境

## 真实模型验收前产品连接未配置

- **Trigger：** 外部执行 CLI 已可用，准备从 OS UI 开始真实 Maestro/Executor/Reviewer 验收。
- **What happens：** OS 自身连接仍未配置，真实模型流程无法开始；需要在验收实例中配置产品模型。
- **Confirm：** 只读核对该实例 `/api/model-settings` 的 `configured` 与 `credentialError`，以及已有 Task/Run 是否活跃。P4 配置前 `configured=false`，配置完成后为 true。
- **Avoid：** 提前核对正确实例的模型设置入口，凭据保留在产品配置；就绪后续接已有任务，避免重复创建 Run。其余不依赖真实模型的检查可继续。
- **Sources：** 2026-11-09 P4 真实模型验收记录（原文见 [架构决定历史](../adr-history.md)）。自动就绪门禁尚未新增。

## 依赖软链接触发候选漂移

- **Trigger：** 新工作树复用依赖，将顶层 `node_modules` 设为软链接。
- **What happens：** `.gitignore` 的 `node_modules/` 匹配目录；软链接可能显示为 `?? node_modules`，固定候选检查因此拒绝继续。
- **Confirm：** 在该工作树执行 `test -L node_modules` 和 `git status --short --untracked-files=all -- node_modules`；改为正常安装的普通目录后，前者非零且后者无输出。对软链接追加 `/` 运行 `git check-ignore` 还可能报路径越过软链接。
- **Avoid：** 在本工作树执行 `npm ci`；复用时核对锁文件并使用普通目录，完成后再固定源码状态。
- **Sources：** 2026-11-07 P2 复盘与依赖恢复回执（原文见 [架构决定历史](../adr-history.md)）。

## 切换执行 CLI 后文档夹具缺库

- **Trigger：** 新验证工作树或更换执行 CLI 后运行 `test/input-files.test.js`，未显式选择已准备的 Python 环境。
- **What happens：** 新进程的 `python3` 解析到另一安装，生成 PDF/Office fixture 时出现 `ModuleNotFoundError: No module named 'fitz'`；此前执行者的通过结果和依赖并未迁移到这个解释器。
- **Confirm：** 在检查所用进程环境执行 `"${FORMICAND_PYTHON:-python3}" -c 'import sys; print(sys.executable, sys.version); import fitz, docx, pptx, openpyxl'`。缺库时非零退出；选择已准备依赖的解释器后导入成功。
- **Avoid：** 按 [Python 环境](../development.md#环境) 设置检查子进程的 `FORMICAND_PYTHON`，记录路径、版本和依赖预检结果，再运行原受影响命令。
- **Sources：** 2026-11-07 科学剪枝与 2026-11-08 P3 前置失败记录（原文见 [架构决定历史](../adr-history.md)）。P3 中测试隔离 hook 清除显式覆盖变量的问题已修复；新环境仍需准备对应解释器的依赖。

## 合入依赖后仍使用旧安装

- **Trigger：** 合入含 package/lockfile 变化的候选，在已有工作树直接构建。
- **What happens：** 新代码使用的库尚未安装；P3 首次集成报 `TS2307: Cannot find module 'pg'`。
- **Confirm：** 对照合入前后的 package/lockfile 差异及失败模块；按锁文件完成 `npm ci` 后，在同一源码候选重跑原失败检查，分别保留退出记录。
- **Avoid：** 先按锁文件运行 `npm ci` 同步依赖，再固定候选环境；依赖安装失败按具体错误处理。
- **Sources：** 2026-11-08 P3 前置失败记录（原文见 [架构决定历史](../adr-history.md)），同一 `e3086626` 候选补齐依赖后集成通过。

## Electron 运行时尚未准备

- **Trigger：** 新环境执行读取 Electron.app 内容的检查，尚未下载 Electron 二进制。
- **What happens：** npm 包已存在，测试读取 `Electron.app/Contents/Info.plist` 时出现 ENOENT。
- **Confirm：** 核对原始错误指向运行时文件；执行现有 `node scripts/ensure-electron.mjs` 后检查该文件并继续原命令，保存准备与检查结果。
- **Avoid：** 所选检查需要 Electron 运行时时先使用已有准备入口；完整桌面构建按 [开发指南](../development.md) 执行。
- **Sources：** 2026-11-08 P3 F3 记录（原文见 [架构决定历史](../adr-history.md)）；补齐前置后 desktop-dev 3/3 通过。

## 提交后格式检查没有选中文件

- **Trigger：** 在 clean 工作树提交修改后直接运行 `npm run format:check`。
- **What happens：** 默认选择当前未提交差异，输出 `No changed files to format`；已提交文件没有进入本次格式检查。
- **Confirm：** 比较默认输出与有效基线下的 `FORMAT_BASE=<变更前提交> npm run format:check`；后者应打印已提交差异的格式检查结果。先用 `git diff --name-only <变更前提交>...HEAD` 核对选择。
- **Avoid：** 独立审查已提交候选时记录并验证基线：`git rev-parse --verify '<变更前提交>^{commit}'`；按 [格式检查说明](../testing.md) 使用 `FORMAT_BASE`。未提交修改仍用默认命令。
- **Sources：** 2026-11-07 科学剪枝格式检查记录（原文见 [架构决定历史](../adr-history.md)）。

## Docker 守护进程停止后 PostgreSQL 契约成批失败

- **Trigger：** 运行 `npm run verify:full`、`node scripts/test.mjs` 或集成门禁时，Docker Desktop 没有运行或在中途停止。
- **What happens：** PostgreSQL fixture 起不来，用例报 `PostgreSQL fixture 已退出：没有输出`。停止发生在检查中途时，Node 套件只剩 1 项失败；开跑前就已停止时，失败多达 48 项。集成门禁只打印尾部汇总，看不到失败的用例名，容易误判为偶发。
- **Confirm：** 运行 `docker info --format '{{.ServerVersion}}'`，连接失败即为此原因。在同一候选上启动 Docker 后，单独重跑 Node 套件，结果应为 0 失败。
- **Avoid：** 长时间检查开跑前确认 `docker info` 成功。失败时先查看完整日志里的失败用例名，`PostgreSQL fixture` 类错误直接核对 Docker 状态，不要重复跑整轮门禁。
- **Sources：** 2026-11-11 P4.5 复盘（原文见 [架构决定历史](../adr-history.md)）。#14 集成连续两轮各失败 1 项，手动复现时失败 48 项，启动 Docker 后为 0 失败。

## 锁屏或本机系统权限改变界面检查结果

- **Trigger：** 运行涉及电脑操控设置或原生窗口的检查（如 `e2e/computer-use.spec.js`、`e2e/p45-english-catalogue.spec.js` 的设置页用例），同时屏幕锁定，或本机已授予屏幕录制、辅助功能权限。
- **What happens：** 后端返回的是本机真实状态：锁屏时提示「桌面已锁定或没有可操作的前台应用」，已授权时显示「执行主机窗口访问已关闭」，与测试预期的「不可用」不一致。改动前的基线上同样失败，容易被误认为是候选的回归。
- **Confirm：** 在同一台机器上，对基线提交运行同一用例，结果相同即为环境原因。锁屏状态可用 `ioreg -n Root -d1 -a | grep CGSSessionScreenIsLocked` 查看，有输出即为锁屏。
- **Avoid：** 原生和桌面检查在解锁的桌面上运行。新写的测试不要读取主机真实的权限或桌面状态，用 `page.route` 固定 `/api/computer/status` 等接口。`computer-use.spec.js` 已按此修复。
- **Sources：** 2026-11-11 P4.5 复盘（原文见 [架构决定历史](../adr-history.md)）。#14 集成中该用例在基线 `361b55f1` 上同样失败。

## 测试假服务器在块边界切断多字节字符

- **Trigger：** 测试里用 `for await (const chunk of request) raw += chunk` 读取 HTTP 请求体，请求中含中文等多字节字符。
- **What happens：** 每个 Buffer 块被单独转成字符串，一个字符的字节如果落在两块之间就变成 `�`（如「谱系」读成「谱���」）。请求被切成几块取决于负载，所以只在全量或高负载时偶发失败，比如 `request-recovery` 要求逐字节一致的重试检查。
- **Confirm：** 读取失败现场的差异，出现 `�` 即为此原因。单独重复运行通常全部通过。
- **Avoid：** 读取请求体使用 `request.setEncoding("utf8")`，或先用 `Buffer.concat` 拼接字节、最后统一解码。e2e/ 与 test/ 中已有的 38 处已改为前者。
- **Sources：** 2026-11-11 P4.5 复盘（原文见 [架构决定历史](../adr-history.md)），修复提交 `d38c332`。

## 遗留的无头测试浏览器推高负载

- **Trigger：** 测试中断、超时或被 kill 后，Playwright 启动的 Chrome for Testing 失去父进程继续运行，多轮之后积累下来。
- **What happens：** 机器负载长期偏高，依赖时序的用例更容易超时，表现为偶发失败。P4.5 期间积累了 58 个此类进程，最早的已运行 4 天以上，负载长期在 7–8。
- **Confirm：** `ps -Ao pid,ppid,etime,command | grep 'Chrome for Testing.app/Contents/MacOS/' | awk '$2==1'`，有输出即为遗留进程（父进程为 1）。
- **Avoid：** 没有 Playwright 在运行时，结束父进程为 1 的 Chrome for Testing 进程，再开始长时间检查。中断测试后顺手检查一次。
- **Sources：** 2026-11-11 P4.5 归档后的清理，负载降到 5–6。

## 合入失败后整轮重跑全量

- **Trigger：** 集成门禁或收尾检查中有个别用例失败，修复后重新运行整个门禁。
- **What happens：** 门禁每次都运行公共检查加全部回归命令，回归里的全量又包含各个单项，一轮约 20–30 分钟。P4.5 #14 因此跑了 6 轮，其中 3 轮失败是环境原因。
- **Confirm：** 对比失败用例与本次改动的关系，单独重复运行失败项，确认是回归、测试缺陷还是环境问题。
- **Avoid：** 失败后只单独重跑失败项，确认原因并修好后再整体合入。只改动部分模块时只跑相关测试；全量（`npm run verify:full` 加 `npx playwright test --workers=1`）只在合入 main 前或终审时跑一次，收尾复用同一提交上的全量结果。
- **Sources：** 2026-11-11 P4.5 复盘、WL-11（原文见 [架构决定历史](../adr-history.md)）。

## 替换环境开关后旧用法残留

- **Trigger：** 一张票新增环境开关或接口，另一张票删除旧的那个，例如测试中关闭 Maestro 守护的开关从 `FORMICAND_DISABLE_WATCH_SUPERVISOR` 换成 `FORMICAND_DISABLE_MAIN_GUARDIAN`。
- **What happens：** 旧名被删、新名没有补上的地方静默失效。P4.6 第一轮约 80 处测试启动的后端因此运行了守护，时序用例偶发失败，起初被当成负载问题。
- **Confirm：** `rg -n "<旧名>" src test e2e scripts desktop .pi` 应无结果，`rg -n "<新名>"` 覆盖原来每一处调用方；守护开关由 `test/removed-capabilities.test.js` 的剔除表扫描。
- **Avoid：** 工单写明「每个旧用法都要有新用法」，用 rg 全量查 `test/`、`e2e/`；改名跨票时由后一张票负责替换，并用扫描测试守住。
- **Sources：** 2026-11-13 P4.6 第一轮记录（原文见 [架构决定历史](../adr-history.md)）。

## 偶发失败未对照基线就下结论

- **Trigger：** 门禁或终审中时序类用例偶发失败，准备判定为负载、环境或既有问题。
- **What happens：** 回归也会表现为偶发。P4.6 第一轮把开关替换导致的回归误判为负载偶发；反过来，第二轮 `e2e/file-upload.spec.js:97` 若不对照，会被误当成本轮回归。
- **Confirm：** 在基线提交（`git archive <base>` 到 scratch，`npm ci` 后构建）和候选上各连跑同一用例多次（建议 ≥10 次），比较失败率与失败签名。第二轮实测 tip 约 23%、基线约 39%，签名相同。
- **Avoid：** 结论写明两边的次数、失败率和签名；基线同样失败才归为既有问题，并单独开票。只在候选上失败时按回归处理。基线同样失败只说明不是本轮引入，不说明是负载或环境：确定性失败（每次都败、签名相同）豁免前要给出一条根因证据（例如进程日志里的报错行），拿不到就单独开票，不写负载猜测。
- **Sources：** 2026-11-13 P4.6 第一/二轮记录、2026-11-17 测试精简记录（原文见 [架构决定历史](../adr-history.md)）。

## 高负载下动画帧与上传竞态用例偶发

- **Trigger：** load average 持续在 8 以上（系统进程或其他应用占用，不只是遗留测试浏览器）时运行 Playwright 全量。
- **What happens：** 依赖逐帧采样或启动时序的用例更容易失败：`e2e/p45-motion.spec.js:44` 抓不到动画中间帧，`e2e/file-upload.spec.js:97` 的上传重试按钮超时。P4.6 第二轮 finish 在负载约 10 时出现前者。
- **Confirm：** 失败时记录 `uptime`；同一提交上单独重跑失败用例，通过且本次改动不涉及对应界面，即可归为负载。仍需参考上一条对照基线。
- **Avoid：** 开跑前 `uptime` 与 `ps -Ao pcpu,pid,command -r | head` 核对负载来源，偏高时先等或关闭占用；先排除 [遗留测试浏览器](#遗留的无头测试浏览器推高负载)。失败后只重跑该用例。
- **Sources：** 2026-11-13 P4.6 第二轮记录（原文见 [架构决定历史](../adr-history.md)）。

## 改变进程生命周期的票只跑本票回归

- **Trigger：** 一张票改变进程或运行的生命周期语义，例如让 Maestro 回合结束不退出、后端停止后保留代理进程待接管、把终态事件从进程退出挪到回合边界。
- **What happens：** 本票回归集全绿，依赖旧语义的测试、夹具和界面断言在别处静默失效，到终审全量才暴露。P4.6 第三轮 #04 改成常驻 Maestro 后，终审连开三轮修复：停止与中断的旧断言、终态事件只在进程退出时写（重试成功后不显示最终回答）、每回合重读模型配置时丢失端点上限、测试只停后端留下常驻 Maestro。
- **Confirm：** 用 rg 查依赖旧语义的调用方，例如 `stopBackend`、`run_completed`、`mainRunning`、进程 `exit` 监听，逐个判断它在新语义下是否仍成立。
- **Avoid：** 派单时列出这些调用方并写进回归集；或该票集成后先跑一次全量，再派依赖它的票。
- **Sources：** 2026-11-16 P4.6 第三轮记录（原文见 [架构决定历史](../adr-history.md)）。

## 常驻 Maestro 让只停后端的测试留下进程

- **Trigger：** 测试发起真实回合（Maestro 真的跑过一轮），收尾只调用 `stopBackend` / `dashboard.stop()` 而不先关闭会话。
- **What happens：** 后端停止按设计保留代理进程以便重启后接管，常驻 Maestro（`start-pi.mjs --mode rpc`，`FORMICAND_MAIN_RESIDENT=1`）继续存活。`scripts/test.mjs` 的泄漏门因此判失败，即使 TAP 全部通过；常驻进程还可能通过 stdio 拖住测试进程直到空闲超时（约 30 分钟）。
- **Confirm：** 输出中出现顶层 `Leaked backend <pid> (FORMICAND_HOME=…)`；`ps axeww | grep FORMICAND_MAIN_RESIDENT=1` 可看到残留进程及其 `FORMICAND_HOME`。`leaked-backends.test.js` 自身沙箱里带 `#` 前缀的泄漏行是预期输出，不算。
- **Avoid：** 收尾先经产品取消路径关会话（`POST /api/tasks/<taskId>/action {action:"cancel"}`），再停后端，最后 `endAgentProcesses`；参考 `test/electron-connect.test.js`、`test/cua-script-pi.test.js`。不要放宽泄漏门。`scripts/desktop-smoke.mjs` 仍是同样形状，不在泄漏门内。
- **Sources：** 2026-11-16 P4.6 第三轮记录（原文见 [架构决定历史](../adr-history.md)）。

## 既有偶发反复卡住收尾门

- **Trigger：** 对照基线后确认某个偶发失败是既有问题，但它在合入前的全量检查里经常出现。
- **What happens：** 全量检查失败只能重跑；高负载下既有偶发的失败率远高于单独运行时的基线（`markdown-links:6` 单独连跑约 1/10，P4.6 第三轮三次全量中三次失败），每次重跑 Playwright 全量约 20 分钟。
- **Confirm：** 连续两次全量检查都被同一个既有偶发卡住。
- **Avoid：** 不再寄望重跑，尽早开票修掉；修之前先写一个确定性复现（例如 `page.route` 扣住首份响应），修复前失败、修复后通过。#22 的实测根因与票面猜测不同，以复现为准。
- **Sources：** 2026-11-16 P4.6 第三轮记录（原文见 [架构决定历史](../adr-history.md)）。
