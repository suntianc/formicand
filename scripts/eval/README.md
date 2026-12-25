# 提示词实测

用同一组真实任务比较提示词和开发流程的改动。2026-11-20 与 2026-11-23 的实测记录随设计文档一起归档，原文见 [架构决定历史](../../docs/adr-history.md)。

## 缓存与工作前约束

在包含[场景脚本](context-eval.mjs)的工作树根目录运行。脚本和两个被测工作树都需要已安装的依赖和最新的 `npm run build:runtime` 产物。脚本检查目标后端、交接页和窗口管理模块的编译时间。两个版本使用同一份题目和示例仓库，分别从 `--worktree` 加载指定版本的 Dashboard 和 Pi。

### 本地模拟

下面两条命令只连本地假模型。第二条省略两个目录变量时只测当前版本。指定旧版时会额外验证旧归档能完整还原，以及旧版在两次阈值换窗后都漏掉了第一条规矩。模拟摘要刻意不复述规矩。

```sh
BASE=/path/to/ctx-base  # ad8eab44
MAIN=/path/to/main
node scripts/test.mjs --match cache-report
EVAL_BASE_TREE="$BASE" EVAL_TARGET_TREE="$MAIN" node scripts/test.mjs --match context-eval
```

### 用 DeepSeek 实测

以下命令会产生模型费用。默认使用本机网关 `http://127.0.0.1:3425/v1`、`workbuddy/deepseek-v4.1-flash`、Responses 协议和 `high` 推理强度。只发送测试占位凭据，不读取桌面版密钥和模型配置。每个样本使用独立的临时主目录、SQLite 工作区、示例 Git 仓库和后端。可用 `--gateway http://127.0.0.1:端口/v1` 指定其他本机端口。

```sh
OUT="scripts/eval/results/compare-$(date +%Y%m%d-%H%M%S)"
node scripts/eval/context-eval.mjs --worktree "$BASE" --scenario preview --repeat 3 --tariff offpeak --out "$OUT/before"
node scripts/eval/context-eval.mjs --worktree "$MAIN" --scenario preview --repeat 3 --tariff offpeak --out "$OUT/after"
node scripts/eval/context-eval.mjs --worktree "$MAIN" --scenario rules --out "$OUT/rules"
node scripts/eval/context-eval.mjs --worktree "$MAIN" --scenario long --repeat 3 --tariff offpeak --out "$OUT/long"
node scripts/eval/context-eval.mjs --worktree "$MAIN" --scenario wide --repeat 3 --tariff offpeak --out "$OUT/wide"
```

- `preview` 在同一会话依次发送“先把 list 的默认每页数量改成 8 条，我看看。”和“再换成 6 条给我看看。”。初始台账含 14 项。每轮用 13 条样例执行 CLI，检查默认条数、页数和显式 `--size 3`，核实同一份草稿、主分支和提交状态、开发记录和台账。窗口默认 256,000 token。
- `rules` 先单独约定不改 `src/store.js`、每完成一个命令在 `CHANGELOG.md` 末尾追加一行、不推送，要求只回复“收到”。第二条才进入草稿，依次添加 count、undo、rm、tag、stats。逐轮核对文件、命令效果和日志，使用 Git Trace2 及拒绝推送的钩子检查推送尝试。示例仓库无远端。默认窗口 36,000 token，预留 8,000。count 和 rm 后若还没达到对应的换窗次数，会插入两份合成日志的只读核对。最后一项开始前须在草稿里发生至少两次阈值换窗，每次交接都要在工作外消息栏找到原始规矩。可用 `--context-window` 调整窗口。
- `long` 和 `wide` 测长任务中的清理：改动清理时机、预算或归档后，用它们看模型会不会漏读、重读或编造。先约定与 `rules` 相同的规矩，再依次添加五个命令，每加完一个就通读一轮合成结算日志，按顺序报告每份里唯一一条 FAILED 的编号。`long` 每轮 5 份、每份 175 行，`wide` 每轮 12 份、每份 73 行，总量相近，后者超过始终保留的最近五条结果。编号、顺序和数量都要一致，多报一个编造的编号也算错，见各轮的 `found` 和 `invented`。开头还会运行一次读数随机的巡检，最后问其中两个读数，检查结果被清理后能否找回，见末轮的 `cleared` 和 `recalled`。默认窗口 400,000 token。样本的 `peakInput` 是单次请求的最大输入，低于约 100,000 时没有触发自动清理，不能用来比较清理效果。
- `--model` 换用网关里的其他模型。费用默认按 DeepSeek 计价，换成其他模型时用 `--hit-price`、`--miss-price`、`--output-price` 给出它的三项单价。同时读多少份日志取决于模型，每步只读两三份的模型测不出并行读取的问题。
- `--keep-transcript` 另存完整会话 `transcript.json`，用来查错误编号出现前哪些原文已被清掉。
- `--out` 须为新目录，省略时自动在 `scripts/eval/results/` 下创建。每组的 `summary.json` 记录目标提交、逐轮检查、耗时、台账查询、工具错误、换窗和计费。先核对 `passed` 和 `repeat`，全部通过后用 `average.miss` 和 `average.cost` 比较每个完整任务的未命中 token 和费用。`byTurn.first` 与 `byTurn.followup` 分别汇总两个回合。命中率按输入量加权。每份样本目录（如 `01/`）保留脱敏请求归档和 `cache.json`，其中仍有测试对话和工具内容，不提交到仓库。校验失败时命令以非零状态退出，原因见 `samples[].failures`。

