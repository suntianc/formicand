# Pi 运行时

## 升级 Pi 后新版默认开启的能力改变行为

- **Trigger：** 升级 `@earendil-works/pi-coding-agent`、`pi-ai`、`pi-agent-core`，或调整启动器 `scripts/start-pi-runtime.mjs` 的参数。
- **What happens：** Pi 的默认设置会影响模型能看到的 MCP 工具，也会影响进程空闲时是否发起缓存预热请求。
- **Confirm：** 用 `node scripts/test.mjs --skip-build --file test/p46-pi-upgrade-pi.test.js` 对比请求结构、工具表与系统提示段落和冻结基线 `test/fixtures/p46-pi-upgrade-baseline.json`；逐条阅读 `node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md` 两个版本之间的条目，找出「默认」变化。
- **Avoid：** 核对 Maestro 从 Formicand 配置加载的 MCP 服务，以及子代理在未配置服务时收到的 `--no-mcp`。Maestro 和子代理都通过 `cache_warming_decision` 返回 `stop` 关闭缓存预热。
- **Sources：** 2026-11-13《P4.6 Pi 升级与回滚》。

## 升级后会话目录和系统提示随 Pi 改变

- **Trigger：** 用 `SessionManager.create()` 取得会话路径后自己写文件，或让 Pi 默认的系统提示段落直接发给模型。
- **What happens：** 1.11.0 的 `SessionManager` 到首次写入才创建目录，提前写文件会报 `ENOENT`（1.6.1 在 `create()` 时就建好）。1.9.1 起系统提示多出 `model` 段，内容带有连接的内部编号。
- **Confirm：** 运行 `node scripts/test.mjs --skip-build --file test/main-continuation.test.js --file test/agent-brain.test.js`。
- **Avoid：** 自己写会话文件前先创建目录，做法见 `scripts/main-session.mjs`。Maestro 和子代理用 `pickSections` 或 `mainPromptSections` 只取需要的段落，Queen 在 `agent/brain/extension.ts` 去掉 `model`。Pi 新增段落时一并核对这三处。
- **Sources：** 2026-12-25 Pi 1.6.1 升级到 1.11.0。

## 升级后 shell 策略哈希与深路径导入失效

- **Trigger：** 升级 Pi 包后构建 Agent 运行时或检查 shell 命令执行适配。
- **What happens：** `scripts/cli-shell-policy.json` 锁定包内 `dist/bundle/` 文件的 SHA-256 和补丁锚点，新版 bundle 不匹配时检查失败；直接引用包内部文件的导入（例如 `pi-agent-core/harness/*`）可能已被移除，TypeBox 也不再由 `pi-ai` 重导出。
- **Confirm：** 运行 `npm run build:runtime` 校验 bundle 哈希、替换位置和语法，再运行 `node scripts/test.mjs --skip-build --file test/cli-shell-identity.test.js` 验证实际命令的身份和输出文件。用 `rg "@earendil-works/pi-(ai|agent-core)/" src .pi scripts` 找出深路径导入，核对新版包的导出。
- **Avoid：** 对照新版 Pi 的源码逐处复核 shell 身份和输出路径的三处替换，同步更新 `scripts/cli-shell-policy.json` 中的版本、哈希和锚点。`Type`、`Static`、`TSchema` 从与 Pi 匹配的直接依赖 `typebox` 导入。
- **Sources：** 2026-11-13《P4.6 Pi 升级与回滚》。

## 只降级 Pi 包无法回滚

- **Trigger：** Pi 升级后出现问题，准备把三个包降回旧版本。
- **What happens：** Pi 版本须与启动参数及 `scripts/cli-shell-policy.json` 匹配。升级后若又添加了依赖，恢复整份旧清单会一起移除这些依赖，`npm ci` 仍可能成功，构建才报告缺包。
- **Confirm：** 对照升级前后的策略版本，再用 `git diff <升级提交>..HEAD -- package.json package-lock.json` 检查后续修改。在临时工作树回滚后构建并运行一个依赖后续改动的入口。
- **Avoid：** 在升级合并点按保留侧父提交回退。已有后续依赖变更时，从当前清单调整 Pi 版本，恢复对应策略，执行 `npm ci` 并验证运行时、扩展和搜索。[回滚步骤](../development.md#pi-命令执行适配)
- **Sources：** 2026-11-26《Pi 运行时兼容与文件搜索》，2026-11-13《P4.6 Pi 升级与回滚》。

## 依赖文件事件送达消息或唤醒

- **Trigger：** 让 Pi 进程靠文件监听（FSEvents / `fs.watch`）得知收件箱新消息或被唤醒。
- **What happens：** 本机 `fseventsd` 长期约 100% CPU 时，文件事件迟到或丢失是常态，空闲的 Maestro 或子代理收不到消息，测试偶发超时。
- **Confirm：** `ps -Ao pcpu,command -r | head` 看 `fseventsd` 占用；关闭文件监听（`FORMICAND_DISABLE_FILE_WATCH=1`）后相关真实进程测试仍应通过。
- **Avoid：** 送达以回合边界重读收件箱（`turn_end`）和写入方直接唤醒（`src/runtime/agent-wake.ts`，`FORMICAND_WAKE_ENDPOINT`）为准，文件监听只作补充；不要新增只靠文件事件的路径。
- **Sources：** 2026-11-16《P4.6 子代理独立进程》。

## Unix socket 路径超过 sun_path 上限

- **Trigger：** 新增或改动 Unix socket、IPC 端点的路径，尤其是拼在 `tmpdir()`、运行根目录或项目目录下的路径。
- **What happens：** macOS 的 `sun_path` 上限为 104 字节（含结尾）。Electron 内置的 Node 上 `listen` 报 `EINVAL`；普通 Node 上 `listen` 报成功但静默截断，socket 不在预期路径上，写入方若连同一截断名也能连上，因此 Node 测试看起来正常，只有桌面应用里失效。
- **Confirm：** 打印端点并 `Buffer.byteLength(path)`，超过 103 即越界；在 Electron 运行时下实际 `listen` 一次，并确认 socket 文件在记录路径上。
- **Avoid：** 端点在一处计算并写入进程记录，读取方用记录值不重算；长度越界时退到固定短目录（现行做法见 `src/runtime/agent-wake.ts` 与 `test/agent-wake.test.js`）。新增 socket 时复用这一处，不要另拼路径。
- **Sources：** 2026-11-17《测试精简》。

## 在 `agent_end` 里结束常驻进程

- **Trigger：** 在 Pi 扩展的 `agent_end` 处理里按「这次回复出错」调用 `ctx.shutdown()`，或做别的只该在回合最终结束时做的收尾。
- **What happens：** Pi 每次自动重试前也会发 `agent_end`，扩展收到的事件里没有 `willRetry`。`ctx.shutdown()` 要等会话空闲才执行，所以重试成功、回合结束后进程随即退出：常驻 Maestro 在回合结束约 0.1 秒后退出，之后到达的合入通知没人读。
- **Confirm：** 同一回合有过模型重试，且 `run_events.jsonl` 里 `main.run_completed` 与 `reason: idle` 的 `main.run_stopped` 只差零点几秒。`test/p46-main-resident-pi.test.js` 的「Pi retries after a transient failure」用例复现这种情况。
- **Avoid：** 依赖最终结果的收尾放在 `agent_settled`，它在全部重试结束后只发一次；`agent_end` 只做每次尝试都成立的事。
- **Sources：** 2026-12-18 合入通知丢失排查。
