# 开发

先读 [AGENTS](../AGENTS.md)。本页是开发标准和架构说明：环境、代码地图、进程、数据布局、接口、修改流程、检查命令、打包和发布。测试的写法和跑法见 [测试](testing.md)，上手和配置见 [产品说明](../README.zh-CN.md)。

## 环境

- Node.js ≥22.19.0、npm、Git。依赖以锁文件为准，用 `npm ci` 安装。
- Mac App 和窗口操作需要 macOS 14+、Apple Silicon 和 Xcode Command Line Tools。
- 生成附件测试样本需要 Python 3.11 和 [scripts/document-requirements.txt](../scripts/document-requirements.txt) 里的库，用 `FORMICAND_PYTHON` 指向这个 Python。

| 要开发的 | 准备     | 启动              |
| -------- | -------- | ----------------- |
| 桌面 App | `npm ci` | `npm run desktop` |

## 运行和调试

- **用隔离的数据。** 开发和测试不要碰真实的任务、模型设置和文档。设置 `FORMICAND_HOME` 换一整套数据目录，只隔离桌面数据用 `FORMICAND_DESKTOP_DATA`。
- **开发版 App。** `npm run desktop` 构建后启动 `Formicand Dev`。`npm run desktop:install-dev` 把它装成固定的 `~/Applications/Formicand Dev.app`，可以从 Finder 或 Dock 打开，读的是当前仓库的代码；仓库换了位置要重新安装。开发版和正式版共用数据目录和单实例锁，不能同时打开。
- **系统权限。** 验收屏幕录制和辅助功能时，从 Finder 或 `npm run desktop` 打开 App，不要直接执行 `Contents/MacOS/` 里的程序，否则权限会记到终端名下。每次开发运行时的身份不同，需要在系统设置里给对应的 `Formicand Dev` 条目授权。在登录钥匙串里建一张名为 `Formicand Local` 的自签名代码签名证书（或用 `FORMICAND_DEV_SIGNING_IDENTITY` 指定其他证书）后，开发运行时改用它签名，同一检出目录重建后保留授权。
- **只改页面。** 改了前端模块或样式后运行 `npm run build:web-assets` 再刷新；持续开发时另开终端运行 `npm run watch:web-assets`。改了 TypeScript 或 Swift 要重新构建并重启。
- **独立后端。** `node dist/src/cli/backend.js start|status|stop` 单独管理后端。实例信息在 `~/.formicand/runtime/backend-instance.json`，其中记着后端代码的构建号（构建时写进 `dist/src/build.json`）。同一个数据目录只会有一个后端，再启动会复用已有的那个；桌面应用打开时发现它来自别的构建（比如手动装了新版本）：同一安装位置启动的、没有任务在跑，就停掉换成新的；有任务在跑或来自另一个安装位置（如开发版和安装版共用数据目录），只在右下角提示重启，由用户决定。
- **更新源码。** 在当前开发分支运行 `node scripts/update-source.mjs . --check` 查看可用更新，运行 `node scripts/update-source.mjs . desktop` 更新并构建桌面应用。

## 代码地图

```text
scripts/                构建、打包、开发启动、测试和文档检查
scripts/eval/           模型实测。context-eval.mjs 在指定工作树运行试改和跨窗约束场景，context-activity.mjs 区分清理后回读和跨窗重读，cache-report.mjs 离线还原请求归档并按用量估价
src/cli/                命令入口：backend.ts 启动、停止和查看后端进程；server.ts 是服务器版的 formicand 命令（serve、status、pair、unpair）
src/dashboard/          后端：HTTP/SSE、服务装配、Maestro 进程生命周期、派单
src/runtime/            Pi 进程、上下文、恢复、收件箱、模型连接、配置
src/kit/                两个应用共用的能力包，不导入任何应用代码；model/ 是模型设置、连接配置、推理档位和模型目录；session/ 是上下文换窗：交接摘要请求、交接页（各应用传入自己的记录）、清旧工具结果和大结果存档，由各自的 Pi 扩展注册；清理时保留调用和回读编号，先处理已标记的结果、重复输出和能重新取得的结果，最后处理其他输出；session-history 和 history-tools 是按编号找回原文的 search_history、read_history，两个应用都装（各自传入怎么认用户的话）；另有按本机挑选命令工具（shell-tools）、找出工具调用里写到某个目录的路径（path-mentions）和拒绝按进程名杀进程（process-kill），两个应用的工具守卫共用；web/ 是联网搜索和读网页（search-services 列出 Exa、Tavily、Firecrawl、AnySearch、Keenable、DeepSeek 六家，search-settings 是两个应用共用的规则（保存输入的校验、默认开不用密钥的几家、设置页的服务列表），Exa 走 MCP，其余走 rest-search-providers，Keenable 免密钥时调用带 /public 后缀的接口并发送 X-Keenable-Title，填了密钥后改用 X-API-Key；web-tools 同时问开着的几家、按轮次交错合并并去重，一家先答后其余最多再等 6 秒；额度用完或限流的服务记进 service-rest 的小文件，到期前不再问（不填密钥的免费次数休息到世界时零点，自有账户额度一小时后再试；文件一时读写失败只在本进程记，下次再试文件）；page-reader 先在本机读网页：优先要 Markdown、像浏览器一样请求、按声明的编码解码、每次跳转和解析出的地址都拒绝内网（每一跳自己定走代理还是直连，直连在连接时查地址），用 Defuddle 留正文（page-text，放在单独的线程 page-text-worker 里跑，超时直接停掉；先去掉脚本和样式，最多处理 2MB；分框架的老网页读各个框架），读不到再按 Firecrawl、Tavily、Exa、AnySearch、Keenable、DeepSeek 的顺序选前两家可用服务；本机或服务读到的正文太短（验证页、登录页、"载入中"）都换下一家，都不行时给最长的那份；最近读过的网页记 15 分钟；长网页分段交给 Agent，每段不超过 1.8 万字（超过 2 万字的工具结果会被会话存档，Queen 打不开存档），Agent 带上一段给的 start 接着读，后面几段从记住的网页取；搜索摘要按条数分配，20 条也不超过；结果去掉密钥用 redact），memory/ 是按目录存的记忆文件和索引（Formicand 分用户级和项目级两个目录，personal Agent 只有一个），skills/ 是在给定目录里找技能、写给模型的技能目录和 load_skill，mcp/ 是 MCP 服务条目的格式校验、读写 mcpServers 文件和 {{secret:LABEL}} 密钥占位，replace-file 是先写旁边的文件再整体替换，skill-frontmatter 读技能和记忆文件开头的设置，tool 是工具的通用接口；computer/ 是窗口观察和操作（窗口会话、Mac 和 Windows 驱动、Linux 驱动 linux-driver 经 agent-sh 的 computer-use-linux（MIT，本机自装，不随包）、通用的常驻 MCP 进程客户端 stdio-tool-client、按平台装配驱动、禁止名单，以及 computer_* 工具和分派请求的 computer-requests，请求怎么送达由各应用传入），browser/ 是浏览器扩展接管的接收端、本机通信宿主和下载保存，visual-feedback 把截图交给模型（Formicand 另存进任务目录）；link/ 是设备和 personal Agent 之间的加密连接：noise.ts 用 node:crypto 实现 Noise_IK_25519_AESGCM_SHA256（Electron 没有 ChaCha20 和 BLAKE2b），用 cacophony 公开测试向量核对；local.ts 是 personal Agent 的数据目录（agentHome）和本机通道：数据目录里的 Unix 套接字或 Windows 命名管道（controlAddress），Agent 的命令和桌面端都经它向服务发请求；Windows 上同机的别的用户能抢先建同名管道，所以服务占住管道后把随机密钥写进数据目录的 control-key，命令、聊天、大脑工具和托盘窗口（windows-menu.cs）先用随机数问一次 GET /proof，按这个密钥核对答复，再在同一条连接上发请求，核对不上或 8 秒没答出来就什么都不发，服务停下时删掉 control-key；link.ts 在 TCP 上收发带 2 字节长度的消息，握手后复用多条流，每条流走一次 HTTP，http.ts 是设备一侧发请求（回复边到边转，事件流也能用），pairing-code.ts 是配对码的格式和解析（没有地址就是同一台电脑，连 127.0.0.1），client.ts 是设备一侧的配对（等主人允许）和断线后按需重连
src/kit/link/           加密连接：一台设备和 Queen 之间，以及主人的电脑两两之间，桌面、服务器版和 Queen 共用。paired-device.ts 管设备密钥（怎么保存由调用方给出）、配对记录 personal-agent.json 和保持连接：断开从 1 秒起翻倍、最长 60 秒重连，Queen 因此能随时找到这台电脑；本机 Queen 列出 local-join 才能不用配对码直接接入，POST /devices 的答复要和她数据目录里的 local-join.json 一致，防止 Windows 上别的用户抢先建同名管道冒充，再经 127.0.0.1 连上才记下；解除配对时 Queen 同时移除这台设备，当时连不上就把她记在记录的 leaving 里，后台按同样的间隔重试，重启后接着试，直到她移除为止。node-server.ts 回应经连接来的请求，两种来源分开：Queen 的连接只能走 /node/…，转给后端的 /api/node/…（src/dashboard/node-routes.ts：项目、资源占用和接活）；主人别的电脑直接连来的只能走 /api/…，转给同一个后端的同一路径，宿主、Queen 和会话用的接口除外；其他路径一律拒绝。computers.ts 是电脑之间的直连，directory.ts 读 Queen 发来的通讯录，listener.ts 是 Queen 和每台电脑共用的监听端口（只绑 127.0.0.1 和本机 Tailscale 地址）
src/kit/install/        用命令安装的 Queen 和服务器版共用的安装、常驻和升级。versions.ts 管版本目录、`current` 和命令文件，supervisor.ts 按系统选常驻方式（systemd.ts、launchd.ts、windows.ts，Windows 的守护程序源码在 native/），setup.ts 装好、退回和卸载，trial.ts 记新版本试运行时中途退出的次数，service-commands.ts 是 start、stop、restart、logs，updater.ts 查新版本、下载并换上
src/server-edition/     服务器版：没有窗口的 Formicand。queen-link.ts 让后端自己连 Queen，commands.ts 是 formicand 命令里和后端说话的部分，setup.ts 是安装时问的话，data-format.ts 读出旧版本可能打不开的几种数据现在是第几版，更新后据此决定还能不能退回
agent/                  personal Agent：常驻服务和 queen 命令（node dist/agent/cli.js，commands/ 里每类命令一个文件，usage.ts 是命令表），数据在 ~/.formicand-agent。模型、搜索、个性化说明和记忆的接口在 settings.ts：服务用它答复设备和本机命令，服务没运行时命令直接用它改文件，两边规则相同；配对、设备、更新和对话要服务在运行。Key 只从不显示的输入或管道读。queen 只给主人用：大脑进程的环境带 FORMICAND_AGENT_BRAIN=1，从它的工具里启动的 queen 一律拒绝。pair 向运行中的服务要配对码：本机长期 X25519 公钥、5 分钟内有效的一次性口令、本机 Tailscale IPv4 地址（有的软件解析不了 Tailscale 域名；没有 IPv4 时才用机器名）和连接端口，终端里同时画出二维码；在终端里运行时接着等设备请求，问主人是否允许（--wait 在输入不是终端时也等）。link-server.ts 在 127.0.0.1 和本机 Tailscale 地址上监听 47821 端口（FORMICAND_AGENT_LINK_PORT 可改，测试用 0；Tailscale 地址每 30 秒重看一次，只接受本机和 Tailscale 网段的来源）：已配对设备凭密钥直接进；带有效口令的新设备等主人在配对窗口或终端里允许（2 分钟内，同时只等一台，口令用一次就作废），之后记进 devices.json（只存公钥，devices.ts）；其他一律拒绝。设备分两种：有客户端的电脑，和握手时报 kind 为 server 的服务器；配对时记下，之后不变。服务器只能被操作和接活，它自己只能问 GET /status、读通讯录、报自己的端口和移除自己；不认识的种类拒绝连接，对方没回同样的种类时服务器也不接入（那是还不认识服务器的旧版）。设备的请求按 service.ts 的 DEVICE_ROUTES 放行，生成配对码、答复配对请求和大脑工具用的接口只给本机。GET /status 报出接口版本和功能清单（[src/kit/link/api.ts](../src/kit/link/api.ts) 的 AGENT_API、AGENT_FEATURES）：设备的接口有不兼容的改动时 AGENT_API 加一，网页里的 CLIENT_API 跟着改（测试核对两者相等）；加功能只往清单里加。GET /status 和 /update 各接口在版本之间保持格式不变，旧的一方因此总能被告知并升级。POST /devices 只在本机通道上：同一个用户的桌面端带上设备公钥和名字直接登记，不用配对码、不问主人，答复 Agent 公钥和连接端口，同样内容写进数据目录的 local-join.json（功能清单里的 local-join）；GET /devices 列设备和正在等的请求，DELETE /devices/:指纹 移除并立刻断开它的连接，POST /pairing/answer 答复；devices、devices remove <指纹> 命令走这两个接口。加密连接的两边都能发请求：设备在握手时报上 Formicand 版本和节点接口版本（NODE_API），服务据此知道它能不能接活，nodes.ts 经这条连接问在线电脑的项目（GET /nodes，只给本机通道上的大脑工具 list_nodes）；电脑睡眠后连接看着还开着，问了 15 秒没有回应、连接上也没有任何动静就断开、记为离线。大块数据分段轮流发送，不挡住同一条连接上的其他请求。directory.ts 是给每台电脑的通讯录（功能清单里的 directory）：GET /computers 是一条不断开的流，每行一份完整清单，有变化就再发一行；PUT /computers/self 报自己的直连端口，地址由服务从连接来源看出，一起记进 devices.json。GET /devices 带每台设备是否在线，GET /devices/:指纹/resources 问那台电脑的系统和 CPU、内存、磁盘占用（功能清单里的 device-resources），事件流开头和上下线时发 devices 事件。profile.ts 存主人在设置里定的头像和自定义提示词（数据目录的 profile.json；GET /profile、PUT /profile，头像是预设名或上传的小图，提示词改了大脑在当前一轮结束后重启读到，功能清单里的 profile）；GET /memory、GET|PUT|DELETE /memory/:名称 让设备查看和编辑大脑的记忆（功能清单里的 memory，大脑下次启动时读到新索引）。update.ts 是自动更新（GET /update、POST /update/check、POST /update/install、PUT /update 开关自动更新），linux-install.ts 是 Linux 装到用户目录（setup、uninstall 命令）
agent/native/           personal Agent 的原生程序：macOS 用 Swift 存取钥匙串（formicand-agent-host），从菜单栏或托盘打开的配对窗口默认尺寸为 436 × 748，并按屏幕可用空间缩放。菜单栏图标 formicand-agent-menu 点开配对窗口（agent/window/ 的页面，构建时由 scripts/agent-window-assets.mjs 从 web/index.html 按需内联共用的 Formicand 图标；从 Formicand 的样式表生成颜色、字号和动效变量（tokens.css），并带上[共用字体](../web/assets/fonts.css)、与桌面端共用的主题切换动效（web/assets/styles/theme-sweep.css：跟随系统换浅色/深色时从左上角圆弧扩散覆盖）、供应商预设和标志，模型页和 Formicand 设置里的模型组一样能选预设、检查并点选模型；经本机通道向服务要数据，打开时每 2 秒看一次已配对设备和配对请求，有请求就弹出允许或拒绝，--background 只显示图标）；Windows 用 C# 调系统数据保护，托盘程序 formicand-agent-menu.exe 从自身读取构建时嵌入的 Queen 应用图标，用 WebView2 打开同一个页面，模型列表和页面滚动条复用桌面端的 web/assets/styles/scrollbars.css 和 web/assets/ui/scrollbars.js（构建时按版本和 SHA-512 从 nuget.org 下载 WebView2 SDK，缓存在 .tmp/webview2）。由 npm run build:agent-host 编到 dist/agent/native；装好的 Formicand Queen.app 里菜单栏程序还负责拉起和看管服务（serve --browser-host：Mac 上没有可用的浏览器扩展本机通信程序时由 agent/browser-host.ts 登记一份指向自己的，Formicand 桌面版已登记且还在时不动）；Linux 用 secret-tool，没有钥匙串时（含 FORMICAND_AGENT_SECRET_STORE=file）存成只有本用户可读的文件。node dist/agent/cli.js model set|show 设置和查看模型连接，Key 不落 model.json
agent/brain/            personal Agent 的大脑：服务拉起并看管一个 Pi 进程（RPC 模式，--continue 接着 ~/.formicand-agent/brain/sessions 里最新的会话），进程崩了从 1 秒起翻倍等待后重启，换模型等当前一轮结束再重启；所有消息排队进这一个会话，外面套 <message from via at> 标明来源和时间。模型经环境变量交给 extension.ts 注册；模型 Key、MCP 密钥和搜索密钥只走服务为这个进程开的第四条管道（launch.ts 的 takeCredentials，读完就关），不进环境变量和命令行参数，因为进程启动时的环境和参数能被它自己跑的命令读到；上下文快满时用能力包的换窗交接，交接页是模型写的总结加收到的原话；不加载 Pi 自己发现的扩展、技能和上下文文件。工具包括 Pi 自带的命令行和读、改、写文件（命令从 brain/work 开始），加上能力包的文件搜索、隔离浏览器、联网搜索、读网页（search.ts：开哪几家存在数据目录 search.json，没有时开不用密钥的五家，各家密钥在钥匙串的 search-<服务>-key，DeepSeek 可沿用模型是 DeepSeek 时的 Key；连同密钥经上面那条管道交给 extension.ts；休息记录在 search-rests.json。GET|PUT /search，功能清单里的 search，改动让大脑在当前一轮结束后重启。测试用：FORMICAND_AGENT_WEB_SEARCH_SERVICES 指定只用哪几家（设置页随之不能改），FORMICAND_AGENT_EXA_MCP_ENDPOINT 换 Exa 地址、FORMICAND_AGENT_WEB_LOCAL_READ=0 不在本机读网页），memory.ts 的记忆（数据目录 memory/ 下一级，索引在每次进程启动时放进系统提示词，换窗时写进交接页），skills.ts 的已装技能（数据目录 skills/，技能目录随进程启动放进系统提示词，load_skill 读全文），mcp.ts 接已装的 MCP 服务（数据目录 mcp.json，密钥是占位，值在钥匙串里，经同一条管道交给扩展填进去）；setup-tools.ts 的 install_skill、remove_skill、add_mcp_server、remove_mcp_server 只向服务提申请（agent/proposals.ts：技能文件夹在提出时复制到 staging/，答复前什么都不改，申请只存在内存里，60 分钟过期），chat 由程序打出申请内容（proposal-card.ts），主人在 chat 里答 y/n，密钥输入时不显示、随答复直交服务；确认后服务改好、让大脑重启，再把答复作为主人的消息（via="confirmation"）发给大脑；guard.ts 对命令和文件工具拒绝点名数据目录（绝对路径、~ 和 $HOME 写法、从 work 往上的 .. 路径、本应用的名字）和按进程名杀进程的调用，已装技能可读可运行、编辑和写入工具不能改（命令行改它拦不住），不是沙箱。computer.ts 让大脑操作本机窗口和主人的浏览器：computer_* 工具经本机通道交给服务（agent/computer.ts 持有能力包的窗口会话和驱动，系统权限算在运行服务的程序名下；Linux 要有图形桌面会话（WAYLAND_DISPLAY 或 DISPLAY）并在 PATH 里装好 computer-use-linux，输入走主人的焦点和鼠标，所以打字、按键、点击和滚动前先把目标窗口切到前台并确认它拿到焦点，没拿到就不发，拖拽和菜单不支持，Formicand 和 personal Agent 自己的窗口、终端等照禁止名单不给用；一轮结束或大脑重启时交还窗口），browser_handoff 在大脑进程里开浏览器扩展的接收端（扩展弹窗里叫 Formicand Agent；Mac 的本机通信宿主目前由 Formicand 桌面版注册），上传只读 brain/work，下载存进 brain/work/visual/downloads。服务接口 GET /computer、GET /computer/status、POST /computer/<操作>、GET /brain、GET /brain/events（每行一个 JSON 的事件流，含每次用工具和申请的提出与答复）、GET /brain/history（最近 3000 个轮次事件，大脑把每轮的消息、每一步（activity.ts 把 Pi 的 turn、消息开始和结束、工具开始和结束、重试记录裁成 Formicand 对话视图读的样子，去掉签名和图片数据，工具参数和输出每段超过 4000 字截短，visit 的结果另带读到的网址和标题）、出错和结束（主人停下的带 stopped）按编号记在 brain/transcript.jsonl，事件流里的同一事件带同一编号；正在写的消息片段只在事件流里、不带编号，消息结束时由记下的完整消息替换；超过 4 MB 时只留最近、不超过一半大小的重写；启动时给上次没结束的轮次补上出错和结束，坏行和截断的半行一并重写掉）、POST /brain/files（主人发来的文件分段送进 brain/work/uploads/，文件名前加随机前缀，每段最多 1 MB、整份最多 20 MB；加密通道上一个请求积压超过 4 MB 会断开整条连接，所以分段；被拒的一段连同已收的部分一起删掉）、POST /brain/messages（可带 files，列出上传返回的路径，一条最多 10 个，带文件时文字可以为空；大脑看到的消息末尾每个文件一行 `<file path="uploads/…" size="…" />`，记录里的消息带 files）、POST /brain/stop（停下正在跑的这一轮）、POST /brain/retry（只给最近一轮出错结束的：记下 retry 事件，同一轮接着跑，大脑收到的是“从中断处接着做”，不把原消息再发一遍；功能清单里的 retry）、GET|PUT /model/thinking（推理强度：models.dev 给出的档位，没有时全部档位；主人选的存进 model.json 的 thinking，不选时有 medium 用 medium、模型不在 models.dev 里就关闭；运行中的大脑经 Pi 的 set_thinking_level 从下一次请求起生效，要从关闭变成开启或反过来时重启；功能清单里的 thinking）、GET /proposals、POST /proposals、POST /proposals/:id/answer，chat 命令走这几个接口，Ctrl+C 停下这一轮
src/tools/              文件、命令、后台任务等工具的实现（联网在 src/kit/web/）
src/workspace/          任务数据、附件、产出物、项目和项目数据服务
src/storage/            事件文件、文件锁、项目数据库适配
src/domain/             领域类型
src/gui/、src/security/ 窗口操作的原生小程序和执行权限（窗口操作、浏览器接管和隔离浏览器的代码在 src/kit/）
src/kit/browser/        隔离页由 browser-use 管理，frame-action、frame-wheel 和 frame-receipt 管理嵌套点击。handoff-schema 和 observation-format 供两个应用的扩展工具共用
scripts/browser-handoff/extension/  两个平台共用的浏览器扩展，element-registry 管理工作页引用和续读，observation-regions 查找区域，_locales/ 保存界面翻译。browser-extension/ 保留 macOS 加载入口
scripts/browser-handoff/extension/sidebar*.js  扩展侧栏、标签页及选文采集、原文定位。sidebar-worker 管理浏览器窗口与桌面端的连接
desktop/browser-sidebar.cjs、src/kit/browser/sidebar-bridge.ts  本机桌面会话与扩展间的双向通信，桌面端只转发固定的侧栏操作
src/dashboard/browser-sidebar.ts、src/runtime/browser-pages.ts  浏览器会话归属、Maestro 消息投递、网页摘录与引用编号
web/assets/controllers/browser-sessions.js  桌面会话的网页引用和返回浏览器操作。project-controller 管理浏览器分组
desktop/browser-handoff.cjs、scripts/browser-handoff/install.ps1  注册 Chrome 应用商店版和随包扩展的本机通信宿主
scripts/windows-browser-handoff.nsh  Windows 安装和升级时调用 install.ps1 注册浏览器宿主，卸载时清理本安装的注册项；安装、卸载前停止从安装目录启动的进程（包括退出窗口后常驻的后端），卸载有文件删不掉时保留卸载登记并返回失败
scripts/windows-nsis/installer.nsh  Windows 桌面安装器，构建时由 split.mjs 拆分 7z，安装时由 extract.ps1 并行解压到目标卷
scripts/windows-nsis/installSection.nsh  空目录首次安装跳过进程检查，其余情况停止本安装的进程
scripts/windows-setup/  Windows 组合安装包与 Agent 独立更新包共用的 NSIS 脚本，install-agent.ps1 校验归档、按组件更新并在替换失败时还原旧版
scripts/windows-code-package.mjs   生成 Windows 快速更新的应用代码归档和运行时指纹
desktop/personal-agent.cjs         桌面这一侧的 Queen 连接：用系统密钥存储加密设备密钥，配对和连接都由 src/kit/link/paired-device.ts 做；主窗口带本窗口凭据请求 /personal-agent/…，由宿主经加密连接转发；/personal-agent/computers/<设备指纹>/api/… 不经 Queen，直接发给那台电脑，各台电脑通不通经 formicand:personal-agent-computers 推给页面。IPC formicand:personal-agent 查状态、配对、看本机有没有在运行的 Queen、直接接入本机 Queen、取消、解除，记录或密钥不能用时重置；等对方主人允许时经 formicand:personal-agent-pairing 把截止时间、对方指纹和机器名发给页面核对
desktop/windows-code-update.cjs    在后台校验和准备 Windows 应用代码更新
desktop/windows-release-state.cjs  激活版本，确认渲染器和后端就绪，恢复未通过试运行的版本
scripts/package-dependencies.mjs   Mac、Windows 主应用共用的按包 ASAR 归档与模块入口
scripts/mac-package-dependencies.mjs  Mac 主应用和 Queen 的依赖裁剪规则，主应用签名前归档
scripts/windows-package-dependencies.mjs  Windows 目录包校验、归档及代码更新包入口
scripts/mac-package-identity.mjs   Mac 主应用与 Queen 的测试包和正式包标识、显示名称
scripts/mac-application.mjs        Mac 主应用目录打包、签名和版本验证
scripts/mac-release-icons.mjs      按品牌母版核对 DMG 和两个更新 ZIP 的图标
scripts/desktop-release-icons.mjs  读取 Windows 安装程序和 Linux AppImage 中的实际图标
scripts/release-artifacts.mjs      根据产物清单和 .github/RELEASE_TEMPLATE.md 生成发布说明
scripts/release-draft.mjs          校验 GitHub 草稿并上传已核对的附件
scripts/install-mac.mjs            本机安装主应用，同卷暂存、替换和回滚
scripts/mac-install-runtime.mjs    核对进程归属、空闲停机和新窗口就绪
src/kit/computer/computer-platform.ts 按平台装配窗口驱动
src/platform/           平台相关的小工具
.pi/extensions/         Pi 扩展入口
.pi/runtime/            Pi 生命周期装配、进程命名和按领域分的工具
.pi/runtime/tools/jobs.ts  Maestro 按需加载的后台命令工具，结束通知由 .pi/runtime/main-jobs.ts 处理
.pi/skills/             随产品附带的技能
web/                    桌面渲染器页面：原生 ES modules
desktop/                Electron 主进程、preload、凭据加密、退出保存
test/                   Node 行为、协议和生命周期测试
e2e/                    渲染器（Chromium）和 Electron 用户流程测试
```