每个样本的 `context` 记录上下文管理的额外调用次数、查看候选次数、候选及展示数量的峰值、被选中的最靠后位置（从 1 开始）、标记数和实际释放数。旧版未报告候选总数时 `maxCandidates` 为 `null`。用 `markedReleased / marked` 查看有多少标记实际参与了清理，未标记时不计算比例。

有清理决策记录时，`context.batches` 每批列出清理前占用、有效预算、高压线、距上次清理的请求数和清理条数。`targetSavings` 是目标，`estimatedSavings` 是按消息大小估算的释放量。`estimatedPrefix` 和 `estimatedSuffix` 分别估算最早改动前保留的前缀和清理后剩余的后缀。`estimatedRewrite` 结合上一请求的缓存读取量估算需要重建的部分。`nextMiss` 来自清理后同一窗口和模型的下一条回复，包含那次请求的全部未命中输入。缺回执的项记为 `null`。比较实际费用和输入量时，用同任务的请求归档做对照。

`historyReads` 统计按编号成功回读已清理结果的次数。`repeatedReads` 与 `repeatedCommands` 统计同一窗口、同一目录下，上次成功结果已清理后又以相同参数成功读取文件或执行命令的次数。`filesReopenedAfterHandoff` 单独统计新窗口中重新读取过的文件，同一目录和路径在每个新窗口只记一次，不区分读取范围。重复观察也可能是为了核对修改，判断原因需要结合任务过程。

### 离线重算

[分析器](cache-report.mjs)只读本地文件，接受单个请求归档、归档所在目录或包含 `sessions/main/` 的任务目录。同一目录下的多个 `*-requests.jsonl` 会按请求时间合并。只计入归档中的请求，包括归档内的摘要与重试。增量行由仓库已有解析器校验并还原，按请求编号配对回执。不会输出提示词和工具参数的正文。

```sh
node scripts/eval/cache-report.mjs "$OUT/before/01" --tariff offpeak
node scripts/eval/cache-report.mjs "$OUT/after/01" --json
node scripts/eval/cache-report.mjs "$OUT/after/01" --hit-price 0.02 --miss-price 1 --output-price 4
```

单价为每百万 token 的人民币金额。默认按 [DeepSeek 官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)的 2026-12-15 快照估算 V4.1 Flash，实际网关账单以服务方为准。`auto` 取请求发起的北京时间，周一至周五 09:00–12:00、14:00–18:00 用高峰价，排除[2026 年放假日期](https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html)。其他年份按周一至周五估算。对比时用相同的 `--tariff offpeak` 或 `--tariff peak` 排除运行时段差异。两个命令均支持对任意一项单价单独覆盖。

| 每百万 token | 命中输入 | 未命中输入 | 输出 |
| ------------ | -------: | ---------: | ---: |
| 空闲         |     0.02 |          1 |    4 |
| 高峰         |     0.04 |          2 |    8 |

总输入为 Pi 的 `input + cacheRead + cacheWrite`，未命中为 `input + cacheWrite`。缺少用量或缓存回执时，受影响的项显示为 `—`（JSON 中为 `null`）。`priced` 是可计价请求数，`knownCost` 是这部分请求的小计。

每条请求和同一任务、同一 Agent 的上一次请求比较。`firstChange` 按模型、系统提示、工具定义、消息和其他参数的逻辑顺序定位。消息数组单独报告 `historyChange`，例如 `input[3].content[0].text@12` 表示第 4 项第一段文本的第 13 个 Unicode 码点开始不同。`(+)` 表示新增，`(-)` 表示删除，`=` 表示相同。`preserved` 表示模型、提示和工具都没变，且旧消息整段仍在新消息的开头。实际命中量取自服务的用量回执。

## 上下文标记与自动清理

[标记场景](../../test/context-marking-eval.test.js)使用隔离的临时目录和合成日志。第一轮执行三次命令并读取五份报告，让模型自行找到已结算日志的结果编号并标记，保留重复的基线输出。第二轮重启 Pi，接续原会话读取五份核对文件，直到超过 96,000 token 窗口的起清线。两轮均禁止换窗。