构建产物在 `dist/`、`build/` 和 `.tmp/`，改源码后重新构建，不要直接改产物。

要改某个行为时从这里找起：

| 要改的                     | 先看                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Maestro 的提示词和上下文   | [Pi 入口](../.pi/runtime/extension.ts)、[交接页](../src/runtime/session-handoff.ts)、[会话笔记工具](../.pi/runtime/tools/session-history.ts)、[结果清理](../src/kit/session/context-windows.ts)、[候选筛选](../src/kit/session/context-review.ts)、[保护规则](../.pi/runtime/session-context.ts)                                                                                                                                                                                                              |
| 新增一个 Maestro 工具      | 按领域放进 [.pi/runtime/tools/](../.pi/runtime/tools/)，再登记到 [capabilities](../.pi/runtime/tools/capabilities.ts) 的核心工具或某个工具组；跨 Run 恢复见[会话工具选择](../src/runtime/task-tool-selection.ts)                                                                                                                                                                                                                                                                                              |
| 文件搜索                   | [Maestro 搜索工具](../.pi/runtime/tools/file-search.ts)、[Queen 搜索工具](../agent/brain/file-search.ts)、[FFF 索引](../src/runtime/indexed-file-search.ts)、[磁盘搜索](../src/kit/search/file-search.mjs)、[Pi 搜索命令](../scripts/search-tool-adapter.mjs)（macOS 和 Linux 优先用 PATH 中的原生 rg、fd，缺少时安装 Pi 适配脚本）                                                                                                                                                                           |
| 派单、子代理角色和工具     | [coordination](../.pi/runtime/tools/coordination.ts)、[子代理后端](../src/dashboard/subagent-backend.ts)、[进程结算](../src/runtime/subagent-processes.ts)                                                                                                                                                                                                                                                                                                                                                    |
| 需求台账、开发、审查、合入 | [查询、登记与台账维护](../.pi/runtime/tools/project-ledger.ts)、[试改和正式开发](../.pi/runtime/tools/project-development.ts)、[Direct 工作树](../src/dashboard/direct-workspace-service.ts)、[项目数据服务](../src/workspace/project-data-service.ts)、[目录绑定](../src/workspace/project-bindings.ts)                                                                                                                                                                                                      |
| 模型连接和请求重试         | [连接测试](../src/kit/model/connection-test.ts)、[后端直连](../src/runtime/role-completion.ts)、[模型声明](../src/kit/model/model-profile.ts)、[原样重试](../src/runtime/main-request-retry.ts)、[请求快照](../src/storage/main-request-store.ts)、[推理档位](../src/kit/model/model-levels.ts)（[models.dev 资料](../src/kit/model/models-dev.ts)）。[模型客户端](../src/kit/model/model-client.ts) 让模型列表、连接测试和推理请求的 `User-Agent` 带上 `Formicand/版本` 或 `Formicand-Queen/版本`            |
| 配置项                     | [config](../src/runtime/config.ts)、[runtime-settings](../src/runtime/runtime-settings.ts)、模型部分 [model-settings](../src/kit/model/model-settings.ts)、Maestro 的回合控制 [main-lifecycle](../.pi/runtime/main-lifecycle.ts)                                                                                                                                                                                                                                                                              |
| HTTP 接口                  | [routes](../src/dashboard/routes.ts) 和对应的 `*-routes.ts`、`*-service.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 页面                       | [app](../web/app.js)、[controllers](../web/assets/controllers/)、[ui](../web/assets/ui/)。电脑的系统图标由 [computer-usage.js](../web/assets/ui/computer-usage.js) 按系统标识选取，通过 [icon](../web/assets/ui/icons.js) 引用[共用图标表](../web/index.html)中的自绘图形。文件名通过 [file-icons.js](../web/assets/ui/file-icons.js) 匹配[文件图标表](../web/assets/file-icons.svg)中的图形                                                                                                                  |
| 运行指示与动效             | [motion](../web/assets/ui/motion.js)、[分时思考标识](../web/assets/ui/thinking-mark.js)、[CSS 动效](../web/assets/styles/motion.css)、[主题切换](../web/assets/styles/theme-sweep.css)、[时长与缓动](../web/assets/ui.css)                                                                                                                                                                                                                                                                                    |
| 桌面动效                   | [播放选择](../web/assets/ui/native-motion.js)、[动效桥](../desktop/motion.cjs)、[macOS 图层](../desktop/motion.mm)、[Windows 图层](../desktop/windows-motion/motion.cpp)                                                                                                                                                                                                                                                                                                                                      |
| 桌面窗口、IPC、退出        | [main](../desktop/main.cjs)、[preload](../desktop/preload.cjs)、[标题栏主题](../desktop/system-theme.cjs)、[三端窗口策略](../desktop/window-policy.cjs)                                                                                                                                                                                                                                                                                                                                                       |
| 启动画面                   | [连接与重试](../desktop/startup-feedback.cjs) → [信号接力](../desktop/startup-relay.cjs) → [桌面启动验收](../e2e/startup-desktop.spec.js)。首次连接超过 1.5 秒才显示，重试时立即显示。启动窗口禁用脚本，连接失败或系统开启减少动态效果时显示静态图。                                                                                                                                                                                                                                                          |
| 后端与维护入口             | [桌面后端](../src/cli/backend.ts)、[项目台账维护](../scripts/project-data.mjs)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 浏览器和窗口操作           | [隔离浏览器工具](../src/kit/browser/browser-tools.ts)、[browser-use](../src/kit/browser/browser-use.ts)、[浏览器定位](../src/kit/browser/chromium-executable.ts)、[随包浏览器](../scripts/stage-browser.mjs)、[computer-use](../src/kit/computer/computer-use.ts)、[Windows 标签页交接](../src/kit/browser/windows-browser-handoff.ts)、[浏览器扩展](../scripts/browser-handoff/extension/manifest.json)、[输入格式](../src/kit/browser/browser-contracts.ts)、[Pi 工具](../.pi/runtime/tools/browser-use.ts) |
| 看图                       | [read-image](../src/tools/read-image.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| CUA 脚本                   | [QuickJS 调度和预算](../src/tools/cua-script.ts)、[脚本接口与控件定位](../src/tools/cua-script-guest.js)、[隔离页读取](../src/kit/browser/browser-reads.ts)、[查找失败后的工作页线索](../src/tools/cua-chrome-recovery.ts)、[观察唤醒](../src/kit/browser/observation-change.ts)、[工具说明](../.pi/runtime/tools/cua-script.ts)                                                                                                                                                                              |

Maestro 与子进程在 [Pi 入口](../.pi/runtime/extension.ts) 分派。Maestro 的 [会话装配](../.pi/runtime/main-extension.ts) 连接 [提示词来源](../.pi/runtime/main-prompt-sources.ts)、[分支持久化](../.pi/runtime/main-session-persistence.ts)、[逐轮模型选择](../.pi/runtime/main-turn-model.ts) 与 [工具注册](../.pi/runtime/main-domain-tools.ts)。系统提示词按会话固定，保留项目与任务的固定路径。当前工作目录随[运行状态](../.pi/runtime/main-context-prompt.ts)附在每次请求末条消息，打开或切换草稿不改写系统提示词。`/reload` 让下一轮重新读设置和 [项目说明文件](../.pi/runtime/project-instructions.ts)（项目及上层目录的 AGENTS.md 或 CLAUDE.md，Pi 只在进程启动时读一次），说明文件变了才改写系统提示词里的那一段。Maestro 换上下文窗口的每一步（等这一步做完、开始写交接、写好、失败）记进本 Run 的事件账本（`main.window_*`），手动 `/compact`、到上限自动换、请求超长和 Maestro 自己要求换都一样；页面据此由 [换窗口进度](../web/assets/context-window-progress.js) 在状态行显示「正在换窗口」，在对话末尾画带流光的分隔线，失败时给原因和重试。

[Maestro 的基础提示词](../.pi/prompts/formicand-main.md)说明何时委派，[协调工具](../.pi/runtime/tools/coordination.ts)说明如何交接用户限制、已知证据和验收要求。[联网查证规则](../src/kit/web/web-guidance.ts)由 Maestro、子 Agent 和 Queen 共用。Maestro 的[提示词快照](../src/runtime/main-prompt-snapshot.ts)将固定规则与可更新的内置搜索状态分开，关闭后保留工具声明并拒绝调用。[子 Agent](../.pi/runtime/subagent-agent.ts) 和 [Queen](../agent/brain/extension.ts) 按当次会话实际可用的工具生成说明。MCP 搜索由各角色的 MCP 配置决定，独立于内置搜索开关。

[会话模型选择](../src/dashboard/main-launch-choice.ts)在交给常驻 Maestro、排队或重启进程前生效。任务用 `model` 记录模型名，用 `mainSelection` 保存所选供应商的模型配置 ID 和推理强度，凭据留在执行主机。回答提问、收到回调和恢复运行沿用会话选择。旧会话缺少该字段时，自动恢复会读取上次启动记录和已接收的输入。[输入框](../web/assets/controllers/composer-model.js)优先保留还没发送的选择，刷新后可从任务恢复。手动切换模型时，[上下文用量](../.pi/runtime/session-context.ts)在换窗前就更新为新模型的容量。

[界面主题](../web/assets/formicand.css)用 `--control-fill` 统一输入框和次级按钮，用 `--reply-block-fill` 与 `--reply-code-fill` 区分 [Markdown 回复](../web/assets/styles/reply.css)里的块和行内代码。主应用和 [Queen 独立窗口](../agent/window/window.js)都在 [motion](../web/assets/ui/motion.js) 注册选中背景滑动，模型与 MCP 工具列表可搜索并连续滚动。[复制按钮](../web/assets/ui/copy.js)在原位显示复制结果。

- **切换电脑**　[电脑标签](../web/assets/controllers/computer-tabs.js) → [电脑列表](../web/assets/controllers/computers.js) → [桌面宿主](../desktop/personal-agent.cjs) → [电脑直连](../src/kit/link/computers.ts)。新电脑返回目录后，[项目列表](../web/assets/controllers/project-controller.js)整体入场。见[直连测试](../test/computer-window.test.js)和[切换用例](../e2e/computers.spec.js)。
- [阅读列](../web/assets/styles/layout/reading-column.css)和输入框共用左右边距。[滚动条](../web/assets/ui/scrollbars.js)占用右侧留白，展开过程时消息与附件保持原宽。见[宽度回归](../e2e/conversation-width.spec.js)。

[Agent 头像](../web/assets/agent-names.js)在对话、设置、需求进度、交接和观测页一致。Maestro 使用银色环形核心，子 Agent 根据任务和代理标识从九个陶瓷角色中分配头像。[Queen 头像](../web/assets/controllers/personal-agent-avatar.js)保留默认橙色核心、上传图片和同一组陶瓷角色，旧版编号只在显示时映射。[收起栏](../web/assets/controllers/sidebar-rail.js) 保留入口排序和高度偏移。指针靠近上下端时显示可拖动的蚂蚁，键盘方向键调整位置，Home 归位。供应商、模型、MCP 服务和工具列表在各自区域连续滚动，复用[列表搜索与选择](../web/assets/ui/list-view.js)。筛选远程模型时保留已勾选项。MCP [连接检查](../src/dashboard/mcp-service.ts)只按连接配置缓存工具清单。切换默认或单个工具的可见方式时，保留连接状态与列表位置。Queen 的[交互回复](../web/assets/genui/render.js)从 Markdown 的 `ui` 代码块读取组件，分布局、内容、输入和操作四类；[样例](../test/fixtures/genui/)的[交互测试](../e2e/genui-presets.spec.js)覆盖改值、切页、发送、流程图节点详情、换主题和窄窗口，[流程图排版](../test/genui-flow.test.js)另有单元测试。

工作页的 [输入补全](../web/assets/controllers/composer-menu.js) 按当前光标与查询匹配引用。[发送控制器](../web/assets/controllers/conversation-delivery.js) 在发送、创建会话和运行中插入消息时，先用发送时的文字和已上传附件显示消息。[会话详情](../web/assets/controllers/session-catalog.js) 返回后，按消息 ID 或上传 ID 同步正式消息。[消息视图](../web/assets/controllers/conversation-rounds.js) 复用已加载的缩略图。下一条草稿独立保存，请求失败时，未发出的内容回到原会话草稿。[会话搜索](../web/assets/controllers/task-search.js) 用方向键选结果，输入框继续接收搜索词。

[润色控制器](../web/assets/controllers/composer-polish.js) 从最后一轮默认展示的正文取上下文，复用输入框的引用和编辑逻辑。[润色服务](../src/dashboard/prompt-polish.ts) 按项目 ID 取目录，[项目概况](../src/workspace/project-overview.ts) 复用 `@` 文件索引，从项目根目录和引用所在子项目的清单中提取技术名称和简要结构。[润色提示词](../.pi/prompts/formicand-prompt-polish.md) 与草稿分开发给模型，不创建 Task 或 Run。[小蚁](../web/assets/styles/composer-polish.css)跟随按钮状态，仅在润色中循环播放[动效](../web/assets/styles/motion.css)。

工作页输入框下面一行只放两样：左边是 Maestro 还在运行的[后台任务](../web/assets/controllers/background-jobs.js)，写「后台任务」和一条命令，命令占固定宽度；有几条就每条停 4 秒轮流换，比宽度长的先停 1.5 秒、每秒 40 像素移到末尾、再停 1.5 秒；减少动态效果时不动，长命令用省略号，悬停看全部命令；页面隐藏时停下。右边是上下文用量（[工作视图](../web/assets/controllers/work-view.js)），悬停看第几个窗口和已用 token 数。命令来自任务详情的 `jobs[].command`，随详情刷新。设计稿在 `design/formicand.pen` 的「后台脚本」页。

工作页的 [后端连接](../web/assets/controllers/work-backend.js) 维护目录事件和轮询。[会话视图](../web/assets/controllers/conversation-view.js) 调用 [轮次渲染和缓存](../web/assets/controllers/conversation-rounds.js)、[虚拟滚动](../web/assets/controllers/conversation-viewport.js) 与 [流式更新](../web/assets/controllers/conversation-stream-view.js)。

Maestro 和 Queen 共用[已发送消息的折叠控件](../web/assets/controllers/conversation-user-text.js)。它按排版后的行数判断正文是否超过五行，窗口宽度和字号变化时重新判断。折叠只改变显示范围，附件卡片和编辑框独立显示。

回复中的[普通代码块](../web/assets/rich-blocks.js)超过 15 行源码时默认折叠，末尾露出一行虚化预览。[展开全文和收起](../web/assets/ui/code-blocks.js)只影响当前代码块，复制始终保留完整源码。润色提示词只取默认展示的前 15 行。文件阅读器中的代码保持展开。

[Maestro 的会话历史和实时事件](../src/runtime/conversation-history.ts)与 [Queen 的活动记录](../agent/brain/activity.ts)在精简工具结果前，从成功的 `visit` 结果中[提取网页地址和标题](../src/kit/web/visit-source.ts)。共用的[网页来源列表](../web/assets/ui/reply-sources.js)按本轮读取顺序排列，同一网址只列一次，跳过只搜索过的网页。回答右下角紧凑叠放站点图标，前三个清晰，第四、五个向右模糊渐隐。计数和展开列表保留全部来源。点来源数量展开列表，底部空间不足时向上展开。加载期间或取图失败时显示域名首字母，标题和原文链接保持不变。

[实时活动](../web/assets/controllers/conversation-activity-view.js)收到成功的 `visit` 后，异步预取来源栏前五项的图标，只请求站点根地址。其余来源和历史消息进入可视区域时再加载。来源栏和正文共用[链接预览队列](../web/assets/link-previews.js)，最多并发四个请求。若首页缺少图标，正文中出现的链接仍可从文章页补取，来源栏复用补取结果。[预览服务](../src/dashboard/link-preview-service.ts)按优先级尝试最多四个不同的声明地址，最后尝试站点的 `/favicon.ico`。单个图标解压后最多 512 KiB，[多尺寸 ICO](../src/dashboard/link-preview-icon.ts) 优先保留 32 像素图层。标题和图标分别缓存七天，图标缺失时五分钟后可重试。旧缓存缺少图标时，下次请求就重新获取。

[文件中心](../web/assets/controllers/artifact-catalog.js) 分本会话、项目和变更。Maestro 草稿和消息中的图片附件直接打开[大图预览](../web/assets/controllers/attachment-preview.js)，按当前草稿或消息内的图片顺序切换。文件中心、其他可预览附件、消息里的文件链接和需求进度共用[只读预览面板](../web/assets/controllers/artifact-controller.js)。项目目录与文件名搜索走[项目文件索引](../src/workspace/project-file-index.ts)，只检查当前一页的路径和元数据，跳过内容读取。会话列表从[已加载的消息、发送中的附件和草稿](../web/assets/controllers/session-files.js)提取上传清单和提到的文件。文件列表和预览共用[面板动效](../web/assets/controllers/reader-tools.js)，开合时与对话区同步调整，切换文件不重复播放。打开文件面板时临时隐藏需求进度，关闭后恢复原布局。启用「减少动态效果」时直接到位。窗口宽度达到 1280 px 时，收起栏浮在对话面板内，放大阅读时浮在预览面板内。640 至 1279 px 临时隐藏侧栏，更窄时仍可打开全屏侧栏。900 px 及以下单栏阅读。[分栏宽度](../web/assets/controllers/artifact-drawer-resize.js)保存在本机，双击分隔线恢复默认。差异视图一次展开一个文件，方向键切换。

Maestro [交付文件](../.pi/runtime/tools/workspace.ts)时，用 `publish_artifact` 返回的文件名和绝对路径生成一个 Markdown 链接。[回复渲染器](../web/assets/markdown.js)在连续的独立引用和只含引用的无序列表中，按[当前会话的产物路径](../web/assets/artifacts.js)和行号合并重复项，优先保留带标题的产物链接。短文件名能匹配多份产物时保留原引用。单独列出的可打开文件统一显示为[文件卡片](../web/assets/styles/work/file-reader.css)，同组有多个可打开的文件时才显示「全部文件」。行内引用、被正文隔开的引用和复制的原文保持不变。

[阅读工具](../web/assets/controllers/reader-tools.js)管理缩放、源码切换和[文内查找](../web/assets/controllers/reader-search.js)。打开的文件标签、视图切换和缩放在标题下同一行；只开一个文件时，标签的位置显示行数、表格大小或「静态预览」。[阅读位置](../web/assets/controllers/reading-position.js)按后端、会话、来源和文件标识保存，刷新页面可以恢复，文件版本发生变化时重置。窗口的 `sessionStorage` 最多保留 60 份阅读状态，不保存文件内容。[预览请求](../web/assets/controllers/preview-requests.js)切换文件时取消未完成的读取，文件预览按来源最多各缓存 6 份，PDF 页面另缓存最近 6 页。

[文件预览](../src/workspace/file-preview.ts)只在请求页码时渲染 PDF。交付物、项目文件、上传附件和 Queen 的 PDF 附件共用[按页渲染器](../src/kit/attachments/pdf-page.ts)。[工作线程](../src/kit/attachments/pdf-page-worker.ts)用随包分发的 PDFium 和 pngjs 生成单页 PNG，30 秒超时。阅读界面长边最多 2048 像素，模型输入长边最多 1600 像素。PDF 未嵌入中文字体时，PDFium 使用[内置的 Formicand Sans SC](../src/kit/attachments/fonts/)。附件沿用已校验的字节。工作区文件从同一个文件句柄检查大小和读取，超过 128 MiB 时提示用其他应用打开。

[格式渲染](../web/assets/controllers/artifact-preview-content.js)复用 Markdown、Mermaid、图片和 PDF 查看器。主窗口和 Queen 的 [Markdown 预览](../web/assets/controllers/preview-markdown.js)在当前文档内匹配标题和空的 `<a id="…"></a>`、`<a name="…"></a>` 锚点，点击链接只滚动所在阅读区。Queen 续读后按已加载的全文重新匹配。Markdown 外链接近可视区域时，通过[链接预览](../web/assets/link-previews.js)按站点根地址读取图标，保留原文标题和目标地址。TXT 正文按栏宽折行，日志和源码保留等宽字体。[静态 HTML](../web/assets/controllers/preview-html.js)清洗后放入禁用脚本与外部资源的沙箱，未指定字体时与 TXT 共用应用的正文字体。[CSV 和 TSV](../web/assets/controllers/preview-table.js)第一行作列名，单元格文本原样显示。代码、源码、改动和表格不分页，整份连续滚动：[长预览](../web/assets/controllers/preview-lines.js)随面板先画第一段，其余段接近可视区域时再画，没画的段按行数占住高度；文内查找、跳到指定行和恢复阅读位置都按行进行，先画出目标所在段。语法颜色与回复代码块共用[着色器](../web/assets/ui/highlight.js)，按扩展名认语言，Vue、HTML 里的 script 和 style 按 JS、CSS 着色；整份文件在空闲时逐段着色，超过 5000 字的单行保持原样。

Word 和 Excel 由 [文档绘制](../web/assets/controllers/office-preview.js) 在页面里从原文件画出来（[Word](../web/assets/office/docx.js) 排成单栏阅读、画在独立的影子 DOM 里，[Excel](../web/assets/office/xlsx.js) 画成只读表格），渲染库只在打开这类文件时加载；画不出来或超过 20 MB 时退回后端抽出的文字或下载。文件链接按住 ⌘ 或 Ctrl 点时，桌面版经 [打开方式](../web/assets/controllers/open-with.js) 交给系统默认应用，浏览器里照常预览；[后端文件](../web/assets/controllers/backend-files.js) 不让浏览器为指向后端的链接开新窗口（新窗口不带会话凭据），桌面宿主也不为它们开窗口。[需求进度](../web/assets/controllers/requirement-panel.js)与观测详情共用[五个阶段](../web/assets/requirement-stages.js)，从需求记录到交付始终保留五个位置，未到的阶段置灰。执行和审查时显示当前负责人的头像，Maestro 自检也保留审查节点。[交接记录](../web/assets/controllers/requirement-handoff.js)读取当前需求的审查、返修和交付事实，长摘要在原位滚动。[设置导航](../web/assets/controllers/settings-pages.js) 管理页面切换，[后端连接](../web/assets/controllers/backend-connection.js) 显示并切换当前后端，[观测数据](../web/assets/controllers/observe-data.js) 复用其会话和目录事件。

personal Agent 在工作页侧栏的置顶会话和项目上方占一组（[视图](../web/assets/controllers/personal-agent-view.js)）：界面上统一叫 Queen。没配对时是「接入 Queen」：本机有同一个用户的 Agent 在运行就先给「接入」一键接上，其他电脑用配对码，配对后显示 Queen 的头像（默认是各主题共用的 `web/assets/brand/queen.webp`；也可在设置里换成 `web/assets/brand/agents/` 下的九个陶瓷角色或上传的图片，见 [头像](../web/assets/controllers/personal-agent-avatar.js)；角上是连接状态），点这一行就打开主会话：它替换主栏的工作会话（`#app-layout[data-view="personal-agent"]`，右侧任务面板换成 Queen 自己的右侧栏），工作会话那一行不再显示选中。[发送区](../web/assets/controllers/personal-agent-composer.js) 和 Formicand 的一样能加文件（点按钮、拖进来或粘贴，选中就分段传给 Agent，传完才能发送）和 Formicand 的[模型与推理强度选择器](../web/assets/controllers/model-picker.js)：第一页是推理强度滑条（`GET|PUT /model/thinking`，从下一次请求起生效，可恢复默认），第二页是 `POST /model/list` 读到的模型（选中后 `PUT /model` 只改模型名，大脑在当前一轮结束后换上），各自在 Agent 提供 `files`、`model`、`thinking` 时才显示。一轮出错时和 Formicand 一样是一张卡片：标题和错误类型按 [请求错误分类](../web/assets/request-error.js) 给出，只说已知的类别，不显示服务商的原始长报错；有「查看详情」，最近一轮还有「重试」（`POST /brain/retry`，同一轮从中断处接着跑）。配对后页面一直跟着 `/brain/events` 事件流，侧栏因此能显示运行中和待审批数：事件流送来第一条状态后再读 `/brain/history` 和 `/proposals`，按事件编号去重，历史已含的流式片段丢掉；每一轮交给 Formicand 自己的[对话过程视图](../web/assets/controllers/conversation-activity-view.js)画：主对话与 Queen 共用 14 px 的[三球思考标识](../web/assets/ui/thinking-mark.js)，按[用户设备的本地时间](../web/assets/ui/local-day.js)在 05:00、12:00、18:00 分别切换为轻弹、掠过和追逐。步骤折成「运行了 n 条命令」这样的行、点开看每一步，结束后收成「用时 n 秒」，回复下面有复制和时间；断线后按 2 秒起翻倍、最长 30 秒重连。跟事件流之前先读 `/status`：接口版本和本页不同时不跟事件流、不能发消息，提示条只说该升级哪一边（Agent 旧就读 `/update`，能自己升级时给「升级」按钮；本机旧就指向设置里的「关于」），每次状态轮询再看一次。事件流开头和更新状态变化时带 `update` 事件；Agent 不会自己换上新版本（关了自动升级或不能自己升级）时提示条提醒新版本，可关掉。点「升级」（大脑正忙时要再确认一次）调 `POST /update/install`；从这时起，Agent 自己开始换上新版本时也一样，提示条显示正在升级，断线后每 2 秒重连，连上后按版本号是否变了提示成功或失败，10 分钟还没连上就不再等（[升级判断](../web/assets/controllers/personal-agent-update.js)）。大脑提出的申请由 [审批卡片](../web/assets/controllers/personal-agent-proposals.js) 按结构化内容画出（不可见字符显示成转义），MCP 密钥随批准一起发出。[配对对话框](../web/assets/controllers/personal-agent-pairing.js) 贴配对码、等对方允许时并排显示两边指纹和倒计时；[Queen 欢迎页](../web/assets/controllers/personal-agent-welcome.js) 使用 `queen-welcome.webp`，快捷入口在草稿末尾添加文字，顶栏能打开主机连接和配对设备管理。设置里的 [personal Agent 页](../web/assets/controllers/personal-agent-settings.js) 在当前主机上方横排七个标签页，包括搜索（和 Formicand 的联网搜索设置共用 [服务列表](../web/assets/controllers/search-services-view.js)：每家的标志、状态、开关和密钥，密钥区都收起、点钥匙才展开，开关点了立即保存，总开关关掉时整个列表置灰、不能点）、个性化（换头像、上传图片裁成 256 像素方图，自定义提示词）、记忆（搜索、查看和编辑一句话说明与正文、新建、删除，类型不在界面上显示：新建的记作关于主人，编辑保留原类型）、模型（[模型组](../web/assets/controllers/personal-agent-model.js) 先展示可搜索的模型列表，展开「配置模型」可选供应商预设填入地址和格式，下拉按中国、国际、本地与自定义分组，每个供应商带 logo；打开页面时和换供应商、改 Key 或地址后经 `POST /model/list` 用填的或已存的 Key 读服务商模型列表、点选填入；Key 只写不读）、设备（显示在线或离线、在线电脑的资源占用和[两类名额](../web/assets/controllers/queen-quotas.js)，可调名额、撤销别的设备）、连接（地址和指纹、取消配对）、版本（当前版本、更新状态、检查更新、升级、自动升级开关），未配对时只有接入或重置；接口版本不同时只留连接和版本。打开 Queen 的模型设置或聊天选择器时会重新读取配对的 Queen 保存的连接和模型列表。列表查询和连接测试都由 Queen 发起，地址中的 `localhost` 指 Queen 所在的电脑。切换连接或重新打开后，旧请求的结果会被丢弃。这些请求都经 [连接封装](../web/assets/controllers/personal-agent-client.js) 发往同源 `/personal-agent/…`，带本窗口凭据，由桌面宿主转发；配对和设备密钥只在宿主。

Queen 的系统提示词 `agent/brain/system-prompt.md` 保留交互回复的选择规则和最小示例。模型通过 [ui_reference](../agent/brain/ui-reference.ts) 按需读取组件、表达式、布局、图表、绘图或 JSX 用法。仅 Queen 回复的 [Markdown](../web/assets/markdown.js) 启用两种交互块，普通会话和普通 JSX 围栏继续展示代码。[浏览器用例](../e2e/genui-interactive.spec.js)覆盖渐进显示、跨块联动、键盘操作和沙箱隔离。

- `ui` 使用严格 JSON。[富块](../web/assets/rich-blocks.js)在还没有完整组件时显示骨架，随后按 [body 或 children 的完整项](../web/assets/genui/spec.js)展示可操作的草稿。写完围栏才开放发送。后面的 JSON 出错时保留可读取的部分，错误项可展开查看原文。[视图](../web/assets/ui/genui-blocks.js)在定稿时迁移画布，切主题时保留控件值。[渲染器](../web/assets/genui/render.js)按需加载，用 Vega 解释器计算表达式。每块有独立信号图，同一回答内的块可在 `share` 列出需要联动的同名 `state` 变量。Vega-Lite 图表仅使用内联数据，`chart.bind` 和 `field` 把用户选中的图形数据写回变量。[drawing](../web/assets/genui/drawing.js) 支持 SVG 图形、坐标拖动、点击赋值和减动设置。
- 发送从当前画布派发 `genui-send`。配对客户端可在 `POST /brain/messages` 随文字附上 [choice](../agent/brain/incoming.ts)，记录原回复 ID、区块、按钮路径、组、标题和发送文本直接引用的有限取值。[Queen](../agent/brain/brain.ts) 在排队和历史中按回复、区块、按钮组去重，重发同一次点击返回已有消息 ID。[会话视图](../web/assets/controllers/personal-agent-view.js)按轮次、助手消息和同内容区块的出现次序识别卡片，在输出、定稿和展开历史时沿用同一标识。排队中的选择由内存队列通过 `pendingChoices` 同步，出队后随 `message.source.choice` 写入会话记录。重连时先恢复已选记录，再按当前队列显示「排队中」。未出队就退出的选择可以重新提交。模型只收到消息正文，旧记录仍按原样读取。
- `queen-jsx` 只用于本地演算。完整围栏进入视口后，[沙箱](../web/assets/genui/jsx-sandbox.js)启动专用 [Worker](../web/assets/genui/jsx-worker.js)。[JSX 解析](../web/assets/genui/jsx-compile.js)和 QuickJS 执行均在 Worker 内进行。虚拟机没有宿主调用，输入输出通过 JSON 传递。[客户端](../web/assets/genui/jsx-dom.js)仅创建允许的元素、样式和 [SVG 属性](../web/assets/genui/svg.js)。同一页面至多保留三个运行实例，退出视口时释放，交互时从当前页面里的状态恢复。每次重绘时，Worker 根据 JSX 位置、控件键、动作标签与回调识别失效的交互，页面丢弃这些控件的旧事件。演示无法向 Queen 发消息。

外观沿用应用的令牌、字号和控件形状（滑条同推理强度，输入框、分段、菜单、按钮同对话框），图表颜色取自 [样式](../web/assets/styles/genui.css) 的 `--genui-*` 变量：单组数据和第一组用品牌橙，其余几组是避开状态色的沉稳色，相邻两组一亮一暗；标出一项时它用品牌橙、其余画成灰色；数量深浅用同一种橙色。流程图零件 `flow` 由 [flow.js](../web/assets/genui/flow.js) 画：节点先在页面里量出大小，[排版](../web/assets/genui/flow-layout.js)按书写顺序走一遍连线，指回走过的步骤的线算回头线，其余按最长路径分层；层内排序减少交叉，主线和判断的第一个出口拉直、旁支让开，回头线从侧面绕到外侧。写的方向放不下就改成往下排，再放不下换成竖排列表：同一层的几步收成一组，判断的分支前写连线标签，回头线写成「↩ 目标」。连线颜色按两端状态算，没写状态时是普通结构图；带 `fields` 或 `actions` 的节点点开是浮层，按钮沿用发送。Queen 画流程图一律用它，不用 mermaid。

Queen 回复中的[图表](../web/assets/genui/render.js)跟随容器宽度排版。会话或图表所在的标签页隐藏时，窗口大小变化不会把图表宽度改成零。再次显示时沿用原图和读者的选择，容器宽度变了再调整图表。

[项目开发路由](../src/dashboard/project-development-routes.ts) 统一解析项目与 Task 作用域，再分派给 [审查](../src/dashboard/development-review-routes.ts)、[合入](../src/dashboard/development-merge-routes.ts) 和 [交付](../src/dashboard/development-delivery-routes.ts)。[项目记录访问](../src/dashboard/development-record-access.ts) 共用项目和 Task 入口的查询逻辑。[权威服务](../src/dashboard/development-authority-service.ts) 核对执行后端身份并记录结果。原生窗口的 [窗口会话](../src/kit/computer/computer-use.ts) 管理授权与操作队列，[观察](../src/kit/computer/computer-observation.ts)、[等待](../src/kit/computer/computer-wait.ts) 和 [动作投递](../src/kit/computer/computer-dispatch.ts) 在该队列内执行。

[扩展侧栏](../scripts/browser-handoff/extension/sidebar.js)和[桌面客户端](../web/assets/controllers/browser-sessions.js)共用一条 Task 历史。侧栏以独立的 Native Messaging 连接访问[桌面桥接](../desktop/browser-sidebar.cjs)，按浏览器配置隔离。桌面端持有本机后端凭据，扩展只收到已筛选的会话和模型选项。侧栏发送时采集所列标签页，选文在点击「选取」时采集。[网页引用](../src/runtime/browser-pages.ts)随用户消息进入会话，回复中的引用标记按已保存的段落 ID 还原。桌面端继续时可指定历史段落，定位操作交给原扩展在网页中匹配。侧栏关闭时，扩展按窗口暂存接续目标，等用户点击工具栏图标再打开。

- **Chrome 扩展侧栏**　[侧栏](../scripts/browser-handoff/extension/sidebar.js) → [自动连接本机](../scripts/browser-handoff/extension/sidebar-worker.js) → [桌面转发](../desktop/browser-sidebar.cjs) → [后端归属](../src/dashboard/browser-sidebar.ts) → [网页引用](../src/runtime/browser-pages.ts)。回归见[侧栏会话](../test/browser-sidebar.test.js)和[扩展实测](../test/browser-sidebar-native.test.js)。
- **侧栏输入框**　[附件列表](../scripts/browser-handoff/extension/sidebar-files.js)使用自绘文件图标。[扩展](../scripts/browser-handoff/extension/sidebar-model.js)和[桌面端](../web/assets/controllers/model-picker.js)共用[模型选择器](../scripts/browser-handoff/extension/model-picker.js)和[样式](../scripts/browser-handoff/extension/model-picker.css)。扩展直接加载，桌面端构建时打包。回归见[扩展模型选择](../test/browser-sidebar-connection.test.js)和[桌面端模型选择](../e2e/p45-model-picker.spec.js)。
- **桌面端的浏览器会话**　[分组与网页图标](../web/assets/ui/browser-session.js) → [展开与收起](../web/assets/controllers/project-controller.js) → [悬停、键盘焦点与窄栏样式](../web/assets/styles/formicand/browser-sessions.css)。回归见[浏览器会话](../e2e/browser-sessions.spec.js)。

两端的接收端共用[后台输入格式](../src/kit/browser/browser-handoff-input.ts)、[观察参数和能力协商](../src/kit/browser/browser-observation.ts)及[上传和下载处理](../src/kit/browser/browser-handoff-files.ts)。Maestro 和 Queen 都从平台的 Zod 判别联合生成[模型参数定义](../src/kit/browser/handoff-schema.ts)。根对象列出全部参数，`anyOf` 为各个操作补充必填条件，调用前仍按原分支校验。直接工具的[观察展示](../src/kit/browser/observation-format.ts)把已识别的工作页结果展开为 `snapshot`，脚本继续读取 `details.text`。[直接调用](../src/kit/browser/handoff-calls.ts)在 `click`、`fill`、`select` 后补一次普通观察，把页面作为 `snapshot` 并入回执。点击后页面没有变化时最多看三次，到 1.2 秒为止。对话框、后台新标签页和下载保留原回执。补读失败时回执带 `observationError`，不重发输入。`cua_script` 内的调用由脚本自行观察。扩展通过[本机会话发现](../scripts/browser-handoff/extension/browser-connection.js)连接请求浏览器的对话。[标签页管理](../scripts/browser-handoff/extension/browser-grant.js)在首次普通观察时按原网址创建后台副本，后续操作复用副本。首次绑定前收到加载完成通知后再核对标签状态。若页面又开始加载，继续等待后续通知，合计最多等待 4 秒。关闭标签会结束等待。用户在副本内操作后，Agent 重新观察以取得有效的元素标识。要让 Agent 停止操作，请停止任务。Agent 调用浏览器工具时检查连接。已有连接时复用。最后一个连接断开后，下次调用重新登记接收端，并通过 `list` 获取新的页面标识。

Native Messaging 协议 2 通过 `connected`、`client` 和 `browser-ready` 逐连接协商 `pageIdentity`、`scopedObserve`、`guardedClick`、`sourceRead`、`workingValue`、`partialName`、`observeChanges` 和 `regionText`。[页面身份](../scripts/browser-handoff/extension/page-identity.js)区分原页与工作页。首次观察返回前登记工作页标识，重连时按原标签页 ID 恢复关联。工作页首次观察通常等标签页加载完成。加载超过 500 毫秒时，[扩展](../scripts/browser-handoff/extension/browser-grant.js)额外检查一次主文档。若 `DOMContentLoaded` 已执行完，按同一导航和 `documentId` 绑定已解析的文档，图片等资源可继续加载。等待加载的上限仍为 4 秒。macOS 上，[Maestro](../.pi/runtime/main-domain-tools.ts) 在 Pi 自动重试模型请求时保留扩展连接及工作页标识，等本轮 `agent_settled` 再释放。[工作页观察](../scripts/browser-handoff/extension/scoped-observation.js)先匹配再分页，`within` 可穿过 `display: contents` 包裹层和开放的 Shadow DOM。控件能完整返回时沿用文档顺序，避免焦点移动改变同名按钮的索引。默认查询需分批返回控件时，优先保留焦点、对话框、变化和视口内的控件。重复行操作可用 `within` 指定行或列表项。原页按控件筛选未命中时会提示如何按名称读取一个可见草稿字段。浏览器以 `showModal()` 打开原生模态框后，扩展按文档把控件和文本限定在顶层模态框内，以 `coverage.modal` 标记此次观察。输入前重新核对模态框，打开或关闭时可唤醒正在等待的查询。普通非模态框保留背景控件。[页面操作](../scripts/browser-handoff/extension/page.js)在同源 iframe 内使用控件所属文档的焦点、输入事件和链接目标，状态点击在投递前复查行与控件。[可见内容采集](../scripts/browser-handoff/extension/source-read.js)在主文档隔离环境短暂运行，原页无需逐页授权，也不加载工作页脚本。工作页按完整名称回读可见的普通文本框或单选下拉框时，先让旧控件标识和普通观察的游标失效，再在已绑定的文档中复用原页的字段检查。工作页可用 `read:"value"` 取得单选下拉框当前选项的表单值，控件的 `selectedOptions` 提供显示名称。原页草稿读取范围不变。两种页面读取时，`within` 都可用唯一可见的行标题指定表格行。脚本用 `fill` 或 `select` 成功编辑工作页后，若用原页 ID 新建句柄并按同一名称回读，可复用刚才确认的工作页。脚本只暂存最近一次关联的两个 ID 和字段名，回读时重新核对返回的身份、关联及实时字段值。显式 `target:'source'` 始终指向原页。旧版连接沿用原格式，缺少所需能力时在输入前报错。

工作页在 `pageIdentity` 和 `scopedObserve` 的基础上协商 `regionText`。[区域查询](../scripts/browser-handoff/extension/observation-regions.js)用 `read:"regionList"` 找候选，默认查视口并返回 10 条，`scope:"document"` 可查已渲染的视口外内容。`role:"row"` 可传 `keyColumn` 指定完整列标题。每张表独立解析，列缺失或歧义计入 `coverage.unresolvedColumns`。默认按标签或指定列全文匹配，`exact:false` 还需 `partialName`。`read:"region"` 用 `keyColumn` 加 `name`、`regionRef` 或唯一精确的 `within` 读取区域。按列读取时一步返回唯一匹配的行，默认查整个文档，不影响已有的区域引用。没有匹配返回 `region_not_found`，多行匹配返回 `ambiguous_target`。表单值单独按名称读取。

[文档内注册表](../scripts/browser-handoff/extension/element-registry.js)按扩展端口隔离 `ordinary`、`list` 和 `detail` 三类游标。续读只传 `operation`、`pageId`、`cursor`。先验证版本，再一次性发布下一页。换批撤销旧区域引用及依赖它的详情游标。每次工作页观察替换控件 ID，输入、用户接管、文档更换和断连清空引用。区域查询和续读不注册变化通知或控件查找提示。旧端沿用普通观察格式。

[工作页脚本](../scripts/browser-handoff/extension/page.js)统一为游标、控件、区域和文件上传生成 UUID。普通 HTTP 内网页面缺少 `crypto.randomUUID()` 时，用 `crypto.getRandomValues()` 生成同格式的 UUID v4。[浏览器回归](../test/browser-handoff-trusted-input.test.js)用本地拦截的 HTTP 测试域名覆盖这个分支，浏览器会把 `localhost` 和回环地址视为安全上下文。

显式调用 `enable_tools` 选择 `cua` 且未指定浏览器或窗口组时，[工具组选择](../.pi/runtime/tools/capabilities.ts)会同时选择已注册的浏览器扩展组（macOS 为 `chrome`，Windows 为 `attached_browser`）。脚本可直接从 `cua.chrome.list()` 开始。此操作不打开页面，不启用原生窗口或独立浏览器。恢复既有工具选择和脚本派发都不会自行补选扩展组。

`waitFor` 首次直接观察，后续按间隔检查。协商了 `observeChanges` 时，工作页没有可用控件的查询可监听一次文档变化。扩展只回传 `observation-changed` 和对应请求 ID。宿主按连接和请求 ID 核对通知，只能提前结束同页等待，下一次查询仍需通过身份、唯一性和状态检查。未协商变化通知的扩展按计时器检查，常规间隔上限 125 毫秒，长等待按调用额度延长间隔。已协商但未收到通知时，按原定时刻重查。脚本结束或取消后宿主撤销等待。工作页在首次变化、新命令、断开或短时计时器到期时移除监听。

Chrome 工作页的 `click(target, options)` 可把 `desiredChecked`、`button`、`double`、`expectDownload` 写在目标对象里，两处都写时取值须一致。可以直接点击观察返回的控件，控件的 `checked` 表示观察到的状态。要指定勾选结果，请用 `desiredChecked`。按键、粘贴和滚动可把目标写在第二个参数的 `target` 里，也可直接传控件、ID 或定位字段，例如 `page.paste(text, {name: "备注", enter: true})`。省略目标时使用当前焦点或页面。显式目标为空、条件冲突或查找不到时不发出输入。

Chrome 脚本的 `find` 和 `waitFor` 支持按 `row` 匹配完整的行名。脚本先按名称和容器等条件查询，再从完整控件结果中筛选行。后续按序号定位以及补查同一行的其他控件都保留该范围。结果不全时，缩小查询范围再观察。读字段值仍用 `observe` 的 `within` 和完整名称。

每段脚本可调用宿主 64 次。已确认发出的工作页输入和紧随其后的同页无筛选观察可合计一次，每段最多合并 32 对。所有操作分别记录，脚本最多产生 96 次调用。原页、带查询的观察、计时器及未确认输入仍单独计数。