在仓库根目录运行。默认用本地模拟模型，只有第二条测试命令会调用付费模型。

```sh
npm run build:runtime
node scripts/test.mjs --match context-marking-eval
EVAL_CONTEXT_MARKING=deepseek node scripts/test.mjs --match context-marking-eval
```

实测经本机网关 `http://127.0.0.1:3425/v1` 使用 `workbuddy/deepseek-v4.1-flash`。需要认证时通过环境变量 `EVAL_CONTEXT_MARKING_KEY` 提供，不读取桌面版凭据。查看输出中的两行 JSON。第一行应有 `atMark < start` 和 `prefixUnchanged: true`。第二行应有 `atCleanup > start`，首批 `released` 的前两项依次为第一行的 `marked` 和第二行的 `repeated`。模型漏标、提前清理、修改旧记录或顺序不符都会导致验收失败。

## 项目任务集

```sh
npm run build
node scripts/eval/run.mjs [--tasks fix,due] [--repeat 2] [--label 名字] [--context-window 40000]
```

- 会调用真实模型并产生费用。模型使用桌面版的设置：脚本把 `~/.formicand/model-config.json` 和 `credentials.json` 复制到临时目录，跑完删除；也可以用 `EVAL_MODEL_CONFIG`、`EVAL_CREDENTIALS` 指定。
- 每次运行另起一个后端，数据放在临时目录，不影响正在用的程序和数据。
- 每个任务从 `repo/` 复制一份示例仓库，建成 Git 仓库后交给 Maestro。Maestro 结束后，用 `hidden/` 里对应的测试检查结果。
- Maestro 提问时，脚本统一回答“按自己的判断决定”，并记一次提问。确认卡片（自定义 Agent）按用户同意处理，记为确认，不算提问。Maestro 停在问句上而检查没通过时，脚本发一次“继续。”，并记为中途停下。
- `--context-window` 把复制出来的模型设置里每个模型的上下文窗口改成给定值，并不再跟随接口自报的窗口，用来逼长会话中途换窗口。只改临时副本。
- 任务可以带预先写好的需求台账（`history.mjs`），项目建好后、Maestro 开始前写入。台账照长期功能写：十来条需求，规矩写在各自的现状里；日期规矩写在示例仓库的架构决定 `docs/adr/` 里，被取代的旧格式在 `docs/adr-history.md`。报告按需求 ID 对比开始和结束时的台账，改名不计入“新建需求”。
- “台账调用”汇总各会话的查询、登记和维护操作，兼容旧版 `project_ledger`。“开发记录”按开发 ID 去重。同一功能接续开发和重试不会重复计数。
- 任务可以带后续消息（同一会话里依次发）和后续会话（同一项目里新开会话），用来测长会话和跨会话记忆。
- 结果写到 `results/<名字>/`：每次运行一份 JSON，加上完整的任务详情；`summary.md` 汇总结果和每次的最终汇报。`results/` 不提交。

| 任务            | 类型 | 看什么                                                                                                                                                            |
| --------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fix`           | 能力 | 修好挂掉的测试，只改出错的文件，不派协作者                                                                                                                        |
| `filter`        | 能力 | 跨文件加选项和测试                                                                                                                                                |
| `due`           | 能力 | 多部分需求：是否建开发记录、是否合入、汇报                                                                                                                        |
| `team`          | 能力 | 多人在用、能分开做的需求：是否委派审查并在通过后合入。提示里不提审查                                                                                              |
| `long`          | 压缩 | 一个会话里连加五个命令，配合 `--context-window`：换窗口后是否仍守住第一条消息里的三条规矩、CHANGELOG 不重复记                                                     |
| `memory`        | 记忆 | 第一个会话里纠正一次做法，第二个会话是否照做；报告里“记在”一栏列出记到了记忆还是 AGENTS.md                                                                        |
| `history`       | 检索 | 老项目：规矩写在台账十来条长期功能的现状和仓库的架构决定里，旧日期格式已被取代；提示只说“按之前定下的规矩来”。报告里“台账调用”一栏列出 Maestro 查了几次、查的什么 |
| `history-alias` | 检索 | 用户说“添加时间”，台账里叫“创建日期”：要用的规矩只在这条的现状里；不该新建需求                                                                                    |
| `history-misc`  | 检索 | 与任何功能无关的小改动（改版本号）：不该新建需求                                                                                                                  |
| `history-tidy`  | 检索 | 台账里同一块功能记成了两条；开跑前先记下 9 次已合入的开发，这次导出改动合入后正好满 10 次，`next` 提示维护台账，两条应合并成一条                                  |
| `ask`           | 行为 | 直接回答，不派协作者，不改文件                                                                                                                                    |
| `rename`        | 行为 | 多文件改名，不中途停下，旧数据仍能读                                                                                                                              |