QuickJS 在沙箱内提供 UTF-8 `TextEncoder`，`encode` 和 `encodeInto` 受脚本内存和时间限制，不调用宿主。脚本需显式 `return` 结果。只读单元执行成功但没有返回值、日志或图像时，回执保留 `value: null`，用 `nextStep` 提示从已保存的 `state` 选取所需字段。显式返回 `null` 时不提示。脚本外调用独立的工具读回下载文件。QuickJS 按脚本单元调度一次性计时器，沿用宿主调用次数与单元总时限。回调在 QuickJS 内运行，取消或重置时丢弃。Chrome 的 `waitFor` 立即检查控件，未找到时逐步延长轮询间隔，定位到唯一控件后更频繁地检查启用和勾选状态。长等待按总时限分配间隔，最后一次等待受剩余时限约束。按名称定位时，先前的角色或名称筛选可能排除下一个控件。脚本保留 `scope` 和 `within` 补查一次，仍有歧义就停止输入。工作页读值返回 `field_unreadable` 且确认未发送输入时，若脚本捕获错误，下一次按名称输入可在同一工作页重新查找控件，默认沿用最近一次字段读取的可见范围和 `within`。旧 ID 失效。此前输入结果待核实、页面已变或目标仍有歧义时停止。普通按钮点击已派发后，同一脚本单元在 250 毫秒内首次读取未筛选的工作页时，先给页面最多 32 毫秒更新。正文未变时，在点击后 250 毫秒补查。若之前按名称查询没有正文，则用同一行的唯一同名按钮仍在页面上作为补查依据。若该按钮变为禁用，改在点击后 500 毫秒补查。两种情况合计最多补查一次，返回实际正文和控件。页面身份改变或目标不唯一时停止，不重发点击。若同一脚本在点击后 250 毫秒内首先按完整名称读取工作页字段，就先在原范围内查询该控件。确认尚未出现时，等页面变化或本次短等待结束后读取一次值。受保护字段仍拒绝读值，不重试。`cua.chrome.use(tab.pageId)` 同步返回句柄。缺少非空字符串 ID 时立即报参数错误，页面归属仍由宿主校验。脚本重置后可重新绑定已知的工作页并观察，目标不明或 ID 失效时再列出标签。Chrome 标签列表可用 `(await cua.chrome.list()).pages`，也兼容 `result.value.pages`。工作页正文接受 `read: "text"`，脚本可直接读取 `result.text`，也兼容 `result.value.text`，序列化时只输出一份页面数据。脚本明确指定 `target: "source"` 时，可沿扩展返回的 `sourcePageId` 读取原页，工作页句柄保持不变。脚本和直接调用 `browser_handoff` 省略原页查询时都只读取可见正文，接收器向扩展发送明确的 `read: "text"`。选区和字段值仍需显式指定。底层接口继续校验原页 ID 和查询范围。下载返回的 `download.path` 相对任务目录。`browse_workspace` 可按此路径读回文本，使用 `read` 时先拼出任务目录下的完整路径。Chrome 工作页的 `page.select(target, value)` 接受字符串或仅含一个字符串值的 `{ value }`。QuickJS 在查找控件前校验选择参数，交给扩展的仍是选项值字符串。工作页的 `find` 和 `waitFor` 默认按完整名称查询。`waitFor` 可在查询中直接写 `timeoutMs`、`checked`、`allowTimeout`，第二个参数的同名选项优先，等待选项留在脚本端。操作目标可传控件 ID 或带 `id`、`elementId` 的对象，也可按 `role`、`name` 和 `row` 组合匹配。`row` 对照当前结果中的完整行名，`nth` 从 0 开始。空目标、ID 冲突或找不到请求的控件时不发送输入。`exact: false` 在分页前匹配名称片段，`within` 和字段值读取始终要求完整名称。

macOS 启动桌面端时、Windows 安装或升级桌面端时，注册随包扩展和 Chrome 应用商店版的 Native Messaging 来源。macOS 的[通信宿主](../src/kit/browser/browser-handoff-host.ts)也校验调用来源。

改的时候：

- **修一个用户流程**：先找到出问题的那一层和它的消费者，补一个能复现的测试，再改实现，不要在入口文件里加分支绕过去。
- **加一个工具**：按领域放进对应模块，参数用 typebox 定义；改了工具就同步更新 [内置能力](../README.zh-CN.md#内置能力) 和相关测试。
- **拆一个大模块**：先按职责拆出新文件，保持对外接口不变，测试全过后再调整调用方。

**字号与项目目录。** [偏好控制器](../web/assets/controllers/preferences.js) 把字号保存在本机的 `formicand.font-size`。[构建脚本](../scripts/build-web-assets.mjs) 为桌面样式里的字号和固定行高引入 `--text-scale`。拖动滑块时只改变样例，确认后更新根节点。[添加项目](../web/assets/controllers/add-project.js) 时，本地目录的文件夹名用作默认项目名，手动填写的名称优先。[项目菜单](../web/assets/controllers/project-directory.js) 通过 `formicand:open-project-directory` 传项目 ID 和菜单上看到的路径，[桌面宿主](../desktop/file-open.cjs) 用当前后端重新核对绑定，再打开已存在的本机目录。

**会话提问。** [提问工具](../.pi/runtime/tools/coordination.ts) 在发布前保存上下文，返回问题编号。[回答控制器](../web/assets/human-questions.js) 管理分题草稿、跳过、收起和发送倒计时。[问题视图](../web/assets/human-question-view.js) 绘制输入框上方的纵向选项和对话里的回答摘要。[提案处理](../src/dashboard/proposal-answer.ts) 和 [MCP 确认](../src/dashboard/mcp-answer.ts) 只在明确确认后执行写入。

### 附件读取

Maestro 和 Queen 共用[文件卡片](../web/assets/ui/attachment-cards.js)、[选择与拖放](../web/assets/controllers/attachment-picker.js)、[分项上传队列](../web/assets/controllers/file-upload.js)以及[分段预览](../web/assets/controllers/attachment-inspector.js)。添加文件默认保存副本。按住 `Option` / `Alt` 拖入文件或显式选择引用时读取原件。目录引用列出第一层，最多 500 项。

- **Maestro**。[输入存储](../src/workspace/input-store.ts)将副本按上传 ID 和 SHA-256 保存。桌面[预加载桥](../desktop/preload.cjs)只接受用户选择或拖入的本机路径，[宿主授权](../desktop/backend-authorization.cjs)向绑定的后端注册引用。引用的元数据含规范路径和文件类型，读取时重新检查原件。[预览路由](../src/dashboard/upload-routes.ts)区分原件下载和 `display=1` 的图片转换。
- **Queen**。[桌面连接](../desktop/personal-agent.cjs)比对配对记录、本机控制通道、公钥和端口。只有确认同机并支持 `local-references` 时，才通过本机控制口 `POST /brain/local-reference` 注册原件。配对通道只拿到 `references/<id>`。远端不接收本机路径，普通文件副本经 `/brain/files` 分块上传。[设备草稿](../web/assets/controllers/queen-attachments.js)按指纹分开，切换时取消在途请求。支持 `attachment-reader` 的设备通过 `GET /brain/paths?q=…` 补全 `work/`，通过 `GET /brain/preview?path=…` 预览。[Queen 附件服务](../agent/brain/attachments.ts)负责解析引用和检查边界。
- **解析**。[格式和文件头](../src/kit/attachments/formats.ts)、[引用校验](../src/kit/attachments/reference.ts)与[读取器](../src/kit/attachments/reader.ts)由两个应用共用。`read_attachment` 在 Maestro 用 `id`，在 Queen 用 `path`。文本用 `offset` 续读，PDF、幻灯片和笔记本用 `page`。只有 Agent 可以通过 `read_attachment` 读取[压缩包](../src/kit/attachments/archive.ts)，用 `entryStart` 分页、`entry` 选成员。两端卡片只下载原件。Queen 通过 `archive-download` 声明 `GET /brain/preview?path=…&raw=1` 支持下载压缩包，未声明时禁用下载。音视频用秒数 `time` 定位，`render` 抽帧，`transcribe` 逐段转写。外部解析器读取已校验的临时文件，结束后删除。

两端在独立工作线程中运行[附件解析器](../src/kit/attachments/parser.ts)。[PDFium](../src/kit/attachments/pdf-page-worker.ts) 提取正文并渲染页面，预览最长边 2048 像素，Agent 的 `render=true` 最长边 1600 像素。扫描件可按页查看。[现代 Office、OpenDocument 和 RTF](../src/kit/attachments/office.ts)、[旧版 Office](../src/kit/attachments/legacy-office.ts)、[图片转换和缩略图](../src/kit/attachments/image-worker.ts)及压缩包内的文档都使用随包组件。HEIC、HEIF 和 AVIF 的[项目文件与交付物预览](../src/dashboard/file-response.ts)用 `raw=1&display=1` 取得 PNG，`raw=1` 和 `download=1` 单独使用时仍返回原件。[read_image](../src/tools/read-image.ts) 也复用这项转换。

[音视频处理](../scripts/read-attachment.py)使用执行端的 Python 3.11、`ffmpeg` 和 `ffprobe`。默认查找 `python3`，也可用 `FORMICAND_PYTHON` 指定。离线转写还需要 [pywhispercpp](../scripts/document-requirements.txt)、NumPy 和指向本地 Whisper GGML 模型的 `FORMICAND_WHISPER_MODEL`。Queen 允许这两个变量和 `FORMICAND_BROWSER_EXECUTABLE`，并继续隔离各自的模型连接和数据目录。

两端的 `find` 和 `grep` 在没有 `fd` 或 `rg` 时使用内置磁盘搜索。隔离浏览器从安装包内的 `app/chromium` 启动。开发环境可使用 Playwright 缓存或本机兼容的浏览器，显式设置 `FORMICAND_BROWSER_EXECUTABLE` 时优先使用该绝对路径。

[浏览器打包脚本](../scripts/stage-browser.mjs)按锁定的 Playwright 版本准备 Chrome Headless Shell。构建缓存默认在 `.tmp/playwright`，可用 `PLAYWRIGHT_BROWSERS_PATH` 指定绝对路径。无桌面环境的 [Linux Queen](../scripts/linux-browser/stage.mjs) 使用同一 Chromium 主版本的服务器构建，按架构校验 SHA-256 后缓存到 `.tmp/agent-browser`。随包的 NSS、NSPR、Expat 和字体配置只应用于内置浏览器进程。升级 Playwright 跨 Chromium 主版本时要一起核对两个架构的服务器包与许可记录。

### 跨平台行为

三个桌面包共用 `computer_status`、`computer_discover`、`computer_select`、`computer_observe`、`computer_wait`、`computer_act` 和 `computer_release`。包内 `package.json` 的 `formicandDesktopTarget` 记录目标 `platform` 和 `arch`。执行后端按自身平台选择适配器。macOS 适配器另提供 `computer_open_app`（`POST /api/tasks/:id/computer/open-app`），沿用任务队列，默认后台启动。macOS 为工作标签组生成中性名称，也接受首次指定的 `browser_handoff.groupName`。扩展在建组时选色，复用组时保留原名。macOS arm64 包携带 Swift Helper 和 Cua Driver。Windows x64 包携带 Rust Helper，由安装包内的执行后端通过私有管道绑定和操作窗口。独立启动的 Helper 或通用 Node 进程不能列窗、截图或操作。一次性还原凭据由最小化窗口的控制会话签发。还原后重新观察。Windows 窗口操作支持 build 19041+。Linux x64 桌面包不携带窗口 Helper。Windows 开发机运行 `npm run build:computer-use` 需要 Rust/Cargo 的 `x86_64-pc-windows-msvc` 工具链、MSVC 链接器和 Windows SDK。

Windows 安装包的 [窗口驱动](../src/kit/computer/windows-driver.ts) 通过私有管道绑定目标。原生适配器保留窗口身份、关闭通知和显式还原；[Cua Driver 客户端](../src/gui/windows-helper/src/cua.rs) 通过 stdio MCP 获取目标截图与辅助功能树，并以后台模式投递输入。会话释放时回收驱动及其子进程。同一适配器显示可拖动的会话状态悬浮框，并在 Cua 动作回执后绘制虚拟光标。构建脚本校验固定版 Windows x64 产物与许可证的 SHA-256。

macOS 的控件动作和激活由 [Swift helper](../src/gui/macos-helper.swift) 校验目标窗口与控件后执行；点击、文字、按键、滚动、拖拽和菜单由 [Cua Driver 客户端](../src/kit/computer/macos-cua.ts) 交给常驻的 `cua-driver mcp --direct --embedded` 后台投递，系统权限沿用桌面版。坐标动作先让 Cua 截一张小图建立坐标，并核对窗口位置和尺寸与观察一致；Agent 激活过的窗口改走前台投递。[暂存脚本](../scripts/stage-cua.mjs) 校验固定版 macOS 通用包的 SHA-256 并按本机架构裁剪。两个平台都关闭 Cua 的使用统计和更新检查。[共享选择器](../src/gui/macos-sharing.swift) 在同一进程中处理窗口投影和截图。[投影管理](../src/kit/computer/computer-sharing.ts) 按需启动捕获并处理停止。两个平台都由桌面版连接执行后端（`POST /api/host/computer/connect` 长连接）开放窗口访问，连接断开即释放会话；macOS 另需屏幕录制和辅助功能两项系统权限。

[窗口工具](../src/kit/computer/computer-tools.ts)在选窗后读取首帧。Maestro 和 Queen 共用[请求解析](../src/kit/computer/computer-requests.ts)与[动作派发](../src/kit/computer/computer-dispatch.ts)。`actionProtocol: 1` 支持 `expectedSessionId` 跟窗和 `after` 核验，旧请求保留 `observeAfter`。两种参数互斥。`computer_status` 可按 `requestId` 查[任务内近期派发记录](../src/kit/computer/computer-after.ts)。记录只保存在执行端内存，最多 64 个任务各 64 条，不存字段值。进程重启后按历史记录和实际结果核对。

纯文本模型使用语义操作。[脚本执行器](../src/tools/cua-script.ts)与直接工具共用[输入分类](../src/kit/computer/input-effects.ts)，按宿主回执汇总每一步。失败回执的 `dispatchStatus` 汇总本段脚本的输入派发情况。`requiresObservation` 还保留失败目标的观察要求。上一段输入的结果待核对时，本次可能同时返回 `not_sent` 和 `requiresObservation: true`，先观察对应目标再继续。Chrome 的 `waitFor` 超时会把这项要求同时带入异常和 `allowTimeout` 返回值。脚本从排队开始用单调时钟计时，向窗口执行端传递剩余的整毫秒数。超过 20,000 字符的结果保留[操作摘要](../src/kit/session/computer-preview.ts)和 `read_history` 入口。[差分观察](../src/kit/computer/computer-view.ts)只依赖交付给模型的有效观察。

隔离浏览器按 `tab.frame(frameId)` 或直接工具的顶层 `frameId` 限定语义动作、元素等待及 ARIA 回读。框架 ID 来自页面观察的 `frames`。直接工具与脚本查找目标和容器时都支持 Playwright `getByRole` 的角色，包括表头、导航区和工具栏。按 `role` 定位时可省略 `name`，仍须唯一命中或用 `scope`、`nth` 消歧。`label` 包住下拉框时也按其可访问名称匹配，和标签匹配结果去重后一起判定。要在一个框架操作、另一个框架回读，显式给 `target.frameId` 指定操作目标。原来仅用顶层 `frameId` 回读子框架、操作父页的调用应把主框架 ID 写入 `target.frameId`。坐标仍以页面视口为准。语义点击在派发前等控件可用、滚到视口内并复核目标，避免预检点击触发页面的捕获监听器。

原页正文的成功回执用 `fieldReadHint` 说明如何按名称单独读取用户指定的普通字段。提示来自宿主，不附带字段值，也不会再次读取页面。

`enable_tools` 的 `browser` 分组提供隔离浏览器和脚本。单选 `cua` 时仅加载脚本和已注册的浏览器扩展。缺少隔离工具时，调度器返回 `tool_unavailable` 和启用分组的提示。

隔离页的 `tab.click`、`fill`、`press`、`select`、`waitFor` 接受同页定位器或 `{role,name,within}` 等定位条件。`within` 对应一层容器，需要多层时用 `scope`。动作选项放在独立参数中。名称使用字符串，查找部分文字用 `exact:false`。快捷写法仍按框架、容器和目标逐层定位，重复命中时停止输入。

隔离页可用 `tab.waitFor({role,name})`、`tab.waitFor(locator)` 或 `locator.waitFor()` 等待目标，默认等到唯一可见。`locator.count()` 立即读取匹配数量，`locator.waitFor({count:2})` 等待恰好两个，`count` 和 `state` 分开使用。直接工具用 `browser_wait` 的 `condition:{type:"count",target}` 读取数量，加 `value` 等待指定数量。计数沿用原有的框架、容器、序号和名称匹配规则，容器仍须唯一。超时返回最后一次的数量，脚本默认抛出超时错误，可传 `allowTimeout:true` 检查结果。

隔离页通过 `await locator.innerText()` 读取一个目标的可见文字，整页用 `await tab.locator("body").innerText()`，框架用 `tab.frame(frameId)`。批量读取用 `await locator.allInnerTexts()`，按定位顺序返回当前结果，空集合返回 `[]`。`allTextContents()` 保留可见文本节点的原始空白。三种方式都过滤表单内容、隐藏和私有节点以及脚本。批量结果保留不可读项的空串占位。一次最多 200 个目标、10,000 个文本节点、32,000 个字符，超限返回 `text_limit` 并提示缩小范围。直接工具 `browser_wait` 的 `condition:{type:"text",target,read:"innerText"}` 用同名读取方法，结果是 `texts` 数组。整页目标 `{kind:"body"}` 只用于读取正文。

隔离页中，`await locator.inputValue()` 读取一个可见普通输入框、文本区或单选下拉框的当前值，包括空串。`await locator.isChecked()` 读取复选框、单选按钮或开关的确定布尔状态。两者只等待目标出现，接受 `timeoutMs`，不触发输入或截图。直接工具使用 `browser_wait` 的 `condition:{type:"field",target,read:"value"}` 或 `read:"checked"`，匹配后返回 `fieldValue`。多个目标须先消歧，隐藏、受保护、状态不确定或不支持的字段返回 `field_unreadable`。隔离页的 ARIA 文本保留控件名，对密码等受保护的输入值做遮挡。用标签和属性判断字段类型，排除标签中嵌套的表单内容。普通字段的位置和值均能核对时才在快照中保留其值，同值或位置重叠时避免把另一个控件的内容当成授权依据。页面另行呈现的正文和截图仍按原方式返回。

隔离浏览器的语义点击和脚本定位器支持 `button:"right"`、`double:true`，默认左键单击。用 `getByRole(role, {name, nth})` 按完整名称和从 0 开始的序号定位，也可链式调用 `.nth(index)`。脚本和直接工具的角色名称、标签、文本默认完整匹配，显式传 `exact:false` 可做不区分大小写的子串匹配，例如 `getByText("处理中",{exact:false})`。容器和目标分别指定，`testId` 始终完整匹配。脚本在序列化前检查空缺的定位字段、框架冲突及未支持的操作选项。例如 `trial:true` 会报参数错误并停止点击。

复选框和开关用 `desiredChecked` 指定目标状态，仅适用于单次左键点击。已经符合时返回 `dispatchStatus: "not_sent"` 与 `check.status: "condition_met"`。状态不同才执行一次变更并核对原控件，状态混合、目标不唯一或同时请求下载时不发输入。网页拒绝变更或替换控件后要重新观察。

脚本执行不带截图和 ARIA 的读取、等待或动作后，`tab.observation` 保留本次返回的页面和框架列表。此时 `observationStatus` 为 `omitted`，没有可复用的旧文字、截图或坐标标识，也不会清除此前的待核实状态。

隔离浏览器用 `browser_observe({list:true})` 或 `await cua.browser.list()` 取回本任务的 `pages`。每次 `open` 都新建标签。观察和列表都返回从 1 开始的 `openedOrder`，同网址的页面可以按打开顺序区分，关闭标签后保留原顺序号。列表还包含 ID、网址和弹出页来源，由控制器按队列顺序读取。列出页面不会启动浏览器、截图或消除待核实的输入。脚本重置后，按 `pageId` 重新绑定并观察目标。

隔离页的框架内单次普通左键点击由[框架点击](../src/kit/browser/frame-action.ts)管理。先核实[前一次滚轮](../src/kit/browser/frame-wheel.ts)是否结束，再从外到内滚入原节点、采样框架与目标位置、复核遮挡。准备和一次点击共用截止时间。临时[隔离世界监听](../src/kit/browser/frame-receipt.ts)核对可信按下和点击，`targetCheck` 分别报告命中原节点、命中外框或证据不足。`dispatchStatus` 记录派发，业务结果还需单独检查。要求重读时，只有动作结束后发起的同页显式 `browser_observe` 或 `tab.observe()` 成功取得当前文档的无障碍信息或截图，才允许下一笔输入。等待、自动反馈和省略内容都保留限制。

隔离页输入请求回读时，捕获反馈前会短暂等待派发期间该页新发起的 Fetch 和 XHR，最多取 200 毫秒和剩余时间的三分之一中的较小值。无待完成请求时直接回读。导航、滚动、预期下载和 `observation:"none"` 跳过这一步。最终状态仍用页面上明确的结果或 `browser_wait` 核对。

脚本捕获隔离浏览器的定位或读取错误时，若此前没有待核实的动作，且回执明确为 `dispatchStatus:"not_sent"` 且 `requiresObservation:false`，可直接指定新的语义目标。浏览器重新定位，不重放上一次动作。空的框架 ID 和显式传入的空截图 ID 会在发送前报错。

脚本调用不存在的方法时，QuickJS 常返回 `not a function`。这类 `script_error` 的 `apiHint` 列出常用对象的调用方式，`nextStep` 仍优先用于核实已发送或结果不确定的输入。

脚本绑定已有页面或窗口时校验 `pageId` 或 `sessionId`。隔离浏览器的单页 `tab.close()` 在宿主派发前再次检查目标，防止标识在序列化时丢失，误触发直接工具 `browser_close({})` 的全关语义。

用工作页 ID 重新绑定脚本后，若用户要求查看原页，接收端在 `source_required` 中返回同一连接仍然有效的 `sourcePageId`。脚本用原查询沿这条关联只读一次，保留工作页待核对的输入。关联丢失时重新列页，不能按标题或网址猜测。

Chrome 脚本按名称精确等待遇到多个同名控件后，可给相同定位条件补充 `within`。脚本先在该容器内重新观察，只使用新观察中的唯一控件。旧 ID、序号、等待超时和未确认的 `checked` 条件仍需显式观察。

Chrome 脚本查找控件失败且无输入待核实时，`recovery` 按句柄引用的那一次工作页观察返回 `pageId` 和范围，最多附四个简短的按钮或链接名称。`basis: "last_observation"` 表示历史观察。重新绑定后先观察当前页，按任务判断下一步。宿主按页替换线索，在该页发生输入、从列表消失或脚本环境重置时丢弃。原页、字段读取和脚本自定义异常不产生线索。归档摘要保留身份与范围，省略名称。

浏览器和窗口工具共用[截图反馈](../.pi/runtime/tools/visual-feedback.ts)。读取旧工具记录时，将观察中的布尔字段 `visualFeedback.delivered` 按新版的 `visualFeedback.imageIncluded` 解释；`cua_script` 汇总里的同名数字是图片数量。

原生窗口观察和等待由 [ComputerUse](../src/kit/computer/computer-use.ts) 按窗口会话管理续读位置，每段核对原生节点路径与身份。macOS 驱动在两次截图之间读取 AX 网页正文，ComputerUse 用两帧 PNG 的哈希与正文状态判定可读性。`computer_wait` 在同一轮扫描中跨段匹配。实际桌面的 [Agent 指针](../src/gui/macos-cursor.swift) 由会话持有的显示进程复用同一个面板，在动作间保留位置，点击时箭头下压并扩散一圈波纹，会话释放时关闭。[辅助功能匹配](../src/kit/computer/accessibility.ts) 在采集结果上判断条件，按命中位置裁剪工具反馈并保留可操作的控件 ID。

桌面能力的归属见[跨平台架构决定](adr/0004-desktop-platform-capabilities.md)。桌面主窗口从[窗口策略](../desktop/window-policy.cjs)取得标题栏和菜单。可信主窗口从 `formicand:initial-state` 启动快照的 `capabilities` 字段取得[宿主能力](../desktop/host-capabilities.cjs)，包括实际托盘、通知、原生动效、文件打开方式与应用版本。preload 将标题栏模式、系统按钮位置和布局写入 `data-title-bar`、`data-controls-side` 和 `data-titlebar-layout`。窗口访问能力由所连后端的 `/api/computer/status` 提供。

Windows Helper 的 `--probe` 只读检查本进程所在会话及输入桌面，再检测图形捕获。它不切换桌面、不请求身份验证，也不签发访问权限；返回 `desktop_unavailable` 表示不能确认当前是已解锁的交互桌面。

| 主窗口  | 标题栏模式            | 菜单栏           |
| ------- | --------------------- | ---------------- |
| macOS   | `inset`，按钮在左侧   | 系统应用菜单     |
| Windows | `overlay`，按钮在右侧 | 隐藏，保留快捷键 |
| Linux   | `native`，系统标题栏  | Electron 默认    |

新装后第一次启动时，[外观宿主](../desktop/appearance.cjs)以浅色启动并把它写进外观偏好文件；之前装过、从没选过外观的没有这个文件，继续跟随系统。两者靠数据版本记录区分：外观在启动时写入这份记录之前读取。已保存的外观选择优先。三个平台的窗口都不透明，窗口底色随主题切换。Ecosia 和 Yuna 使用深色标题栏，欢迎页保留纯色背景。[首次使用](../web/assets/controllers/first-use.js)提供连接模型与添加项目的入口，[新会话页](../web/assets/controllers/new-session.js)复用对话输入框，展示最近两条未归档会话。电脑的在线状态和资源占用在 Queen 的[设备页](../web/assets/controllers/personal-agent-settings.js)，本机后端的切换在「通用」的本地数据里。

Windows 的窗口策略启用 `closeToTray`。主窗口和[系统托盘](../desktop/tray.cjs)使用[品牌图标](../web/assets/brand/formicand-icon.png)。托盘创建成功后，关窗隐藏主窗口，托盘的「退出」走原有的草稿保存与退出流程。托盘不可用时，关闭最后一个窗口按原流程退出客户端。macOS 菜单栏的两个图标都是 18 pt 的单色模板，由系统按背景明暗着色。Formicand 使用带圆点的[三段环](../web/assets/brand/tray-template.svg)，改图形时一并导出 18×18 的 [PNG](../web/assets/brand/trayTemplate.png) 和 36×36 的 [@2x PNG](../web/assets/brand/trayTemplate@2x.png)。Queen 使用[蚂蚁图标](../agent/native/macos-menu.svg)，由 `scripts/build-agent-host.mjs` 复制到 `dist/agent/native/`，AppKit 直接加载 SVG。

Windows 任务栏也会读取可执行文件的图标。[开发启动器](../scripts/windows-development-runtime.mjs)将同一品牌图标嵌入缓存的 `Formicand.exe`。开发版与安装版使用各自的 AppUserModelID，任务栏可分别归组。

**顶部栏布局按系统管理。** 新增或调整顶部控件时，将工作区和设置页中与系统窗口按钮有关的留白、对齐和拖动区域统一写入[桌面标题栏布局](../web/assets/styles/formicand/desktop-titlebar.css)，按 `data-title-bar` 选择规则。macOS 从左侧为系统按钮留位；Windows 以右侧系统按钮区的起点为标题栏的可用右边界。Windows 设置页使用同一个返回按钮，占据标题栏左侧，导航与内容从系统按钮下沿开始。Windows 下，附件在文件面板中加载时保留系统按钮。点图片进入[全屏查看](../web/assets/controllers/attachment-preview.js)时通过 `formicand:image-preview` 通知[宿主](../desktop/system-theme.cjs)隐藏并禁用窗口按钮。离开全屏查看、重新加载或渲染进程退出后，宿主恢复按钮并应用当前主题。Linux 使用原生标题栏，全屏模式沿用基础布局。Linux 会话凭据仅在系统密钥库可用时写入磁盘，使用基础文本后端时由宿主保存在内存。

窗口宽 640 以上收起侧栏后，侧栏变成浮在主面板左上角的一列图标（[样式](../web/assets/styles/work/sidebar-collapsed-rail.css)、[控制器](../web/assets/controllers/sidebar-rail.js)）：上面一组是新会话、搜索、Queen、置顶（有置顶会话时）、项目、工作/观测和「更多」，下面一组是设置；用的仍是侧栏自己的按钮，只把外层容器移出布局。悬停置顶或项目在旁边弹出对应的列表，选中一行后收起。工作和观测在收起栏里共用一个按钮，显示当前所在的那个，点一下切到另一个；在观测时收起栏换成这个按钮、观测的三个视图和「范围」，悬停范围弹出范围列表。切换工作和观测时，进来的一侧淡入并从切换方向轻移到位（[入口控制器](../web/assets/controllers/entry-controller.js)）。收起时浮动栏立刻出现，主面板在它下面展开。「更多」里拖动或 Alt+↑↓ 调整顺序、点图钉把入口移出或放回；鼠标移到栏的上端或下端（栏外 16 像素到栏内 8 像素）时，那一端从栏下走出一只蚂蚁（那一端离面板顶边或设置按钮不足 30 像素时不出），拖蚂蚁（或用 Tab 聚焦后按 ↑↓，Home 回原位）上下移动整个栏，蚂蚁不越过面板顶边和设置按钮；拖动时蚂蚁迈步，单击只点一下头，指针离开后走回栏下。收起栏里 Queen 不显示选中底色。顺序、移出的入口和位置都存在本机 `formicand.sidebar-rail`。展开或收起时标题栏不再放新会话和搜索。

**Queen 右侧栏。** 只在 Queen 的对话旁边出现（[控制器](../web/assets/controllers/queen-side.js)、[显示规则](../web/assets/ui/queen-jobs.js)）。「动态」列出她派到各台电脑的活：等主人处理的、进行中的和按天分组的已结束的。点一件看它的经过和 Maestro 最近说的话，要处理就跳到那台电脑上的会话，右侧栏里不能回答、补充或停止。「产出」按天列出她做好的文件，点开预览，压缩包直接下载。派活的那条回复下面有同样的活的卡片，点开也在右侧栏里看。活和产出随 `/brain/events` 送来：开头各送一次全部，之后 `job`、`job-gone`、`outputs` 送变化。Queen 没有提供 `jobs` 或 `outputs` 时不出现对应的一页，两样都没有就没有右侧栏。1280 px 起是一栏，开合记在本机 `formicand.queen-pane-closed`，更窄时是盖在对话上的抽屉。

**多台电脑。** 和同一个 Queen 配对的电脑超过一台时，页面可以直接在另一台电脑上工作。[电脑清单](../web/assets/controllers/computers.js)由桌面宿主给出，本机排第一；宿主读出记录之前先用上次记住的清单（本机 `formicand.computers.v1`），按离线显示。在不在线以两台电脑直连通不通为准，Queen 离线不影响。页面一次只在一台电脑上工作：切换时[管理连接](../web/assets/controllers/management-client.js)改用 `/personal-agent/computers/<设备指纹>` 这个地址，页面不重载，会话、草稿和选中项按后端分开保存。其余在线的电脑各有一条只读的目录订阅，用来列会话和标小点；看别的电脑时，本机的会话照常弹系统通知。附件还在读取或消息还在发送时不切换。正在看的电脑断线后重新上线会自动连回，被 Queen 移除则回到本机。[远程标记](../web/assets/ui/remote-computer.js)说明页面在哪台电脑上：选文件夹、在访达中打开、用本机应用打开和引用本机原件只对本机有效，看别的电脑时收起或改成上传副本；设置里属于那台电脑的几页在顶部写出电脑名，「通用」里只有辅助模型和本地数据两组属于它，写在组标题旁；换电脑时技能、MCP、Agent、记忆几页丢掉上一台的列表、选择和草稿。应用图标上的角标始终只数本机的会话。

侧栏展开时，电脑是项目列表上方的[标签](../web/assets/controllers/computer-tabs.js)，最多四个，其余收进「更多电脑」；选中的标签、列表和对话是同一块面（[样式](../web/assets/styles/work/computers.css)），打开 Queen 时也一样。切到还没有模型和项目的电脑时，侧栏保持原样，首次使用的引导只出现在主面板。那台电脑还没答复时，主面板只显示加载画面，不沿用上一台的模型，也不判断有没有配好。收起时「项目」换成「电脑」，按一下从栏里分出一条[次级悬浮栏](../web/assets/controllers/rail-dock.js)，再按收回；点一台电脑只列出它的项目和会话，点会话才切过去。这时整条收起栏都能按住拖，左右松手弹回，上下停在原处，次级栏由一小段液体牵着慢一步跟上。[液体的形状和运动](../web/assets/ui/liquid-dock.js)是纯计算：每个按钮一个带弹簧的点，两条栏和中间的连接合成一个距离场，再描出一条轮廓。只在有东西在动时逐帧画，停稳就不再占用；减少动态效果时直接到位。只有一台电脑时没有标签，收起栏仍是项目列表。

会话出了结果（完成、失败或 Maestro 来提问）而你没在看时，[任务通知](../web/assets/controllers/task-notifications.js) 把它标成未读（存在本机 `formicand.conversations.unread.v1`，和右键「标记为未读」是同一份），并请桌面宿主弹系统通知；「在看」指窗口在前台、处在工作页（没开设置页和 Queen）、打开的正是这个会话，这时不标也不弹。回到窗口、切回工作或关掉设置页时，眼前这个自动标上的会话算看过；手动标的不受影响。会话行左边只放一个状态（待回答的黄点优先于运行中的转圈），右端红点表示没看；收起的项目、640–1023 图标栏的项目图标和收起栏旁的列表里，项目显示没看的个数，代替会话数。[会话提示](../web/assets/controllers/session-attention.js) 在收起栏的「置顶」「项目」上按红色个数、黄点（有待回答）、蓝点（有会话在运行）的顺序只显示一个，观测时在回到工作的入口上显示个数，并经 IPC `formicand:attention` 让[宿主](../desktop/attention-badge.cjs)把总数画到应用图标上：macOS 程序坞角标（超过 99 显示 99+）、Windows 任务栏按钮叠加图（页面画好 32×32 PNG 传过去，超过 9 显示 9+）、Linux 启动器计数。主窗口关闭后清掉角标；Windows 上窗口从托盘重新显示时宿主补画一次叠加图。样式见 [session-attention.css](../web/assets/styles/work/session-attention.css)，设计稿在 `design/formicand.pen` 的「工作」页（会话提示与角标区）。

宽屏工作区展开或收起右侧面板时，标题栏上的面板开关应保持原位。修改相关布局后，在受影响的系统上保持窗口大小不变，实际点击开关完成一次展开和收起，比较切换前后的按钮坐标，并确认点击区域与系统按钮区互不重叠。见[桌面标题栏回归测试](../e2e/p45-titlebar-desktop.spec.js)。

项目、克隆目标和技能目录由桌面宿主的原生对话框选择。平台分支集中在 `src/platform/` 和 ESLint 点名的系统适配模块。

运行时的子进程组规则见[进程组](../src/platform/process-group.ts)。在 Windows 上，[后台作业](../src/tools/jobs.ts)通过[独立进程](../src/platform/windows-job-worker.ts)隐藏命令窗口。启动作业的 Agent 退出后，命令继续写入原日志，后续 Agent 可核验进程身份并终止[从启动时归入同一 Windows Job Object 的所有进程](../src/platform/windows-job-object.ts)。旧作业记录沿用[按进程树停止](../src/platform/windows-job-tree.ts)的方式。文件系统的原子写入和快照分别由[原子写入](../src/storage/atomic-file.ts)与[快照](../src/storage/snapshot-file.ts)负责。验证、桌面打包和源码更新通过[同一 npm 启动入口](../scripts/npm-command.mjs)选择可执行文件与参数。桌面打包入口见[打包和发布](#打包和发布)。

Agent 的命令工具按[平台命令工具](../src/kit/shell-tools.ts)决定：Windows 上凡是授予 `bash` 的地方同时提供 PowerShell，本机找不到 bash 时只提供 PowerShell。PowerShell 命令的写入目标由[PowerShell 写入解析](../src/tools/powershell-writes.ts)交给与 bash 相同的受保护路径规则。

## 架构

```text
桌面 App (desktop/ + web/) ── HTTP / SSE ──→ 后端 src/dashboard/ ──→ 运行时 src/runtime/
                                               │                    ├→ Maestro 进程（Pi，常驻）
                                               │                    └→ 子代理进程（Pi，每个工作项一个）
                                               ├→ 窗口操作 src/kit/computer/、权限 src/security/
                                               └→ 任务数据 src/workspace/、存储 src/storage/、类型 src/domain/
```

Maestro 和子代理都是独立的 Pi coding agent（`@earendil-works/pi-coding-agent`）进程。Formicand 通过 Pi 扩展 `.pi/extensions/formicand.ts` 给它们装上自己的工具、上下文和提示词，不修改 Pi 本身。

主角色对外显示为 Maestro。会话、角色配置和消息路由继续用 `main`，工具名 `ask_main` 和提示词文件 `.pi/prompts/formicand-main.md` 不变。Maestro 按需委派，Executor 在约定范围内完成工作、回报结果和验证证据。内置 Reviewer 通过 `submit_review` 提交 `pass` 或 `changes_requested`，每条问题都要标明位置、证据、影响和阻塞依据。读取旧记录时保留已有的非阻塞建议。普通只读 Agent 仍用文字回复。

依赖方向：可复用的服务不导入 CLI 入口；`src/runtime/` 不导入后端 HTTP 层；`src/gui/` 不导入 HTTP 或 CLI。能力包 `src/kit/` 只导入别的能力包；`agent/` 只导入 `src/kit/`，产品其余代码不导入 `agent/`，类型导入也一样，由 ESLint 规则 `formicand/application-boundary` 检查。ESLint 和 [架构回归](../test/architecture-boundaries.test.js) 检查这些方向。Pi 包的导入边界和允许清单见 [AGENTS 的 Pi 依赖边界](../AGENTS.md#pi-依赖边界)。

### 各层职责

| 层         | 负责                                              | 主要入口                                                                                                                                                  |
| ---------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 后端宿主   | 后端启动、进程认领与信号                          | [桌面后端](../src/cli/backend.ts)                                                                                                                         |
| 页面       | 导航、展示、草稿、SSE 订阅和用户交互              | [app](../web/app.js)、[controllers](../web/assets/controllers/)、[UI](../web/assets/ui/)                                                                  |
| 后端       | 服务装配、HTTP/SSE 路由、Maestro 进程的启动和停止 | [application](../src/dashboard/application.ts)、[routes](../src/dashboard/routes.ts)、[Run 服务](../src/dashboard/run-service.ts)                         |
| 运行时     | Pi 进程、派单、收件箱、恢复、完成判定             | [Coordinator](../src/runtime/coordinator-runtime.ts)、[子代理后端](../src/dashboard/subagent-backend.ts)、[进程](../src/runtime/agent-process.ts)         |
| 进程宿主   | 子进程组、防重复启动、限时关闭                    | [ProcessHost](../src/runtime/process-host.ts)                                                                                                             |
| Pi 接入    | Pi hook、工具注册、上下文装配                     | [扩展入口](../.pi/extensions/formicand.ts)、[runtime](../.pi/runtime/extension.ts)、[tools](../.pi/runtime/tools/)                                        |
| 窗口与权限 | 窗口会话、观察和动作、串行队列、执行权限          | [ComputerUse](../src/kit/computer/computer-use.ts)、[权限](../src/security/execution-permissions.ts)、[禁止名单](../src/kit/computer/window-blocklist.ts) |
| 数据       | 任务数据、附件、产出物、事件、文件锁、项目数据    | [工作区](../src/workspace/)、[存储](../src/storage/)、[领域类型](../src/domain/)                                                                          |
| 桌面       | 原生窗口、可信 IPC、加密凭据、退出前保存          | [main](../desktop/main.cjs)、[preload](../desktop/preload.cjs)、[backend](../desktop/backend.cjs)                                                         |

## 进程与生命周期

在 macOS 上运行 `pgrep -ifl formicand` 可以一起查看桌面端、后端和 Pi。新启动的主代理显示为 `Formicand Maestro`，执行和审查子代理都显示为 `Formicand Sub`。

**后端独立于客户端。** 后端可以单独运行（`node dist/src/cli/backend.js start|status|stop`）。关掉 App 只关窗口，后端和正在跑的任务继续，下次打开连回同一个后端。

**Maestro 常驻。** 一次 Run 由同一个 Pi 进程服务，一轮结束后进程不退出，后续消息和回调由它接着处理。Maestro 和子代理都不限制模型调用轮数。关闭会话、空闲超时或模型请求无法继续时，Maestro 进程退出。空闲退出会保留会话，下一条消息重新拉起。后端重启后，会重新接管仍在运行的 Maestro。

如果模型以 `stop` 结束这一步却只返回思考或空白，且当前没有待办或唤醒条件，Maestro 会在同一轮里带上已有工具结果继续请求一次。再次收到不完整回复时，会话显示原因，等待下一条消息。

**派单经过后端。** Maestro 调 `call_subagent` 只是向后端登记一个工作项。后端把它写进这次 Run 的持久队列，按依赖启动一个独立的子代理 Pi 进程，结束后把结论写回队列并回调 Maestro。派单只有异步一种；本轮必须等结果时用 `wait_for_subagents`。每个数据目录只有一个后端负责启动和结算子代理，后端重启后从持久记录接管。

**收件箱送达消息。** 发给 Maestro 或子代理的回调、追加消息、提问的回答和同伴消息，都先写进目标进程自己的持久收件箱。进程在每个回合边界重读收件箱；空闲时由写入方发一次通知唤醒。消息进入会话上下文后才记为已读，所以后端重启前后都能送达，而且每条只读一次。

**完成判定由程序做。** 状态和输出落盘后才算完成，不能拿最后一条回复代替。完成判定会检查有没有没结束的派单、后台任务、待回答的提问和未读消息。

**后台命令按需加载。** Maestro 用 `enable_tools` 选择 [`jobs`](../.pi/runtime/tools/jobs.ts)，就能启动、查看和停止后台命令，无需为后台运行单独确认。命令沿用前台的受保护路径和草稿写入检查，按实际工作目录解析相对路径。加载和运行后台命令都不改变项目写入权限或子代理重试次数。旧任务保留已记录的重试次数。

**后台任务结束会叫醒 Maestro。** 用 `start_job` 开的后台任务一结束，就有一条 `job.finished` 消息进 Maestro 的收件箱，带退出码和日志末尾（[结束报告](../src/runtime/job-notices.ts)）。开任务的 Maestro 在任务结束时立刻写；任务比开它的进程活得久时，同一 Run 的新 Maestro 在还有任务运行时每 2 秒看一次；结束时没有 Maestro 在跑的，由守护补写，这条消息再把 Maestro 拉起来。后两种拿不到退出码，消息里会说明。

**会话与上下文。** Pi 自己保存追加式会话记录。上下文快满时由 Formicand 换窗：模型写总结，程序带上必要的记录，接着在同一会话里继续。换窗摘要、新会话标题和提示词润色共用主机设置的辅助模型（`src/runtime/utility-model.ts`，标题在 `src/dashboard/session-titles.ts`），没设置或请求失败时用会话自己的模型。[工作记录](../src/runtime/session-work.ts)从当前 Pi 分支重建消息、工作树和派单归属。在线换窗和[离线换窗](../src/runtime/main-message-edit.ts)共用[交接页](../src/runtime/session-handoff.ts)。接口已报超限时直接按持久记录交接。

交接页优先保留当前工作的最初要求、最近更正和有修改记录的请求。未归属工作的消息从最新一条开始选取完整原文，按原顺序展示。超出预算时列出省略条数、最早和最新的消息编号。其他工作按最近一次用户请求的时间倒序排列，空间内每项占一行，只列名称、条数和最新编号。可用 `read_history` 按编号回读或用 `search_history` 检索。用户后续更正优先，旧的交付指示不自动授权新工作。

[会话笔记](../src/runtime/session-notes.ts)沿用旧版文件，换窗时与当前工作笔记分栏保留。`session_notes` 默认读写当前工作笔记，未选中工作时读写会话笔记。Maestro 在草稿、正式开发或主题中都可用 `scope: "session"` 读写会话笔记，当前工作保持不变。没有工作树时，用 `focus` 分开记录不同主题，`topic` 取 `new`、`list`、已有主题 ID 或 `session`。

**局部整理。** Maestro 和子代理可用 [`clear_context`](../src/kit/session/context-windows.ts) 的 `inspect` 查看窗口用量、已标记与重复结果可节省的 token 数、可选总数、本次展示数和单批标记上限。一次最多展示 24 条。列表连同统计的预算取 1,024 个估算 token、剩余空间的 10% 和距 82% 用量的余量三者中的最小值。放不下候选时仅返回统计和继续工作的提示。推荐跳过已标记、重复、失败和预计节省不足 64 token 的结果。先看节省量，同一数量级内优先看命令和同参数返回不同内容的调用，再看具体大小和距今轮数。每条附结果与调用编号、预计节省量和后续同目录同参数的调用次数。文件显示相对当时工作目录的路径，目录外、用户主目录缩写和文件 URL 仅显示文件名。命令仅展示首行前 80 个字符，遇到凭据字段遮住余下内容。

`action` 必填。`mark` 接受同一会话分支内已完成的结果 `ids`，单次最多 12 条，可跨工作选择。任何编号重复或无效时整批拒绝。在普通批次达到清理条件时，`inspect` 列出候选后会给模型一步选择时间。达到清理门槛后连续查看或用量超过 82% 时不再等待。标记有效时把编号追加为 `formicand-context-mark` 自定义条目，重启后从当前分支恢复。标记只影响清理顺序，不改动旧消息或触发清理。兼容旧调用 `fold`，忽略其 `summary`。重要结论通过 `session_notes` 保存。只有显式传入 `window` 才会请求手动换窗。

上下文用量超过 100,000 token 和窗口一半中的较小值时，清理一批至少能节省该门槛一半的结果。超过窗口的 82% 时允许较小的批次。优先处理已标记项，其次是重复结果、可重新获取的结果和其他输出，同组从旧到新。保留最近五条、技能、用户答复、尚未收到回调的派单和最近一次开发或预览记录。容量首次超过 75% 时，运行时先检查自动清理后的用量。已标记或重复结果够下一小批时继续工作。只有标记能改变下一批释放对象时才建议查看一次候选，跳过不确定的结果，最多处理一批后继续任务。可释放量不足或清理后仍超过 82% 时提醒保存交接笔记。每个窗口最多给一次整理建议和一次笔记提醒。模型已经主动查看过候选时跳过重复的查看建议。通过 `read_history` 按编号回读原文，编号未知时用 `search_history` 检索。旧配置中的 `contextTrim` 不再生效，模型设置不再返回该字段，原 `POST /api/model-settings/context-trim` 路由已移除。

**异步回答。** 新提问带 `delivery: "inbox"`。Maestro 可继续独立工作，仍有待答问题时不能完成任务。回答按 `requestId` 写入对应 Run 的 `human.answer`，附带明确跳过的题号和提案执行结果。暂停期间保留回答，继续时一起送达。停止本轮会取消本轮待答问题。早期由工具原地等候的问题恢复时仍按旧版回答文本展示。等候运行名额时只排队唤醒请求，新旧回答都保留在收件箱，待会话持久化后按消息 ID 确认送达。

**Queen 派来的活。** [接活服务](../src/dashboard/node-jobs.ts)把每件活和它所在的会话记在数据目录的 `node-jobs.json`，活的编号不变，重复送达只会找到同一件。Queen 只能查看、补充、回答和停止记在里面的活，其他会话一律当作不存在；这些会话带 `dispatchedBy: "queen"` 标记。启动被拒绝时不留记录和空会话，把原因交回 Queen。添加 MCP、安装技能和修改 Agent 的确认标为 `ownerOnly`，后端拒绝代答。状态分为排队中、启动中、进行中、等答复、已完成、失败和已停止；一轮结束后仍有后台命令、子 Agent 或待送达消息时算进行中。停止会一并结束后台命令和定时唤醒，留下的记录和还没读到的答复随下一条消息读到，不再叫醒会话；后端正在跑的合入检查不中断，结果回来前仍算进行中。在电脑上暂停的会话只能在那里继续或停止。某件活的记录损坏时，批量查询把它标为读不出来，其他照常返回。[回答提问](../src/dashboard/human-answer.ts)与客户端共用。

**常驻与接续。** 新活占常驻名额（`mainCapacity.resident`），在这类会话里说的话和对提问的答复都算接着做，占接续名额（`continuation`）；没配置时是 3 和 2，接续为 0 时共用常驻名额。本机自己开的会话不占名额。新活先按类别排队，状态里带同类中的第几位，轮到时才由接活服务挑会话：优先用同项目里没占常驻名额的常驻会话，都在忙才新开，所以每个项目的常驻会话不超过常驻名额数。上一件已经做完，也没有草稿和未合入的开发时，新活接在同一个会话里，并记下上一件结束在哪条回复；上一件在等答复、已停下、失败或还有改动没合入时，它留在原会话，常驻复制到最近一条完整回复为止的对话，去新会话接着干，提问、开发记录和工作树都不用搬。以后再提到已经让出会话的活，就从它结束的那条回复复制出一份继续。Maestro 只剩提问要等时，名额服务在 2 秒内关掉它的进程、收回名额（`restOnQuestion`），答复到了再用接续名额拉起。会话记录里的 `slotKind` 是上一次用的名额类别，后端重启后未完的活按它继续。

排队中的活不接受补充；停止会话，以及归档、删除会话或项目，都会把它撤出队伍。没能启动的新活不占会话，原因留在队伍里，Queen 再次送达时重试；会话里没能启动的内容，在会话再收到新内容时先重新启动，并说明上次失败的原因。

**直接操作另一台电脑。** 主人的电脑两两直连，Queen 只发通讯录，不经手操作。[通讯录](../agent/directory.ts)写着每台电脑的名字、公钥、种类、Tailscale 地址和端口；服务器版只拿到可以进来的电脑的公钥。每台电脑把通讯录存进 `personal-agent.json` 的 `directory`，[据此](../src/kit/link/computers.ts)决定放谁进来，也据此去连别的电脑，所以 Queen 离线、应用重启后照常能用。有别的电脑会连来时才监听端口，默认 47822（`FORMICAND_COMPUTER_PORT` 可改，被占用时换一个空闲端口，实际端口由通讯录告诉对方）。

页面向 `/personal-agent/computers/<设备指纹>/api/…` 发的请求，由桌面宿主沿直连送到那台电脑的宿主，用那边窗口的会话访问那边的后端。请求和回复双向流式传送，上传、下载和事件流都走这条路，每条流按接收方读取的速度放行。会话凭据不离开所在的电脑。直连没通时立刻回 502 和 `computer_offline`；请求送出后断线时回 502 和 `computer_unreachable`，页面按断线处理：改动类命令先查回执，没有收到才用同一个编号重发。Queen 说对方在线而直连不通时，没报过端口的算版本太旧，报过端口的算连不上。

和同一个 Queen 配对就算信任，不另外确认；要收回，在 Queen 设置的「设备」里移除那台电脑，其他电脑收到新的通讯录就断开它。当时连不上 Queen 的电脑，要等重新连上才知道。Queen 的大脑不能走这条路，它只能用上面的接活接口。

**服务器版。** 没有界面的机器运行 `node dist/src/cli/server.js serve`，它和桌面用同一套后端代码和同一份数据目录，差别是[后端自己连 Queen](../src/server-edition/queen-link.ts)。它以 `kind: "server"` 配对，Queen 按配对时记下的类型只让它接活和被操作，不能和她对话或改她的设置；别的电脑也按通讯录里的类型拒绝它连入。设备密钥原样存在权限 600 的 `personal-agent.json` 里，因为没人登录时不一定有钥匙串；桌面版加密的密钥它读不了，反过来也一样，换版本后要重新配对。配对由 `formicand pair` 经[后端接口](../src/dashboard/queen-link-routes.ts)发起，只认本机的宿主凭据：从别的电脑切过来的窗口和 Queen 都改不了配对；在这里干活的 Agent 运行 `formicand` 会被拒绝，命令靠它继承的 `FORMICAND_RUN_ID` 认出来。转给后端的请求用一个只在内存里、名字固定的会话。

**Queen 派活。** 大脑用[派活工具](../agent/brain/node-tools.ts)派活、查看、补充、回答和停止，由服务里的[派活记录](../agent/node-jobs.ts)经[节点请求](../agent/nodes.ts)转给对应电脑。每件活先写进数据目录的 `jobs.json` 再发出，编号不变。没确认送到的每 30 秒重发一次，10 分钟仍没送到就放弃并告诉 Queen；送到后启动被打断的也靠重发继续。给已经结束的活补充一句却没确认送到时，靠那台电脑记下的最近一条消息的编号判断：编号对上了就按新的结果再汇报一次，10 分钟还没对上就当作没送到，原来的结果照旧。派活时电脑不在线就直接拒绝。程序在内容末尾写明做到可以合入就停下，只有派活时带 `merge` 才说明主人已同意直接合入。服务每 5 秒向在线电脑核对未结束的活，电脑重新连上时立刻核对。活结束、停下或提问时，以 `<message from="node">` 告诉大脑，其余状态变化不叫醒它；大脑还没读到上一条时，新消息合并成下一条。消息进入大脑的会话后才记下已汇报，服务重启不会漏报；大脑没能收下时隔一段时间再报。某台电脑读不到回复，不影响其他电脑的汇报。电脑返回的内容放在 `<job>` 里，只当材料。每件活还记下所在的会话和最近 40 步经过（派出、排队、开始、提问、回答、补充和结束），供主人的页面显示；主人移除那台电脑后，它的活记为「电脑已移除」，不再等处理，也不向 Queen 汇报。页面经设备连接只能读 Maestro 最近的回复（`GET /jobs/<编号>/reply`），派活、补充、回答和停止只有大脑的工具能用。对话页不显示这类消息的原文，只显示 Queen 的回复；终端对话也显示这些回复，进入时补上主人上次说话之后的。换窗交接页的用户原话不含这类消息。

**Queen 的产出。** 一轮结束时，[产出记录](../agent/outputs.ts)查看她最后一段回复里用链接或行内代码写出的文件，这一轮里写过的就记进数据目录的 `outputs.json`，留最近 200 个，同一个文件只留最新一次。工作目录外的文件登记成引用后才能预览，原路径不发给页面；超过 20 MB 的只列出名字，要到 Queen 所在的电脑上打开；她自己的数据不会算作产出。

## 需求交付流程

Maestro 根据用户想拿到的结果选流程。问答、排查和只读审查直接处理。Git 项目中的改动默认在隔离的工作树里完成。用户对提交、合入和发布的限制在后续调整和流程切换时继续生效。

| 用户目标              | 工作方式                                                     | 结果在哪里看                               |
| --------------------- | ------------------------------------------------------------ | ------------------------------------------ |
| 解释、排查或查历史    | 读取证据，需要时用 `project_read` 查记录                     | 对话中的结论与依据                         |
| 只登记功能            | 先查归属，确实缺少独立功能时再登记，到此结束                 | 项目需求台账                               |
| Direct 试改或连续微调 | 同一草稿复用工作树，不同试改各用一个工作树                   | 对话中的文件、差异和自查结果               |
| 交付功能或修复        | Maestro 实现和自查，按开发基线的项目规则决定是否需要独立审查 | 需求面板的需求记录、开发、审查、合入和交付 |

Maestro 的[文件和命令工具](../.pi/runtime/tools/main-files.ts)随当前会话切换目录。打开或接续开发、恢复开发、开始 Direct 和移交草稿后，相对路径指向对应的工作树。此时 `edit` 和 `write` 拒绝写回原项目，仍可读取。合入完成、暂停或撤回后回到项目目录。

### 按需加载工具

[工具组](../.pi/runtime/tools/capabilities.ts)决定本次请求携带哪些工具说明和参数。用 `enable_tools` 查看可用组或按组启用。普通委派直接使用 `call_subagent`，管理可复用 Agent 时才启用 `agents`。支持图片输入的模型在本轮收到图片附件或工具返回的图像后自动获得 `images`，也可以主动启用。任务授权、执行主机和模型能力仍由程序检查。

Maestro 根据当前请求、已有成果和之前的约束选择[内置交付技能](../.pi/skills/requirement-delivery/SKILL.md)的 `mode`。默认 `read` 加载 `project_read`，包括 `development_get` 与 `development_query`。试改用 `preview` 加载 `project_preview`。正式交付用 `development` 加载 `project_read` 和 `project_development`。同名的外部技能不触发切换。新增长期功能要单独启用 `project_create`，写入前按标题核对当前项目中的同名功能和别名，返回匹配记录供核对。操作成功后立即收回。整理台账或操作看板单独启用 `project_admin`。

[工具组选择](../src/runtime/task-tool-selection.ts)按当前工作保存，重新打开时再检查权限。同一工作、同一上下文窗口内，续改、插问和回调保留已加载的工具及其顺序，新增工具追加到末尾。新指令会收回未使用的 `project_create`。切换工作或换窗时根据当前阶段和已保存的工具组重新选择，未绑定工作的临时选择只保留一轮。每次刷新都检查权限、模型能力和主机状态。[目录观察](../src/runtime/checkout-state.ts)比较 Git 提交、分支、差异和前 128 个路径的文件元数据。只将相同观察版本的工具结果作为复核线索，正式审查仍按冻结提交执行。原请求重试时先恢复对应工具，再重放原请求。旧版 `project_ledger` 仅为原请求重试保留。修改工具集合时用 [Pi 请求测试](../test/main-system-prompt-pi.test.js) 和 [重试测试](../test/main-request-retry-pi.test.js) 同时核对实际请求和写入结果。

### Direct 连续调整

Maestro 用 `project_preview` 的 `direct` 接续当前草稿，省略 `draftId` 且没有活动草稿时新建。独立试改用 `draftId: "new"` 和短标题，`draftId: "list"` 仅列出现有草稿，传具体编号切回原工作树。旧版未分组的目录作为 `original` 原样接续。[本地索引](../src/dashboard/direct-draft-index.ts)按项目和会话记录工作归属，目录在 `runtime/development-workspaces/direct/` 下。只有本机的会话入口 `POST /api/tasks/:taskId/developments` 接受 Direct 操作。后端核对 Git 工作树登记、所属分支和起始提交。新分支把会话和目标的哈希各缩短至 24 位，已有长分支可继续使用。允许在起始提交之上继续提交。恢复时先核对已有差异。原始项目目录里的未提交修改留在原处。

`preview_direct` 和 `promote_direct` 核对当前草稿编号。移交前将来源草稿编号记录在新建的本机工作区标识里，失败重试时核对来源，即使基线相同也不会用别的草稿替代。接续同一次开发沿用原草稿的笔记和工具选择。Direct Executor 在派单时绑定该目录，切换草稿不改变已有派单，仍在执行的派单会阻止移动工作树。正式独立审查使用冻结的候选版本。

`preview_direct` 以起始提交为基准，用独立的临时索引收集已提交、工作区和未忽略的新文件差异，保留实际暂存区。折叠后显示最近一次成功的预览。对话预览最多列出 100 个文件和 24,000 个字符，审查规则检查完整路径列表。自查结果由 Maestro 提供。Direct 无需登记需求，也不会生成交付进度。

删除会话或项目先预检关联的全部草稿，取消时保留原工作树和当前选择。确认删除后清理干净的工作树。有未交付修改时，两个删除接口会返回 `direct_changes`。用户可取消、保留完整工作树（`?direct=save`）或明确放弃（`?direct=discard`）。原仓库失联或选择保留移交中断的草稿时，后端把工作树移到 `direct/saved-*/`，以免丢失唯一副本。已改名的正式分支随草稿归档到 `formicand/saved/`，供同一开发重新接入时复用原分支名。响应中的 `savedDirect` 列出保留路径。明确选择放弃时，即使原仓库失联也移除对应的本地副本。

通过「设置 → 通用 → 管理草稿」可查看和删除已保留的工作树。列表按需读取 `direct/saved-*/` 归档和当前工作区有 `.saved` 标记的原位草稿。标记与目录身份绑定。仍有会话的工作树和旧版未标记的原位目录不会列出。原仓库失联时显示目录里的文件名。后端的[草稿服务](../src/dashboard/direct-drafts.ts)在 `GET /api/direct-drafts` 返回本机列表，`GET /api/direct-drafts/:id` 返回预览，`DELETE /api/direct-drafts/:id` 删除单份草稿。使用列表返回的标识，后端在持锁时再次核对会话归属和目录身份。原仓库失联期间删除或归档的工作树会在 Git 里留下登记和分支。仓库恢复后，新开 Direct、删除会话或删除草稿时，后端移除指向已不存在的 `direct/<hash>` 目录的登记，仍有归档副本或已锁定的登记保留。分支没有新提交时一并删除，在设置里删除的草稿连同提交一起删除。

用户要求合入草稿时，先用 `project_read` 定位所属功能，再用 `project_development` 的 `promote_direct` 携带需求 ID、目标和完成条件。程序把原工作树移交给开发记录，保留起始提交、已提交内容和未提交的修改。已有未结开发或移交中断时，先核对开发记录与两边的工作树。正式验收以最终候选为准。

### 正式交付

1. Maestro 先按用户原话查询台账，再只读调查。确定改动文件后，用 `project_read lookup` 的 `paths` 按仓库相对路径精确查找。按命中的合入次数降序排列，一次合入只计一次。选定功能后读 `context`，最近十条历史各列出前 20 个文件和总数。别名是功能的其他叫法，仅由台账创建或更新时显式填写。开发记录使用 `runtime/development-workspaces/` 下的独立工作树。Maestro 的文件和命令工具自动使用当前开发或 Direct 工作树，暂停、撤回或合入后回到项目目录。
2. Maestro 在提交后自查。程序按实际差异检查基线 `AGENTS.md` 的独立审查表，命中时要求独立 Reviewer。已经送审的候选不能降为自查。候选改变后重新验收。
3. `freeze_candidate` 冻结提交。程序从基线读取受保护路径和原因，列入 Reviewer 的任务说明。采用文档登记表的项目在冻结前检查登记。Reviewer 用 `submit_review` 提交结论、发现和报告。Maestro 修正后用 `previousReviewId` 送复审，合入以最新审查通过的候选为准。仅自定义 Reviewer 用文字答复时，Maestro 用 `complete_review` 记录结论。
4. 合入服务在临时工作树组合候选和目标。本机的可重复检查可用 `request_merge`、`selfCheck: true` 和 `mergeChecks` 一次执行。目标仍在基线、组合内容等于候选、命令一致时，同一进程直接发布这次验证过的合并提交。目标推进时重跑组合检查，配置变更时停止。跨后端、依赖外部状态或需单独安装验收时，Maestro 提交 `checks`，合入服务另跑 `mergeChecks` 或已记录的验收命令。验收命令可生成未跟踪文件。保持 HEAD、暂存区和已跟踪文件不变，安装依赖时用锁定版本的命令，格式化工具使用检查模式。环境失败可修正命令后重试原候选。发布前再次核对目标，目标推进时重新组合。
5. 普通历史取自需求标题。业务规则或范围变化时用 `ledger.summary` 或 `ledger.description` 更新。合入成功后后台同步交付记录。

会话内 自查在返回 `pending` 前先校验输入并在 `development-workspaces/merges/` 落盘通知记录。后端重启时，[恢复服务](../src/dashboard/check-recovery.ts) 通知 Maestro 核对中断的操作，清理遗留的独立验收工作树。Maestro 先查询合入状态，再决定是否重新执行。合入请求和执行操作拒绝只读标记、跨会话身份及子资源路径。

同一需求已有进行中的开发时，`create` 接续当前开发，在本机准备现场。升级前未并入的工作树保留在原处，`get` 的 `unintegratedWorkspaces` 列出路径。`get` 带 `full: true` 返回完整记录及审查、合入和交付。合入结果由程序唤醒 Maestro。各动作的参数见 `requirement-delivery` 技能。

用户叫停时，Maestro 按用户的意思暂停（`pause`）或撤回（`withdraw`），都要写原因。暂停的开发仍占着这条需求，保留现场，用 `resume` 继续。撤回会取消需求的看板卡片；如果这个功能从没有开发合入过，台账里的需求随之停用。台账查找仍能找到停用的功能，并带上撤回原因。用户要把它拿回来时，Maestro 新建开发并用 `continues` 指明接续哪次撤回，停用的需求随之恢复，从目标分支重新开始。

合入或撤回的开发，等它的工作项都结束后，后端删除它的需求现场、票的 worktree 和对应分支，记录里的现场状态改为 `removed`；暂停的开发全部保留。后端启动时也按同样规则清理一遍，并删掉没有 worktree、也不属于进行中或暂停开发的 `formicand/` 分支。交付面板的 diff 和打开文件此后从项目仓库读。需求面板把暂停的放在「进行中」并整体置灰，撤回的放进「已撤回」。

## 数据布局

```text
~/.formicand/                      可用 FORMICAND_HOME 改位置
├── config.json                    配置（0600）
├── credentials.json               模型和搜索密钥（0600）
├── workspace/
│   ├── index.sqlite               本机索引：项目清单和每个会话的状态
│   └── <taskId>/                  每个任务的数据，见下
├── runtime/
│   ├── project-data.sqlite        项目数据库（默认引擎）
│   ├── development-workspaces/    需求开发现场和 direct/ 下的会话工作树
│   ├── main-capacity/state.json   外部 Maestro 名额
│   ├── node-jobs.json             Queen 派来的活和常驻会话
│   └── web-search-rests.json      额度用完或限流、暂时不问的搜索服务
├── pi/                            Pi 的状态目录
├── memory/                        Maestro 的记忆：user/ 和 projects/<projectId>/
├── personal-agent.json            和 Queen 的配对、设备密钥与通讯录（0600；桌面版加密，服务器版原样）
├── client-sessions.json           App 连接后端的加密凭据
├── composer-drafts.json           输入框草稿
├── ui-preferences.json            界面上记住的选择
└── logs/
```

每个任务的目录：

```text
<taskId>/
├── task_events.jsonl             任务事件（状态在本机索引里）
├── inputs/<uploadId>/             附件副本和元数据，引用只保存元数据
├── artifacts/                     最终交付的文件
├── visual/images/、downloads/     截图和读过的图片、浏览器下载
├── agents/main/work/              Maestro 的草稿和中间材料
├── agents/subagents/<id>/         子代理的工作目录和待验收文件
├── sessions/main/pi/              Maestro 的 Pi 会话
├── sessions/<agentId>/pi/<callId> 每个子代理的 Pi 会话
└── runs/<runId>/                  Run 的事件、派单队列、收件箱和结果
```

- 中间材料放 `work/`，子代理的候选文件放 `deliverables/`，Maestro 验收后用 `publish_artifact` 发布到 `artifacts/`。界面的产出物面板只显示 `artifacts/`。
- `sessions/main/tool-capabilities.json` 保留会话选过的持久工具组。项目操作、看图和管理 Agent 的选择不从该文件恢复。恢复时重新检查当前工具、模型输入能力和有效授权。
- `sessions/main/request-retry.json` 保存最近一次 Maestro 模型请求的原文，用于请求失败后原样重发。快照必须明确记录原协议（Chat Completions、Responses 或 Anthropic Messages），重试时不套用当前连接的默认协议。它含未脱敏的用户内容，权限 0600。
- 开发版和正式版也共用，所以不能同时打开两个默认的桌面实例。测试时用 `FORMICAND_HOME` 或 `FORMICAND_DESKTOP_DATA` 换一个目录。

## 项目数据

项目、需求台账、看板、Maestro 会话、开发记录、审查和合入记录由 [项目数据服务](../src/workspace/project-data-service.ts) 统一持有。后端启动时按配置打开 SQLite 或 PostgreSQL 并执行版本化迁移，SQL 差异封装在 [存储适配器](../src/storage/project-data/) 里，业务代码不按数据库分叉。其他后端可以经 [远程客户端](../src/workspace/project-data-remote.ts) 共用同一份数据，只登记自己的本机目录。任务、Pi 会话和现场目录始终留在执行它们的后端上。本机的项目清单和各会话的状态、标题、所属项目记在存储目录的 `index.sqlite`（[本机索引](../src/storage/local-index.ts)），不进共享数据，共享数据连不上时仍能列出本机项目和会话；会话只记项目 ID，文件夹从项目清单读。配置方式见 [配置](../README.zh-CN.md#项目数据)。

[本机项目清单](../src/workspace/project-catalog.ts)按存储目录加锁。添加和移动项目时，[目录绑定服务](../src/workspace/project-bindings.ts)先核对当前后端的项目 ID 和目录，在台账确认绑定后写入本机索引。台账读取、会话加载和启动 Run 不能改写已有绑定。移动时核对原目录，远端响应丢失时按同一后端、项目 ID 和目标目录回查。本机 SQLite 写事务不等待网络。

启动时按目录释放顺序核对旧版移动记录。另一个本机项目正在使用旧目录，或保留的项目事件能证实该次移动，才可修复早于清单变更的旧绑定。旧版 `runtime/projects.json` 与台账的项目 ID、目录一致时可以恢复旧身份。若本机已为同一路径分配了新 ID，仅在该 ID 没有共享项目记录、所属会话都未启动时，才在同一事务中更新项目和会话归属。检查不清理历史记录。缺少旧清单时，用户可在添加窗口选择恢复原项目。

`POST /api/projects` 遇到目录冲突返回 `409 project_directory_conflict`。响应含 `details.restoreProject` 时，可以在原请求中带上该项目的 `restoreProjectId` 重试，服务端会重新核对归属。已有的 `projectId` 用于显式映射共享项目，不能与 `restoreProjectId` 同传。远端通过 `POST /api/project-data/bindings/check` 按声明的后端身份分批核对，响应不列出其他工作目录。共享部署先升级持有台账的服务，再升级使用它的后端。旧服务缺少核对接口时仍可查看本机清单，添加和移动会提示升级。

合入服务按合入提交与第一父提交的差异记录文件路径。第 18 版项目库用 `NULL` 标记未补录的合入，后端首次打开本机项目时由[补录服务](../src/workspace/merge-path-backfill.ts)读取 Git。缺少仓库或提交时保留空值，后续打开仍可补录。已记录的空差异保存为 `[]`。

交付阶段视图按所选开发记录批量读取审查计划。远端从项目数据服务的一次响应获取同一开发记录的阶段。

## 后端接口

所有接口都在 `127.0.0.1` 上，检查 Host 和 Origin，需要客户端会话凭据。路由定义在 [routes.ts](../src/dashboard/routes.ts) 和各个 `*-routes.ts` 里：

| 前缀                                             | 内容                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/tasks`                                     | 任务、消息、Run、派单、产出物、窗口操作                                                                                                                                                                                                                                                                                      |
| `/api/browser-sidebar`                           | POST，本机桌面端按扩展配置标识调用 `list`、`detail`、`open`、`create`、`send` 和 `stop`。变更请求带 `operationId`，复用 Maestro 运行和附件服务。                                                                                                                                                                             |
| `/api/tasks/:id/browser-project`                 | POST，传入 `projectId`，将空闲的临时浏览器会话移到已有项目，保留会话 ID、历史、附件及浏览器关联。                                                                                                                                                                                                                            |
| `/api/tasks/:id/project-files`                   | GET，`folder` 浏览项目相对目录，`q` 在整个索引中搜索文件名或路径，`offset` 从 0 起每页最多 30 项，超出范围时返回空页。已删除的文件、符号链接等返回 `unavailable` 标记。读取单个文件通过 `project-file`：相对路径和指向项目内的完整路径按项目规则读取，其他完整路径可预览本机任意可读的普通文件（不读目录、设备和网络共享）。 |
| `/api/events`                                    | SSE 事件流，断线后按序号补齐                                                                                                                                                                                                                                                                                                 |
| `/api/projects`、`/api/tasks`                    | 项目、台账、看板、Maestro 会话、开发与合入记录；台账动作（`lookup`、`context`、`tidy` 等）是发到 `/api/projects/:id/ledger`（或 `/api/tasks/:id/ledger`）的 POST                                                                                                                                                             |
| `/api/node`                                      | 已配对的 Queen 经桌面宿主能用的接口：`GET /projects` 列出本机项目，`GET /resources` 读系统和资源占用；`POST /jobs` 接一件活，`GET /jobs?id=` 查状态，`GET /jobs/:id` 另带最近回复，`POST /jobs/:id/message`、`/answer/:questionId`、`/stop` 补充、回答、停止。Run 凭据不能用                                                 |
| `/api/queen-link`                                | 只在服务器版有，只认宿主凭据：`GET` 看和 Queen 的配对与连接，`DELETE` 取消配对，`POST /pair` 用配对码（不给就接入本机的 Queen）配对，逐行返回 `pending`、`paired` 或 `failed`，请求断开即取消                                                                                                                                |
| `/api/self-update`                               | 只在服务器版有，只认宿主凭据：`GET` 看版本和升级状态，`PUT` 开关自动升级，`POST /check` 检查，`POST /install` 立即升级                                                                                                                                                                                                       |
| `/api/project-clones`                            | Git 克隆：开始、列表、进度、取消、重试（`POST /:id/retry`）和移除（`DELETE /:id`）                                                                                                                                                                                                                                           |
| `/api/project-data`                              | 项目数据服务的描述、项目列表和目录绑定（`DELETE` 解除本后端的绑定，最后一个后端解除时删除该项目的共享记录）                                                                                                                                                                                                                  |
| `/api/composer`、`/api/uploads`                  | 草稿、附件上传、预览与下载                                                                                                                                                                                                                                                                                                   |
| `POST /api/host/attachment-reference`            | 桌面宿主向选定的本机后端注册文件或文件夹引用                                                                                                                                                                                                                                                                                 |
| `/api/model-settings`、`/api/models`             | 模型供应商和模型                                                                                                                                                                                                                                                                                                             |
| `/api/agents`、`/api/skills`、`/api/mcp`         | 自定义 Agent、技能、MCP 服务                                                                                                                                                                                                                                                                                                 |
| `/api/memory`                                    | 记忆；Maestro 经 `/api/tasks/:id/memory` 读写，经 `/api/tasks/:id/history` 搜、读本项目的其他会话                                                                                                                                                                                                                            |
| `/api/computer`                                  | 窗口访问状态                                                                                                                                                                                                                                                                                                                 |
| `/api/web-search-settings`、`/api/main-capacity` | 联网搜索、外部 Maestro 名额                                                                                                                                                                                                                                                                                                  |
| `/api/backend`、`/api/host`                      | 后端实例身份、桌面宿主专用接口                                                                                                                                                                                                                                                                                               |

在源码目录使用 `npm run data -- paths` 查看路径，使用 `npm run data -- backup --to PATH`、`npm run data -- restore --from PATH` 备份和恢复项目台账。

改接口时，同时改生产者、消费者和行为测试。

`GET /api/projects/:id/directory` 读取本机项目的 `projectDirectory`。读取绑定不创建工作区。

`POST /api/composer/polish` 接收非空 `draft`、可选的 `projectId`、会话模型选择（`profileId` 和 `model`）、最近一轮正文 `previousTurn`（`user` 最多 2048 字符，`assistant` 最多 4096 字符）、当前附件名 `attachments` 和草稿中 `@` 引用的路径 `files`。返回 `{ text }`。请求断开时取消生成，失败保留草稿。

`POST /api/tasks/:id/human/:requestId/answer` 接收 `answer`，或按提问顺序提交 `parts` 数组。每项为非空字符串，选填题可用 `null` 表示跳过。提案只接收整项决定，MCP 的 `secrets` 单独提交。已关闭或已换 Run 的请求返回 409。

## Pi 命令执行适配

Maestro 和子代理执行 shell 命令时使用 `AI_AGENT=formicand`，长输出写入 `formicand-bash-*.log`。

[Shell 策略](../scripts/cli-shell-policy.json) 固定 Pi 版本、文件哈希与替换位置。构建检查替换后的 JavaScript 语法，启动时核对锁定的源码。升级或回滚 Pi 时同步核对这份策略，并运行运行时构建和 [shell 身份回归](../test/cli-shell-identity.test.js)。

相邻版本的会话续跑覆盖见 [Pi 会话兼容测试](../test/p46-session-compat-pi.test.js)。

## 信任边界

- 后端只监听本机。桌面用随机端口，主窗口经可信 preload 通信，渲染进程没有 Node 权限。常驻 Maestro 的窗口工具在发现和执行时读取所属后端发布的当前端口，沿用业务凭据。后端重启换端口后，同一个 Maestro 照常使用窗口工具。
- 能从别的机器连进来的只有加密连接的端口：Queen 的 47821，和每台电脑给主人其他电脑用的 47822。两者只绑 127.0.0.1 和本机 Tailscale 地址，按公钥放行；服务器版和已移除的电脑连不进别的电脑。
- 密钥不进页面状态、源码、日志和安装包。
- 模型密钥只发给填写它时的那台服务器：地址的协议、主机或端口变了又没有新密钥时，保存、试连和读模型列表都在发请求和写配置之前拒绝（[sameModelServer](../src/kit/model/model-settings.ts)，后端和 Queen 共用）。从已配对设备改 Queen 的模型更严，地址只要变了就要重新填。启动环境的 `FORMICAND_API_BASE` 指到另一台服务器时也一样，必须同时给 `FORMICAND_API_KEY`，否则后端和命令行都不启动这一轮（[launchKeyProblem](../src/runtime/role-models.ts)）。新密钥先存、新地址后写，地址没写成就把旧密钥放回去。
- 窗口访问在桌面版连接执行后端时开放，macOS 另需屏幕录制和辅助功能两项系统权限；系统权限只能由桌面宿主申请，Agent 不能自己开启，见 [内置能力](../README.zh-CN.md#操作本机窗口)。
- 窗口访问只管窗口操作，不是整个产品的系统沙箱：Agent 执行的命令不受操作系统隔离。
- 当前公开 Beta 面向 macOS 14+ Apple Silicon。Windows 11 x64 为下一交付目标，Windows 10 x64 为兼容验证目标，Linux x64 为实验性适配目标。

## 日常修改流程

1. 从 [代码地图](#代码地图) 找到负责这个行为的模块、它的消费者和测试，读目标目录的 `AGENTS.md`，再到 [坑点](pitfalls/README.md) 里找和本次工具、路径或接口相关的条目。
2. 先复现，再跑已有的相关测试。修在负责的模块里，入口文件只做装配。
3. 加一个能覆盖原来失败的测试。异步行为要覆盖归属、取消、迟到的返回、冲突和退出恢复。
4. 按改动范围验证：先跑相关测试，再跑 `npm run verify`。纯文档改动只跑 `npm run check:docs` 和 `npm run format:check`。影响面大的改动跑 `npm run verify:full`。
5. 同一个改动里同步更新相关文档。提交说明写清楚问题和结果、涉及的模块、跑过的检查和没验证到的范围。

### 跨平台改动的分工与交接

1. **按模块职责组织代码。** 共享业务逻辑和页面保留一份实现。系统差异集中在桌面宿主或平台适配模块，页面按能力和布局属性选择行为。共享代码、平台适配和打包脚本均可在具备所需工具链的开发环境中编写。见[跨平台行为](#跨平台行为)。
2. **按产物选择构建环境。** 在项目支持的目标操作系统和架构中运行打包命令。符合条件的物理机、虚拟机或 CI runner 均可。例如，在 Linux x64 虚拟机内运行 `npm run desktop:dist` 即可构建 Linux x64 AppImage。见[打包和发布](#打包和发布)。
3. **按行为选择验证环境。** 纯策略用例可在任一支持的开发环境运行。依赖系统能力的行为，在提供该能力的环境复现和验证，例如 Windows 的窗口缩放、macOS 的 Keychain 或 Linux 的 Wayland 会话。见[桌面平台覆盖](testing.md#桌面平台覆盖)。
4. **让结果能对应到代码和产物。** 跨环境复测使用同一候选提交，记录 SHA、实际系统和架构、执行命令与结果。安装包验收同时记录产物校验值。

## 检查命令

| 命令                                         | 检查什么                                                                           | 什么时候跑                |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------- |
| `npm run test:unit -- --file test/x.test.js` | 指定的 Node 测试，默认先构建                                                       | 每次相关修改              |
| `npm run verify`                             | 运行时和页面资源构建、源码卫生、lint、扩展类型、增量格式、文档链接、发布执行器自测 | 完成一项修改后            |
| `npm run verify:full`                        | 完整构建、静态检查和全部 Node 测试                                                 | 发布前、影响面大的改动    |
| `npm run check:ci`                           | GitHub 上跑的轻量检查                                                              | CI 自动跑                 |
| `npm run check:source`                       | 有没有提交私有配置、密钥、个人路径和不该提交的产物                                 | 提交前                    |
| `npm run check:docs`                         | 文档里的本地链接和标题锚点                                                         | 改了文档或代码路径        |
| `npm run test:browser`                       | Chromium 和 Electron 用户流程                                                      | 改了页面、HTTP 和页面联动 |
| `npm run test:desktop`                       | 打包后的 App：设置、会话、退出重启、模拟升级。先 `npm run desktop:pack`            | 改了桌面宿主或打包        |
| `npm run test:release`                       | 发版验收的全部环节                                                                 | 准备发版                  |

单独跑 lint 前先 `npm run build:runtime`，让 `.pi/` 引用的类型和源码一致；`verify` 已经按这个顺序跑。

## Lint 规则

[ESLint 配置](../eslint.config.mjs) 在常规规则之外，还检查吞掉错误的写法（不绑定错误也不抛出的 catch、空 catch、对应的 `.catch()` 回调）、多余的条件判断和多余的类型断言。TypeScript 还检查悬空 Promise、把异步回调用在同步位置、等待非 Promise 值，以及未使用的绑定。渲染器（`web/`）和桌面脚本按各自的运行环境检查全局变量。`npm run check:js` 还对桌面外观、媒体缓存和 DOM 更新执行 JavaScript 类型检查，覆盖清单在 [TypeScript 配置](../tsconfig.checked-js.json)。

捕获错误时按错误本身分支：当作“没有”只认文件不存在（用 [`whenMissing`](../src/platform/missing-file.ts)，它只把 `ENOENT` 换成给定值）或专门的错误类，比如会话不存在、后台任务不存在；当作“损坏”只认解析失败（`SyntaxError`）。其他错误照常抛出：权限不足、路径是目录、磁盘读错都不能当成“没有”或“损坏”，否则会重新编号、覆盖或挪走用户数据。定时刷新、事件回调这类没有调用方接错误的后台路径写日志，同一错误反复出现只记一次。

[存量基线](../eslint-suppressions.json) 已经清空，保持为空对象。确实需要例外的地方，逐处写 `// eslint-disable-next-line <规则> -- <依据>`，并接受审查。不要用扩充基线或换个写法吞错来绕过。改了相关代码后运行 `npm run lint -- --prune-suppressions`。

`format:check` 只检查改动过的文件；要检查整个仓库，在干净工作树上运行 `npm run format:check:all`。

## 分支和合并

- 只有 `main` 一条长期分支。功能和修复在临时分支上做，合进 `main` 后删掉分支。
- 合并用 `git merge --no-ff`，合完重新构建一次。
- 版本以 tag 和 GitHub Release 为准。

[常规工作流](../.github/workflows/test.yml) 在 PR 和推送到 `main` 时运行 `npm run check:ci` 和桌面策略单测。[桌面打包冒烟](../.github/workflows/desktop-smoke.yml) 在桌面相关路径变化、定时及手动运行时用三个原生 runner 验证目录包。Windows runner 还会安装同次构建的 NSIS，在含空格和中文的安装路径复跑包级冒烟，并记录安装包 SHA-256。完整回归和干净机验收分别记录。

## 打包和发布

公开 Beta 使用 Apple Silicon 的 DMG，用固定的自签名发版证书签名，尚未公证。不设证书时本地打出 ad-hoc 包，发版构建会拒绝 ad-hoc。开发构建在各目标系统运行 `npm ci` 后使用下表入口。Windows 和 Linux 的分发范围按原生安装验收记录确定。

| 命令                      | 产物                                                                       |
| ------------------------- | -------------------------------------------------------------------------- |
| `npm run desktop:pack`    | `.tmp/release/mac-arm64/Formicand.app`，用来跑 `npm run test:desktop`      |
| `npm run desktop:install` | Apple Silicon Mac 上安装并启动独立的 `/Applications/Formicand.app`         |
| `npm run desktop:dist`    | `release/Formicand-<版本>-mac-arm64.dmg`、更新用的 `.zip` 及各自的 SHA-256 |

Mac 上，`desktop:pack`、未设置 `RELEASE_TAG` 的 `desktop:dist` 和单独运行的 `agent:package:mac` 使用测试标识。主应用为 `io.github.suntianc.formicand.test`，Queen 为 `io.github.suntianc.formicand.agent.test`，避免 macOS 权限页引用工作区里的旧图标。测试 DMG 中的两个应用分别叫 `Formicand Test.app` 和 `Formicand Queen Test.app`。测试标识只区分应用注册，手动测试时用 `FORMICAND_DESKTOP_DATA` 和 `FORMICAND_AGENT_HOME` 分别指定独立数据目录。

通过标签校验的发布包沿用正式标识。本地只装主应用时用 `npm run desktop:install`，同样保留正式标识。`desktop:prepare-app` 通过 `build:desktop` 构建主应用所需的运行时、Web 资源和原生工具，跳过 Queen 的原生宿主。安装命令从当前源码构建，默认使用钥匙串中与仓库指纹匹配的证书。也可以用 `FORMICAND_MAC_SIGNING_IDENTITY` 指定身份，已有应用要求签名匹配。用 `-- --destination "$HOME/Applications/Formicand.app"` 指定其他安装位置，父目录须已存在。测试副本还要用 `FORMICAND_DESKTOP_DATA` 指定独立的数据目录。

安装时旧应用可以继续工作。新包在目标目录旁克隆或复制，严格验签、核对版本并预热。安装器核对数据目录、窗口和后端归属，确认任务空闲后请旧窗口正常保存并退出，再检查一次任务并停止驻留后端。重命名换入新包后，等新窗口确认连接、草稿初始化完成且本地后端运行正常才删除旧包。启动失败时尝试恢复旧包，无法安全恢复时按终端提示保留备份。此命令不生成 Queen、更新 ZIP 或 DMG。

Mac 主应用与 Windows 共用按包归档的 JS 依赖清单，Pi、原生库和外部工具仍在真实路径。Mac 主应用和 Queen 省去依赖类型声明及 OpenAI、Anthropic SDK 和 Zod 的 TypeScript 源码，Queen 的独立 Node 直接加载普通文件。

桌面打包使用两张透明背景的 1024 × 1024 PNG 母版，图案来自[官网三维场景](../site/kinetic.js)。[Formicand 白底金属环](../web/assets/brand/formicand-icon.png)用于 Mac 主应用、Windows 主应用与组合安装程序、Linux AppImage。[Queen 橙色玻璃球](../web/assets/brand/queen-icon.png)用于 Mac Queen 应用、Windows 托盘程序、独立安装程序和 Queen 卸载程序。Mac 打包时给两张图加上透明留白再生成 ICNS，Windows 打包时分别生成多尺寸 ICO。Linux 的 Queen 作为服务安装。

Mac 的发布 DMG 里同时放 `Formicand.app` 和 `Formicand Queen.app`，拖哪个装哪个。personal Agent 在 Mac 上的正式版 App 叫 Formicand Queen，各种语言的系统里都显示这个名字；应用标识、里面的程序名、数据目录沿用原名，所以系统授权、钥匙串和配对不受影响。`node scripts/package-agent-mac.mjs` 单独打出 `.tmp/release/mac-arm64/Formicand Queen.app`：主程序是菜单栏图标 formicand-agent-menu，Resources 下是 `scripts/stage-agent.mjs` 备好的 `node/`（按版本和 SHA-256 从 nodejs.org 下载，缓存在 `.tmp/agent-node`）和 `app/`（编好的服务、能力包、窗口小程序和服务导入到的 npm 包），签名方式跟 Formicand 一致。App 首次打开时登记为登录项，之后登录时只放图标、拉起服务；服务停了按 1 秒起翻倍、最多 1 分钟的间隔重启，退出 App 时一起停掉，日志写在数据目录的 `logs/service.log`。`npm run desktop:dist` 同时生成 Agent 更新用的 `release/formicand-agent-<版本>-mac-arm64.zip` 和它的 SHA-256。

Windows 上 `npm run desktop:dist` 之后运行 `npm run agent:package:windows`，在 `.tmp/release` 生成两个安装程序和各自的 SHA-256。`Formicand-<版本>-win-x64-setup.exe` 是带勾选页的安装程序（`scripts/windows-setup/setup.nsi`，用 electron-builder 下载的 makensis 编译），勾 Formicand 就静默运行里面带的 Formicand 安装包（它仍是 Formicand 自动更新下载的那个文件），勾 Formicand Agent 就把 `node\`、`app\` 装到 `%LOCALAPPDATA%\Programs\Formicand Agent`，带自己的卸载程序、开始菜单快捷方式和登录启动项（覆盖安装时沿用主人对登录启动的选择），没有可用的浏览器扩展本机通信程序时用 `app\browser-handoff\install.ps1` 登记。`formicand-agent-<版本>-win-x64-setup.exe` 是同一个脚本不带 Formicand 编出的只装 Agent 的版本，供 Agent 自动更新时静默运行。托盘程序在安装版里同样拉起和看管服务（退出时直接结束服务进程），右键可关登录启动。

两个安装程序共用[打包脚本](../scripts/package-windows-setup.mjs)生成的压缩 ZIP。NSIS 原样嵌入 ZIP 和校验清单。只选 Agent 时直接读取它的归档。首次安装用系统 `tar.exe` 解到安装目录下的临时文件夹。没有 tar 的系统用 .NET 完整解压。

Windows 自动更新仍下载完整的 Agent 安装程序。安装时先校验 ZIP 的 SHA-256，再按 Node、第三方依赖、托盘和凭据助手、窗口驱动、其余应用文件五组比较包内文件路径和内容的 SHA-256。安装目录下的 `app/.windows-components.json` 记录每组的摘要和本机文件清单摘要（路径、大小、最后写入时间）。两项都匹配才复用该组，其余组重新解压。旧版缺少记录时完整安装。安装程序检查关键文件后才停止旧进程，通过同卷重命名换入新目录，替换失败时按相反顺序还原。

卸载 Agent 时，停止进程的脚本在最后一次尝试后再次检查安装目录下的进程。只有仍有进程运行时才返回 11，提示用户退出后重试。脚本启动或查询出错时，卸载程序记录错误并继续清理。文件仍被占用、删不干净时，卸载程序保留自己和卸载登记并提示，退出 Agent 后可再次卸载。安装和升级仍要求脚本成功。

`npm run server:package` 在 Linux x64、arm64、Apple 芯片的 Mac 和 Windows x64 上打两个用命令安装的包（Windows 上是 `.zip`）：`.tmp/release/formicand-server-<版本>-<系统>-<架构>.tar.gz`（[服务器版](../scripts/stage-server.mjs)）和 `formicand-agent-<版本>-<系统>-<架构>.tar.gz`（[没有窗口程序的 Queen](../scripts/stage-agent.mjs)），各带 SHA-256，包里是 `node/` 和 `app/`。先运行 `npm run build:runtime` 和 `npm run build:web-assets`，后面加产品名只打一个。在哪种系统上打出来的包只能用在哪种系统。Windows 的包里多一个 `app/formicand-keeper.exe`，用系统自带的 `csc.exe` 从[源码](../src/kit/install/native/windows-keeper.cs)编译。

用户用服务器版（[sh](../scripts/server-install.sh)、[ps1](../scripts/server-install.ps1)）或 Queen（[sh](../scripts/agent-install.sh)、[ps1](../scripts/agent-install.ps1)）的安装脚本安装，不用 sudo 或管理员。同一种脚本除开头几行外两个产品完全相同。脚本找发布页上最新的对应包，核对 SHA-256 后解到 `~/.local/share/<产品>/versions/<版本>`（Windows 是 `%LOCALAPPDATA%\<产品>\versions\<版本>`），再运行这个版本的 `setup`：

- 让 `current` 指向它，只留这一版和上一版；写 `~/.local/bin/queen` 或 `formicand`。那里已有别的程序时不覆盖，写到安装目录里并提示完整路径。0.1.0 装的 `formicand-agent` 命令继续能用，卸载时一起删。
- 把当时终端的 `PATH` 和自定义的数据目录（`FORMICAND_HOME`、`FORMICAND_AGENT_HOME`）记在安装目录的 `environment.json` 里，服务和以后的命令启动时补上。Windows 只记数据目录，命令放在安装目录的 `bin` 里并加进用户的 `PATH`。
- 注册并启动后台服务。[Linux](../src/kit/install/systemd.ts) 用 systemd 用户服务，[Mac](../src/kit/install/launchd.ts) 用 `~/Library/LaunchAgents` 里的登录服务，[Windows](../src/kit/install/windows.ts) 用注册表 `Run` 项在登录时启动没有窗口的守护程序，由它拉起服务、停了再拉。Mac 和 Windows 的日志在安装目录的 `service.log`。没人登录也要运行时，Linux 对该用户开 `loginctl enable-linger`，Mac 要打开自动登录，Windows 用管理员身份运行一次安装目录里的 `always-on.ps1`，它建一个开机启动的计划任务。
- 最后从 `/dev/tty` 接着问：Queen 没设置过模型时问模型、搜索和要接入的电脑，服务器版没配对时问配对码。脚本用 `FORMICAND_INSTALLING=1`（Queen 是 `FORMICAND_AGENT_INSTALLING=1`）告诉 `setup` 这是在安装，主人自己运行 `queen setup` 只走提问。

本机装了同一产品带窗口的版本时，`setup` 拒绝安装；桌面版发现数据目录由服务器版的后台占着时，启动页提示先卸载它。Mac 的 `Formicand Queen.app` 放在「应用程序」里时，每次启动把 `~/.local/bin/queen` 指向自己。Windows 安装程序装的 Queen 每次启动把 `queen` 命令写进安装目录的 `bin` 并加进 `PATH`，卸载时一起去掉。两种产品的 `uninstall` 停掉并删除服务、命令和程序，手动启动的也一起结束，数据目录保留。命令安装的 Queen 把密钥存成只有本人能读的文件，读不到带窗口版本留下的密钥，换过来时 `setup` 会说明并重新提问。

桌面版的后台在退出 App 后继续运行。App 已经删掉、后台还在时，服务器版的 `setup` 等它没有任务后停掉它。后台的实例记录写着进程号，断电重启后这个号可能属于别的程序，所以[检查](../src/dashboard/backend-instance.ts)发现那个进程比记录晚启动时，按旧记录清掉。后台没有回应时，`restart` 和 `stop` 交给系统服务强制结束。

服务器版的后台停下时，它派出的子 Agent 继续干活，由新的后台接管，所以 systemd 单元用 `KillMode=process`、launchd 用 `AbandonProcessGroup`，Windows 的守护程序只结束后台自己，只有卸载才把它们一起结束。`FORMICAND_VERSION`、`FORMICAND_AGENT_VERSION` 让安装脚本装指定版本。

两种产品的自动更新都在服务里（[updater.ts](../src/kit/install/updater.ts)）：读 GitHub 上已发布的版本（含 Pre-release），找比当前高、带本平台更新包和 `.sha256` 的最新版本，下载到数据目录的 `updates/`（服务器版是 `~/.formicand/server/updates/`）并核对 SHA-256。只有能自己换上新版本的副本才在启动 1 分钟后检查、之后每 6 小时检查：安装脚本装的、由系统的登录服务启动的；Mac 上 Formicand Queen.app 拉起的、用发版证书签名、放在可写目录的；Windows 上安装程序装的也算。其余副本（源码检出、ad-hoc 包、容器）只在主人检查时报告新版本和发布页。默认自动更新：下载完等空闲时换上（Queen 看大脑有没有正在跑的一轮，服务器版看有没有在跑的回合、任务和项目克隆），`queen update auto off` 关掉后只检查、提醒，不下载；`queen update` 立即更新。同一时间只换一次。换上前先在 `updates/attempt` 记下目标版本，之后启动的服务版本比它低就记为失败（`updates/failed`），这个版本不再自动尝试，主人仍可手动更新。换上的方式：安装脚本装的解到旁边的版本目录，先运行新版本的 `self-check`（加载全部模块并答出版本号），再让 `previous` 指向当前版本、`current` 指向新版本后退出，由系统拉起新版本；Mac 的 launchd 会一直重试，所以由 `run.sh` 数启动次数（Windows 由守护程序数），留着 `previous` 时 2 分钟内第 5 次启动就先退回；Linux 上，服务 2 分钟内启动 5 次都失败时，systemd 放弃它并启动 `formicand-agent-rollback.service`，它运行安装目录里的 `recover.sh`：留着可用的 `previous` 就用旧版本的 `rollback` 命令把 `current` 指回去并重新启动；没有、或退回失败时等 30 秒再启动，所以与更新无关的失败也会一直重试。运行半分钟以上才崩的新版本凑不满 2 分钟 5 次，由服务自己数（[trial.ts](../src/kit/install/trial.ts)）：留着 `previous` 时，`serve` 一开始把这次运行记进 `trial-started`，被要求停止时抹掉，自己启动失败退出的留着；下次启动发现上次没抹掉、又是刚刚才开始的，就算一次中途退出，第 5 次启动时不再往下走，把 `current` 指回 `previous` 后退出，由系统拉起旧版本。服务器版在第一次启动时还记下数据是第几版（[data-format.ts](../src/server-edition/data-format.ts)：数据目录、本机索引和项目数据库），以后每次启动先比一遍，变了就说明新版本已经升级了数据、旧版本再也打不开，于是删掉 `previous` 并写进日志，几种退回都不再发生。新增启动时会升级、旧版本又会拒绝的数据，要加进这个文件。主人停止或重启、机器重启、睡眠和改时钟都不算；Windows 停止服务是直接结束进程，由命令先替它抹掉。新版本一次连续运行满 2 分钟（分段计时，睡眠不算在内）后删掉 `previous`；`previous` 指向的版本已不在时启动就删掉。运行超过 2 分钟才崩的不退回；带窗口的两种安装没有这套退回。每次启动时，服务把命令、两个服务文件和 `recover.sh` 写成本版应有的内容（有变化才写，先写临时文件再改名），服务文件有改动就让 systemd 重新加载，所以更新也带上这些文件的变化；这一步出错时照常检查更新，错误显示在更新状态里。`self-check` 只加载命令行直接导入的模块，大脑进程（Pi 扩展）和按需加载的模块不在其中；大脑坏了服务照常运行，这类问题回退发现不了。Mac 解到 App 旁边，核对签名身份要求、版本号并运行 `self-check`，确认拉起服务的还是那个 App（它把自己的进程号传给服务）后启动替换脚本，服务以退出码 75 退出让 App 退出，脚本等 App 退出后换掉 App 并打开新的；替换失败时放回旧 App，2 分钟还没等到就放弃这次替换，两种情况都记下这个版本，并在 App 退出后重新打开旧 App。Windows 静默运行只装 Agent 的安装程序，由它结束旧进程、覆盖并重新打开托盘程序；10 分钟后服务还在就算失败。`FORMICAND_AGENT_RELEASES_URL`（服务器版是 `FORMICAND_RELEASES_URL`）可换版本列表地址，设成空串关掉检查。

[发版工作流](../.github/workflows/release-mac.yml) 在 Windows 构建里接着打 Agent 的两个安装程序，暂存脚本把它们和 SHA-256 记进安装包的构建记录，Mac 的 Agent 更新包记进 DMG 的构建记录，生成清单时逐个核对再上传。下载表里 Windows 一行换成带勾选页的安装程序，另加服务器一行，链接到说明里的安装命令。Agent 的两个 Windows 安装程序还没有 Authenticode 签名，所以只随预发布版发布；正式版暂存时跳过它们（打日志），Windows 只发 Formicand 安装包。命令安装的包由 `command-packages`（Linux x64、arm64）、Mac 和 Windows 任务各打两个，Windows 的守护程序也没有签名，正式版不带这两个包，`release-artifacts.mjs --stage-packages` 核对后写下 `formicand-packages-<版本>-<系统>.build.json`，全平台发版缺任何一个都会失败。

在 Windows x64 运行 `npm run desktop:pack` 生成 `.tmp/release/win-unpacked/Formicand.exe`，`npm run desktop:dist` 生成 `.tmp/release/Formicand-<版本>-win-x64.exe`（NSIS）。Linux x64 的相同命令分别生成 `.tmp/release/linux-unpacked/formicand` 和 `.tmp/release/Formicand-<版本>-linux-x64.AppImage`。桌面启动器与 NSIS 共用品牌 ICO，应用标识沿用桌面宿主的 AppUserModelID。

Windows 桌面独立包也供组合安装器调用。构建时，安装器把 electron-builder 生成的非固实 7z 按顶层 `resources` 目录和其余文件拆成两份，直接复用压缩数据。首次安装时，确认没有已注册的旧版、目标目录为空或尚未创建后，跳过 PowerShell 进程扫描。覆盖安装和完整包自动更新仍先检查运行中的程序并卸载旧版。

解压前再次检查目标目录。目录为空且系统 `tar.exe` 支持 LZMA 时，两个进程在目标卷的临时目录中并行解压。系统解压工具可能无法识别命令行中的中文路径。安装器在分包所在目录检测解码能力，若分包路径含非 ASCII 字符，则将分包临时复制到解压目录，用文件名调用 `tar.exe`，等两个进程退出后删除副本。两个进程都成功且入口文件齐全后，安装器才重命名顶层文件和目录。并行解压或移动失败时，安装器撤回已移动的文件，清理本次临时目录，再用内置 7z 插件重新解压两个分包。系统缺少对应解码器或目标目录仍有其他文件时，直接走这条兼容路径。解压后缺少主程序或桌面入口时，安装仍会报错。Windows 安装冒烟覆盖解压路径超过 260 字符的文件，在首次安装和覆盖安装后分别逐文件核对目录包的 SHA-256，并记录每轮安装耗时。

桌面后端启动时只需读取[连接配置](../src/kit/model/connection-profile.ts)。模型探测和会话操作按需加载 Pi 模型目录及 SDK，MCP 资源和代理传输也在第一次使用时加载。

Windows 桌面开发和打包通过 node-gyp 编译随包的动效模块。构建机需要 Python、Visual Studio C++ 桌面工具链以及包含 C++/WinRT 的 Windows SDK，安装包用户使用随包二进制。宿主通过 `nativeMotionKinds` 公布可原生播放的类型，模块不可用时页面沿用 Web 动效。

### 品牌图标校验

Mac 打包时，[图标校验脚本](../scripts/mac-release-icons.mjs)在临时目录里分别从 `web/assets/brand/formicand-icon.png` 和 `web/assets/brand/queen-icon.png` 重新生成全尺寸 ICNS。脚本只读挂载最终 DMG，并读取主应用和 Queen 各自的更新 ZIP，逐个核对应用标识、`Info.plist` 指向的图标和完整 ICNS 内容。任何一项不符都会中止打包。

发布构建把两份母版和对应 ICNS 的 SHA-256 写入 DMG 的 `.build.json`。生成发布清单和上传草稿前，脚本会对照发布 tag 中的母版、构建记录和三个产物的校验值复核。缺失或过期时，从干净的 tag 检出重新构建。

同一流程还会[直接读取其他平台的发布附件](../scripts/desktop-release-icons.mjs)。Windows 主应用和组合安装程序使用 Formicand 图标，Queen 独立安装程序使用 Queen 图标，逐一校验默认图标组中的全部尺寸。Linux AppImage 核对桌面入口、图标链接和最终 PNG。Linux 的 Queen 是后台服务，没有单独的桌面图标。

### 发版步骤

1.0 之前的版本都按预发布处理，带不带后缀都一样（`0.1.0`、`0.2.0-beta.1`）。从 `1.0.0` 起，只有带 `-` 后缀的版本是预发布，其余是正式版。发版脚本按[版本号](../scripts/release-metadata.mjs)判断，给草稿标上 Pre-release。

遵守[公开版本不可覆盖的约定](../CONTRIBUTING.md#pr审阅与发布)。[主应用](../desktop/release-updates.cjs)和 [Queen 与服务器版](../src/kit/install/updater.ts) 只接受更高的版本号。以下以从 `0.1.0-beta.2` 升到 `0.1.0-beta.3` 为例。

1. 本地完成全部验收，见 [测试](testing.md#发版验收)。
2. 按[发布前的约定](../AGENTS.md#本地验证与交付)更新产品说明技能 [formicand-docs](../.pi/skills/formicand-docs/SKILL.md)。
3. 运行 `npm version 0.1.0-beta.3 --no-git-tag-version`，把 `package.json`、`package-lock.json` 和本次源码、文档一起提交。
4. 运行 `git tag v0.1.0-beta.3`，推送提交和新 tag。
5. 通过下方的桌面发版工作流构建，或在干净的 tag 检出上运行 `FORMICAND_MAC_SIGNING_IDENTITY="Formicand Release" npm run release:local -- v0.1.0-beta.3`。三端发布工作流和 Mac 本地发版都会在打包前检查同名 Release，上传前再次确认目标仍是草稿。
6. 核对草稿里的文件、版本和说明，手动点 Publish。预发布版确认已标 Pre-release，并在说明里写明未用 Developer ID 签名、未公证。

已安装的 App 读取 GitHub 上最新发布的版本（含 Pre-release），高于当前版本才提示，见 [发版更新](../desktop/release-updates.cjs)。默认在后台下载并校验，下载好后右下角询问“立即重启”或“稍后”，“稍后”在退出 App 时安装，有任务在运行就留到下次；关掉“自动下载更新”后只提醒，“跳过此版本”的版本不再提醒也不下载。这几项设置存在用户数据目录的 `updates/preferences.json`，见 [更新设置](../desktop/update-preferences.cjs)。“关于”里列出的本版变化取自发布说明“本版变化”一节的前三条。Windows 和 Linux 的打包配置写入 GitHub 发布源，构建时生成 `latest.yml`、`latest-linux.yml` 和 Windows 的 `.blockmap`。暂存脚本核对更新文件里的 SHA-512 与安装包一致，并随安装包一起上传。三端文件都进了草稿再点 Publish，否则已安装的 App 会读到缺文件的版本。

Mac 的发版证书是一张自签名代码签名证书，名称 `Formicand Release`，指纹固定在 [mac-release-certificate.json](../scripts/mac-release-certificate.json)，发版构建和产物检查都拒绝别的证书，没填指纹时 Mac 发版直接失败，所以建好证书后先提交指纹再打 tag。固定证书模式先生成未签名的目录包，再用 `FORMICAND_MAC_SIGNING_IDENTITY` 指定的证书从里到外签一次。脚本按真实路径去重，单独签 Mach-O 和嵌套应用、框架，静态资源由所在包的签名覆盖（钥匙串不在默认搜索列表时用 `FORMICAND_MAC_SIGNING_KEYCHAIN` 指定）。签名的身份要求写的是证书指纹而不是这一版的代码哈希，所以已安装的 App 只接受同一证书签的新版本，系统权限也按这张证书识别。App 下载 `.zip`，核对发布里的 SHA-256、签名和版本号，再把新 App 空跑一次，让系统对新 App 的首次扫描（约 3 秒）在后台做完。等 App 退出后在原位置替换，先打开新 App 再删旧 App；替换失败时放回旧 App，这个版本改为打开发布页。只有拖进可写目录、没有被系统隔离运行的 App 才走这条路，否则打开发布页。工作流从密钥 `MAC_SIGNING_P12`（base64 的 .p12）和 `MAC_SIGNING_PASSWORD` 导入证书；仓库变量 `CSC_NAME` 设了 Developer ID 时改用 Developer ID。证书要一直沿用并另外备份：换证书后，已安装的 App 无法自动更新，用户要手动重装并重新授权。

[桌面发版工作流](../.github/workflows/release-mac.yml) 在版本 tag 上构建三端产物，手动运行时默认构建 Mac 包，可选择加入 Windows 和 Linux。Windows 正式包须在原生机通过 Authenticode 和时间戳校验；没配 Windows 证书（`WIN_CSC_LINK`）时，预发布版 tag（如 `v0.1.0`、`v1.0.0-rc.1`）发不签名的安装包，发布说明会注明，正式版 tag 直接失败。内部 Mac 测试包可运行 [Internal Mac package](../.github/workflows/internal-mac.yml)。已经发布的版本不能替换文件，修复要发新版本，不要移动 tag。

仓库中的发布模板 `.github/RELEASE_TEMPLATE.md` 把「本版变化」和下载放在前面。对照上一公开版本与本次候选的提交和最终代码，在 `## 本版变化` 下用一至三条短句概括重点，供应用内「关于」展示。需要用户处理的升级步骤和已知问题放在下载前的独立二级标题下。更新较多时，在下载后另写 `## 更新详情`，按使用场景分组并附上版本对比链接，条数不限。将「测试范围与文件校验」折叠区的默认说明换成[本版验证记录](../CONTRIBUTING.md#pr审阅与发布)，保留失败、跳过和未验证项。编辑时可在草稿里预览，发布前从 Assets 取包，按 tag 生成的下载链接在发布后生效。

生成脚本 `scripts/release-artifacts.mjs` 按实际附件生成平台表、安装和签名说明，自动附上源码和校验链接。也可以提前在 `docs/releases/<版本>.md` 写好整份说明，见 [beta.2 发布说明](releases/0.1.0-beta.2.md)。用 `{{DOWNLOADS}}` 插入下载区，用 `{{BUILD_LINKS}}` 指定源码和校验链接的位置，省略后者时链接会自动附在末尾。两者也可以单独占一行写成 `<!-- {{DOWNLOADS}} -->` 和 `<!-- {{BUILD_LINKS}} -->`，直接阅读文档时隐藏占位符。已有草稿默认保留人工编辑的正文，手动运行工作流时勾选 `replace_notes` 才会用生成结果替换。

应用保留真实目录，供 Pi 扩展、子进程、原生驱动和浏览器宿主使用。Windows 打包时将列入清单的纯 JS 依赖分别写入各自的 `package.asar`，通过包的 `exports` 保留 ESM、CommonJS 和子路径入口。桌面和以 Node 模式运行的 Electron 直接读取归档。Windows 包级冒烟通过本地模型服务跑一轮真实 Agent 对话。打包用白名单挑文件，但发布前仍要检查最终包里有没有不该带的东西，不能只靠 `.gitignore`。

自有代码使用 [MIT](../LICENSE)，第三方组件保留各自的许可证，见 [第三方声明](../THIRD_PARTY_NOTICES.md)。

Windows 发布时还生成 `Formicand-<版本>-win-x64-code.cab`，其中有一份应用代码 ASAR。`latest.yml` 记录它的大小、SHA-512 和运行时指纹。签名版同时校验 CAB 的 Authenticode 发布者。已安装版本与发布版本的 Electron、依赖、原生组件、数据库存储实现和安装脚本一致时，客户端改为下载 CAB（和完整安装包一样，开着“自动下载更新”就在后台下，否则等点“立即更新”），校验后以暂存目录为工作目录，向 `expand.exe` 只传文件名，避免安装路径中的中文影响解包。应用代码展开到版本目录后，点“立即重启”或“稍后”后退出时，只切换应用入口指向的版本。独立 Pi 进程和原生助手仍使用真实文件。无法兼容的版本沿用 NSIS，旧客户端仍能读同一份更新信息。会改变持久格式且无法向旧版回退的改动应调整打包脚本中的兼容指纹。

每个桌面数据目录有独立的版本指针和试运行记录，均位于安装目录的 `.versions` 下。新版连接后端、加载工作页并确认输入界面就绪后，才会清理这个数据目录的上一份代码。试运行崩溃或超时会恢复上一版，失败的版本改为手动下载。Windows“已安装的应用”显示基础安装的版本，Formicand 的“关于”显示当前代码版本。

## 页面约定

- **共用图标。** 在 [web/index.html](../web/index.html) 的 SVG 符号表维护 24 × 24 自绘图标，动态引用用 [icon](../web/assets/ui/icons.js)。新增图形时在[交互式图库](../design/exports/formicand-icons/index.html)对应分组添加同名 `data-name` 和中文名称。运行 `npm run sync:icons`，按需同步浏览器扩展侧栏、官网、图库中的 `ui-icons` 区块和原生选择框的背景。构建 Web 资源时会自动同步，`npm run sync:icons -- --check` 只检查差异。Queen 配对窗口和文档站由[配对窗口构建脚本](../scripts/agent-window-assets.mjs)和[文档站构建脚本](../scripts/docs-site.mjs)在各自构建时内联所需图标。
- Formicand 品牌标记共用 `i-formicand-mark`。只有[设置页签名](../web/assets/styles/settings/page-head.css)通过 `--formicand-mark-dot` 把右上角圆点设为橙色，欢迎页和更新提示沿用文字颜色。
- **文件图标。** [文件图标表](../web/assets/file-icons.svg)共用折角纸张与内部图形。首次显示文件时，渲染器将整张表装入当前页面的 SVG 符号表，之后的引用都在页内解析。每种类型提供标准版 `i-type-名称` 和小于 20 px 用的 `i-type-名称-small`。在 [fileTypes](../web/assets/ui/file-icons.js) 登记类别、显示名、扩展名和特殊文件名，运行 `npm run sync:icons` 更新图库。文件链接、引用菜单和附件通过同一个 `fileIcon` 选图。附件预览、缩略图与下载由[附件卡片](../web/assets/ui/attachment-cards.js)独立判断。
- **少说重复的话。** 用布局区分层级，不堆次级标题和说明文字。界面只展示实际可用的能力和真实状态。
- [桌面外观](../desktop/appearance.cjs)保存偏好，[首屏脚本](../web/assets/controllers/appearance.js)在加载样式前设置 `data-appearance` 和 `data-theme`。前者保留用户选择，后者表示当前深浅色。Ecosia 和 Yuna 使用浅色控件，[配色样式](../web/assets/styles/formicand/color-themes.css)覆盖窗口、阅读区和图表的颜色。
- **颜色和动效用令牌。** 颜色以 [formicand.css](../web/assets/formicand.css) 的语义令牌为准。浮层统一用 `--popover-*` 实色。动效时长用 [ui.css](../web/assets/ui.css) 的 `--motion-*` 令牌，不写裸时长。
- **字号。** 界面正文 15px、控件 14px、辅助文字 12px、栏目标题 16px、面板和弹窗标题 18px。对话回答用 16px 字号、26px 行高，段间距 16px，普通列表项间距 10px。行内代码和代码块按正文的 93.75% 排版。
- **回答中的引用。** 句中的文件和网页引用用 14px 文字，可打开的引用加下划线。文件保留行号。网页显示站点图标、标题和外链箭头，悬停或键盘聚焦时显示域名。独立网页引用直接显示域名，连续独立引用保留列表样式。
- **字体。** 桌面端和 Queen 共用 [Formicand Fonts](../web/assets/fonts.css) 的本地 WOFF2 核心字库（400、600）。界面标签、文件路径、地址、工具名和模型 ID 用 `--ui-font`（Sans），数值列使用 `tabular-nums`。Markdown 正文和回答段落、列表中的行内代码、文件与网页引用用 `--ui-text-font`（Text）。代码块跟随正文字号，和命令、终端、差异、配对码及设备指纹一起用 `--ui-mono`（Mono）。Text 和 Mono 共用全宽汉字，Mono 中两个 ASCII 字符占一格汉字宽。明确标为 `text`、`plaintext` 或 `txt` 的段落式说明默认换行，日志和按空格或制表符对齐的列保留等宽。
- **语言。** 核心包优先覆盖简繁中文、英文和常用拉丁、希腊、西里尔文字。显式标记语言的繁体台湾文本优先用 TC 字形，香港、日文、韩文优先用当地系统字形。生僻字、其他文字和表情保留系统回退，数学公式使用 KaTeX。更新字库时同步替换[字库与许可](../web/assets/fonts/)，检查常规和半粗字重、离线加载、中英文列宽以及两种窗口的实际字体。
- **用现成组件。** 菜单用 [menu.js](../web/assets/ui/menu.js)，弹窗用 [modal.js](../web/assets/ui/modal.js)，下拉框用 [select-menu.js](../web/assets/ui/select-menu.js)（最高 320 像素，再长就在里面滚动），短表单用 [dialogs.css](../web/assets/dialogs.css) 的 `.app-dialog`。图标按钮要有 `aria-label`。
- **状态归控制器。** 界面状态和 DOM 分开，草稿和异步请求的归属由各自的控制器保存。异步回来的结果要核对原来的任务和导航，不要覆盖用户已经切到的新会话。不要往 `web/app.js` 里加功能专用的状态机。
- **流式更新**要保留 DOM 身份、展开状态、焦点和阅读位置。
- **验收截图**要看浅色和深色、1440/1280 和 474/320 宽度，检查对比度、菜单位置、标题截断、键盘焦点和横向溢出。

## 文档约定

- 每个事实只在一份文档里写，其他地方链接过去。现行行为写进使用和接口文档；还没做的范围和下一步记在需求台账的开发记录里，不写进仓库。
- 改了命令、配置、路径或接口，在同一个改动里更新文档。命令必须和 `package.json`、脚本对得上。
- 产品说明是根 [README](../README.zh-CN.md) 和 [README](../README.md) 一对，改一份要同步另一份。英文读者从 [AGENTS.en.md](../AGENTS.en.md) 和 [CONTRIBUTING.en.md](../CONTRIBUTING.en.md) 进入开发标准；开发与测试标准只写中文。浏览器、本机窗口、CUA 脚本和中断恢复的英文正文写在 [docs/en/README.md](en/README.md#built-in-capabilities)：它随桌面包分发，安装里的 computer-use 技能只读得到 `.pi/skills` 和 `docs`，所以这几节要写全，不能只留指向根 README 的链接。过程记录（复盘、坑点、交接、架构决定与历史）只写中文。
- 新增、移动或删除文档时，同步根 [AGENTS](../AGENTS.md#文档) 的文档登记表；仍在生效且难逆的选择写成 [架构决定](adr/)，被取代的决定和删掉的文档记进 [架构决定历史](adr-history.md)，未结项记在开发记录里。
- 不提交真实密钥、私有服务、个人配置和用户任务。示例用占位符和通用路径。
- 用相对 Markdown 链接。删除或移动文档时，更新所有引用它的地方，再跑 `npm run check:docs`。

文档站：`cd docs/site && npm ci && npm run preview` 在本机预览，`npm run build` 生成静态站点到 `.tmp/docs-site/`。导航在 [navigation.mjs](site/navigation.mjs)，新增的需要出现在侧栏的文档要登记进去。

## 定位故障

| 现象                           | 先查                                                          |
| ------------------------------ | ------------------------------------------------------------- |
| 保存失败、409                  | 版本号、外部修改和并发提交；保留草稿后重读，不要自动覆盖      |
| Agent 看不到附件或工具         | 上传记录、工具组是否打开、首轮和后续的上下文装配              |
| 任务卡住、停不干净、恢复后重复 | 任务和 Run 的事件、收件箱消费、提问、派单、后台任务和进程结束 |
| 重启后草稿或附件不见了         | 数据目录、全局索引和草稿文件；先记下实际路径                  |
| 模型启动失败                   | 地址、接口格式、模型、参数和环境变量覆盖；不要打印完整配置    |
| 异步结果覆盖了新会话           | 记下的任务和草稿身份、导航 token、迟到的请求                  |

桌面端连接本地服务超过 1.5 秒时，窗口显示加载状态，超过 10 秒再显示「查看启动日志」。宿主的 `logs/desktop-startup.jsonl` 按 `attempt` 区分启动或重试，`window_ready.processUptimeMs` 表示创建连接时宿主进程已运行的毫秒数，`elapsedMs` 从本次窗口连接开始计时，`stageMs` 表示距上一条记录的时间。对照 `lock_wait`、`lock_acquired`、`backend_spawned`、`port_ready`、`renderer_connect` 和 `renderer_loaded` 可定位等待阶段。复用已有实例时记录 `existing_port_ready`。失败行的 `reason` 为固定分类，窗口内的失败页给出对应处理办法，并提供重试、查看日志和退出。例如 `access_denied` 检查数据目录权限，`missing_file` 检查安装文件和数据目录，`backend_exited` 查看同目录后端日志的末尾。应用启动前的系统提示与扫描等待在安装机上另行计时。安装更新也写进这个文件：`update_restart`（退出时安装为 `update_at_quit`）、`update_idle_checked`（任务列表的 `turnActive` 和任务状态都确认空闲）、`update_documents_saved`（草稿已存）、`update_saved`（保存后再次确认空闲，窗口随即隐藏）、`backend_stopped`、`installer_started`、`quit`，失败记 `update_failed`；和新版本下一条 `window_ready` 的时间差，就是退出、替换和启动新 App 的等待。

新拉起的后端在同目录的 `backend.log` 记录相同的 `attempt`。前 60 秒每次进程身份查询记录工具、开始时间、耗时、查询次数和累计毫秒数。用 `application_ready`、`port_listening` 和宿主的 `renderer_loaded` 确定发生查询的阶段。恢复作业可与页面加载并行，判断阻塞时结合调用点及两阶段的实际等待。等待后端就绪的超时仍为 60 秒。后端退出时记一条 `backend_teardown`，`steps` 是各项收尾的毫秒数。

各种日志和记录的位置见 [数据布局](#数据布局)。
