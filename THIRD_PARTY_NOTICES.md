# 第三方软件 / Third-party software

Formicand 自有代码使用 [MIT](LICENSE)。第三方代码、依赖与外部运行时保留其许可证、版权和分发条件；根 MIT 文件不替代这些许可证。

Formicand's original code is licensed under [MIT](LICENSE). Third-party sources, dependencies and external runtimes retain their own licenses, copyrights and distribution terms. The root MIT license does not replace them.

本文许可链接指向锁定版本的上游文件或 npm 源包（其中包含 LICENSE、NOTICE 或 README 许可章节），源码仓库不再维护根目录 `licenses/` 副本。发行包中实际保留的许可仍按最终包内容单独校验。

License links below point to versioned upstream files or npm source archives containing the LICENSE, NOTICE or README license section. This checkout no longer maintains root `licenses/` copies. License retention in distributed artifacts is checked against the actual packages separately.

## 界面、阅读和代码字体 / UI, reading and code fonts

主应用与 Queen 配对窗口在本地加载 [Formicand Fonts 0.1.2 核心字库](web/assets/fonts/)（WOFF2，400、600）。本版更新 Sans、Text 和 Mono 的带圈符号，将 ㉑–㊿ 和 ㊀–㊉ 纳入简繁中文核心字库。Windows 安装窗口内嵌由 Formicand Sans 和 Formicand UI SC 裁剪出的 TrueType 子集，许可相同。字库沿用 **SIL Open Font License 1.1**，随字体保留以下原始许可和版权声明。Formicand 的修改包括字形绘制、字宽和重心调整、字符集裁剪与分区。

The application and Queen pairing window load Formicand Fonts 0.1.2 locally. This release updates circled symbols in Sans, Text and Mono and adds ㉑–㊿ and ㊀–㊉ to the Simplified and Traditional Chinese core subsets. The modified WOFF2 fonts, including revised outlines, metrics and regional subsets, remain under the **SIL Open Font License 1.1**. The Windows setup window embeds TrueType subsets of Formicand Sans and Formicand UI SC under the same license. Both bundles retain the following upstream licenses and copyright notices.

主应用与 Queen 的 PDF 阅读器使用 [Formicand Sans SC Regular](src/kit/attachments/fonts/FormicandSansSC-Regular.ttf) 替代未嵌入的中文字体。桌面字库来自 [Formicand Fonts 0.1.2](https://github.com/suntianc/formicand-fonts/tree/0e1b8361cbe12b0ebfe63c005625ab2dc0c6db6a)，包含基于 Inter 和 Noto Sans SC 调整的字形，按 [SIL Open Font License 1.1](src/kit/attachments/fonts/OFL.txt) 分发。

For PDFs without embedded Chinese fonts, both readers use Formicand Sans SC Regular from Formicand Fonts 0.1.2. The desktop font includes modified Inter and Noto Sans SC glyphs and ships under the SIL Open Font License 1.1. Its SHA-256 digest is `2a531c609d4622b80d5337df471c2583cac9aa4e6036b8895fd1cbcd14f775b6`.

| 字库 / Family                                   | 来源 / Source                                                                                                                                                                                                              | 版权与许可 / Copyright and license                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Formicand Sans, Text                            | [Inter](https://github.com/google/fonts/tree/97b86ff6f36da243cc5de16185f9e82eebec2970/ofl/inter)                                                                                                                           | [The Inter Project Authors](web/assets/fonts/Inter-OFL.txt) |
| Formicand Sans, Text 带圈符号 / circled symbols | [Noto Sans SC](https://github.com/google/fonts/tree/97b86ff6f36da243cc5de16185f9e82eebec2970/ofl/notosanssc)                                                                                                               | [Adobe](web/assets/fonts/NotoSansCJK-OFL.txt)               |
| Formicand Mono                                  | [Iosevka Fixed 34.9.2](https://github.com/be5invis/Iosevka/releases/tag/v34.9.2)                                                                                                                                           | [Renzhi Li](web/assets/fonts/Iosevka-OFL.txt)               |
| Formicand UI SC / TC, Han SC / TC               | [Noto Sans SC](https://github.com/google/fonts/tree/97b86ff6f36da243cc5de16185f9e82eebec2970/ofl/notosanssc), [Noto Sans TC](https://github.com/google/fonts/tree/97b86ff6f36da243cc5de16185f9e82eebec2970/ofl/notosanstc) | [Adobe](web/assets/fonts/NotoSansCJK-OFL.txt)               |

官网和 README 头图使用未修改的 [Inter Variable](site/assets/fonts/InterVariable.woff2)，来自 [inter-ui 4.1.1](https://registry.npmjs.org/inter-ui/-/inter-ui-4.1.1.tgz)，SHA-256 为 `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3`。The site and README hero use this unmodified Inter font distributed with [its original copyright and license](site/assets/fonts/Inter-LICENSE.txt).

## 模型供应商标志 / Model provider logos

设置页「模型与角色」「联网搜索」和 personal Agent 模型设置（含其配对窗口）中的供应商标志（[web/assets/brand/providers/](web/assets/brand/providers/)）取自 [lobe-icons](https://github.com/lobehub/lobe-icons) 的 [`@lobehub/icons-static-svg` 1.103.0 npm 发行](https://registry.npmjs.org/@lobehub/icons-static-svg/-/icons-static-svg-1.103.0.tgz)，适用 **MIT** 许可，版权所有者为 LobeHub。文件仅去掉了 SVG 根元素的 `width`、`height`、`style` 属性，图形未改动。各标志是对应厂商的商标，仅用于标识用户自行配置的服务，不表示与这些厂商存在合作或获得其认可。设计稿使用的 PNG 由同一组 SVG 渲染生成（[design/assets/providers/](design/assets/providers/)）。联网搜索里的 AnySearch 标志不在 lobe-icons 中，取自 [anysearch.com](https://www.anysearch.com) 网站页头的图形，只去掉了裁剪路径、按原比例重设画布；它是 AnySearch 的商标，同样只用于标识这项服务。Keenable 标志取自[官方控制台的 SVG 图标](https://app.keenable.ai/favicon.svg)，去掉固定宽高并添加标题，图形保持原样。该商标仅用于标识 Keenable 服务。

Provider logos on the Models & roles and Web search settings pages and in the personal Agent's model settings (including its pairing window) come from the linked `@lobehub/icons-static-svg` 1.103.0 distribution of lobe-icons under the **MIT** license (copyright LobeHub). Only the root `width`, `height` and `style` attributes were removed; the artwork is unchanged. Each logo is its vendor's trademark, used only to identify a service the person configures, and implies no affiliation or endorsement. The design file's PNGs are rendered from the same SVGs. The AnySearch logo in web search is not in lobe-icons; it is the mark from the anysearch.com site header with its clip path removed and its canvas set to the drawing's own proportions. It is AnySearch's trademark and likewise only identifies that service. The Keenable mark comes from the [console favicon](https://app.keenable.ai/favicon.svg). We removed the fixed width and height and added a title, leaving the artwork unchanged. This trademark identifies the Keenable service.

## models.dev 模型资料 / Model catalog

各模型能否思考、可选的推理档位和上下文、输出上限取自 [models.dev](https://models.dev) 的公开数据（[`api.json`](https://models.dev/api.json)，[sst/models.dev](https://github.com/sst/models.dev)），适用 **MIT** 许可，版权所有者为 SST。随应用分发的是按这几项精简后的副本（[src/kit/model/models-dev-snapshot.ts](src/kit/model/models-dev-snapshot.ts)，由 [scripts/update-models-dev.mjs](scripts/update-models-dev.mjs) 生成）；后台每天最多从 models.dev 更新一次，存在数据目录。

Whether each model reasons, its reasoning levels and its context and output limits come from the public data of models.dev (`api.json`, sst/models.dev) under the **MIT** license (copyright SST). The app ships a copy trimmed to these facts, generated by `scripts/update-models-dev.mjs`; the backend refreshes it from models.dev at most once a day into the data directory.

## 子助手的本机程序 / Local programs for subagents

- [Paseo 0.22.4，41b6cfdc](https://github.com/getpaseo/paseo/tree/41b6cfdc90d05762e6d2351f157a5e9b458ca2ea)，Copyright (c) 2025-present Mohamed Boudra，[Apache-2.0](https://github.com/getpaseo/paseo/blob/41b6cfdc90d05762e6d2351f157a5e9b458ca2ea/LICENSE)。移植 `codex-model-pages.ts`，补充分页响应校验和上限。移植 Claude 的流式输入队列，改编 `providers/claude/{agent,query,background-work}.ts` 的初始化、消息、后台任务与退出逻辑，以及 Codex 的请求与额度读取、Antigravity 的用量解析及登录 shell 的 PATH 查找。Codex 派活改编 `providers/codex-app-server-agent.ts`、`codex/` 的传输、工具映射和后台终端清单、`jsonl-rpc-process.ts` 和 `jsonl-frame-decoder.ts` 的按字节分帧逻辑，由 Formicand 管理进程和审批。Antigravity 派活移植和改编 `plugins/antigravity-provider/server/{provider,tool-calls,turn-error,subagent-transcript}.ts`、`providers/acp-agent.ts` 和 `acp-internal/connection.ts` 的会话、回放、工具与失败判断。从 `packages/app/src/components/icons/` 的 `claude-icon.tsx`、`codex-icon.tsx` 和 `antigravity-icon.tsx` 提取品牌路径，改为[独立 SVG 蒙版](web/assets/brand/programs/)，按原型调整 Antigravity 的画布。Formicand ports Codex model pagination with validated, bounded pages and Claude’s streaming input queue. It adapts Claude discovery, messages, background work and exit handling, Codex requests and limits, Antigravity usage parsing and login-shell PATH lookup. The Codex adapter also adapts app-server transport, byte framing, tool events and background terminal tracking to Formicand’s process ownership and approval rules. The Antigravity adapter ports and adapts session handling, history replay, tool mapping and error detection from the Antigravity plugin and ACP provider. Formicand uses these three brand paths as SVG masks with a tighter Antigravity view box.
- [T3 Code 0.1.17，450315e7](https://github.com/pingdotgg/t3code/tree/450315e790aefbc7d6f34f964c27571eafb67ac4)，Copyright (c) 2026 T3 Tools Inc.，[MIT](https://github.com/pingdotgg/t3code/blob/450315e790aefbc7d6f34f964c27571eafb67ac4/LICENSE)。改编 `ClaudeAdapter.ts`、`ClaudeHome.ts`、`ClaudeExecutable.ts` 的消息处理、程序位置和环境筛选，以及 Claude 用量窗口、Antigravity 模型配置与登录。改编 `CodexAdapter.ts`、`codexLaunchArgs.ts` 的启动参数、轮次上下文与错误处理，接入 Formicand 的隔离目录和回环工具。Antigravity 派活改编 `acp/` 中的 `AntigravityConfig`、`AntigravityAcpSupport`、`AntigravityProtocol`、`AntigravityChildWork`、`AntigravityTurnOutcome`、`AntigravityPromptFailure` 和 `AntigravityProfilePaths`，以及 `antigravityAuthSupport.ts`、`Drivers/AntigravityDriver.ts` 和 `Drivers/AntigravitySkills.ts`。Formicand adapts Claude message handling, executable lookup, environment filtering, Claude usage windows and Antigravity model settings and sign-in. It adapts Codex launch arguments, turn context and error handling for isolated configuration and local tools. It adapts Antigravity’s profile, session configuration, permissions and native worker and error checks for the local runner. The [MIT permission and warranty terms](LICENSE) also apply to the portions attributed to T3 Tools Inc.
- [`@anthropic-ai/claude-agent-sdk` 0.3.354](https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-0.3.354.tgz)（`SEE LICENSE IN README.md`）和 [`@agentclientprotocol/sdk` 1.4.0](https://registry.npmjs.org/@agentclientprotocol/sdk/-/sdk-1.4.0.tgz)（Apache-2.0）随工作后端分发，保留各自的 `README.md` 或 `LICENSE`。Claude Code、Codex 和 Antigravity 的命令行程序由用户安装。The backend includes both JavaScript SDKs and retains their README or license files. Users supply the three command-line programs. The Claude SDK's optional native binaries are excluded.

## Documentation site / 文档站

独立 Docs 站点的工具依赖由 [docs/site/package-lock.json](docs/site/package-lock.json) 锁定。Markdown 构建使用 marked 与 sanitize-html，浏览器中的图表使用 Mermaid，资源由 esbuild 打包；这些依赖不加入产品运行时。站点构建按实际浏览器 bundle 的输入保留相应包的完整许可与 NOTICE，生成到 `.tmp/docs-site/_site/licenses/`，并从每页页脚链接许可索引。

The standalone Docs toolchain is pinned by its own lockfile. It uses marked and sanitize-html to build Markdown, Mermaid for browser diagrams, and esbuild for bundling, independently of product runtime dependencies. Builds retain complete license and notice files for packages used by the browser bundle in `.tmp/docs-site/_site/licenses/`, linked from each page footer.

## KaTeX

App 的数学排版使用锁定的 [KaTeX 0.19.0](https://github.com/KaTeX/KaTeX/tree/v0.19.0)，保留其 [MIT 许可证及版权全文](https://registry.npmjs.org/katex/-/katex-0.19.0.tgz)。构建从原始 npm 发行复制浏览器 ESM（仅将 `.mjs` 改名为 `.js`）、CSS、字体和许可证到本地静态资源，不修改上游实现，不依赖外部 CDN。

App math uses pinned [KaTeX 0.19.0](https://github.com/KaTeX/KaTeX/tree/v0.19.0), retaining its [complete MIT license and copyright notice](https://registry.npmjs.org/katex/-/katex-0.19.0.tgz). Builds copy the original npm distribution's browser ESM (renaming only `.mjs` to `.js`), CSS, fonts and license into local static assets without modifying the implementation or requiring an external CDN.

## Dependencies and external runtimes

Formicand 和 Queen 使用 [@hyzyla/pdfium 3.0.1](https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz)（MIT，Copyright (c) 2023 Yevhenii Hyzyla）在本机提取 PDF 正文并渲染页面。安装包保留该模块的 `LICENSE.md` 和 `THIRD_PARTY_NOTICES.md`，后者包含 PDFium WebAssembly 构建及其依赖的许可声明。

Formicand and Queen extract PDF text and render pages locally with [@hyzyla/pdfium 3.0.1](https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz) (MIT, Copyright (c) 2023 Yevhenii Hyzyla). Both packages include the module’s `LICENSE.md` and `THIRD_PARTY_NOTICES.md`, which covers the bundled PDFium WebAssembly build and its dependencies.

### 文档、图片与压缩包 / Documents, images and archives

两端共用以下运行时组件。安装包保留各模块随附的许可文件。

Both apps use these readers and retain the license files provided in their packages.

- [office-oxide-wasm 0.1.8](https://registry.npmjs.org/office-oxide-wasm/-/office-oxide-wasm-0.1.8.tgz) (MIT OR Apache-2.0), DOC / XLS / PPT.
- [saxes 6.0.0](https://registry.npmjs.org/saxes/-/saxes-6.0.0.tgz) (ISC), Office Open XML / OpenDocument.
- [rtf-to-text 0.1.1](https://registry.npmjs.org/rtf-to-text/-/rtf-to-text-0.1.1.tgz) (Apache-2.0), RTF.
- [@imagemagick/magick-wasm 0.0.47](https://registry.npmjs.org/@imagemagick/magick-wasm/-/magick-wasm-0.0.47.tgz) (Apache-2.0), ImageMagick WebAssembly.
- [yauzl 3.4.0](https://registry.npmjs.org/yauzl/-/yauzl-3.4.0.tgz) (MIT), ZIP.
- [tar 7.5.22](https://registry.npmjs.org/tar/-/tar-7.5.22.tgz) (BlueOak-1.0.0), TAR.GZ / TGZ.

文件搜索使用 FFF 0.11.0 的 Node 绑定和平台原生库，通过 ffi-rs 1.3.7 加载。两者均采用 MIT 许可证。File search uses the FFF 0.11.0 Node binding and platform library, loaded with ffi-rs 1.3.7. Both use the MIT license. [FFF](https://github.com/dmtrKovalenko/fff) · [ffi-rs](https://github.com/zhangyuang/node-ffi-rs)

HTTP 代理传输使用 `undici` 8.13.1（MIT）。[该版本的许可证](https://github.com/nodejs/undici/blob/v8.13.1/LICENSE)

HTTP proxy transport uses `undici` 8.13.1 under the [MIT license](https://github.com/nodejs/undici/blob/v8.13.1/LICENSE).

读网页时在本机提取正文使用 [Defuddle](https://github.com/kepano/defuddle) `0.19.13`（**MIT**，版权所有者为 Steph Ango），网页解析使用 [linkedom](https://github.com/WebReflection/linkedom) `0.18.15`（**ISC**，版权所有者为 Andrea Giammarchi），两者随 App 和 personal Agent 的生产依赖分发，保留各自许可证（[Defuddle](https://registry.npmjs.org/defuddle/-/defuddle-0.19.13.tgz)、[linkedom](https://registry.npmjs.org/linkedom/-/linkedom-0.18.15.tgz)）。它们带入的 `turndown`、`mathml-to-latex`、`@xmldom/xmldom`、`temml`、`commander`、`htmlparser2`、`dom-serializer`、`html-escaper` 采用 MIT，`@mixmark-io/domino` 采用 BSD-2-Clause 与 MIT，`css-select`、`css-what`、`nth-check`、`domhandler`、`domutils`、`domelementtype`、`entities` 采用 BSD-2-Clause，`boolbase`、`uhyphen` 采用 ISC，`cssomnom` 采用 Apache-2.0，各包许可证文件随包保留。

Reading a page on this computer extracts its main text with Defuddle 0.19.13 (**MIT**, copyright Steph Ango) over linkedom 0.18.15 (**ISC**, copyright Andrea Giammarchi), both distributed as production dependencies of the App and the personal Agent with their licenses. The packages they bring are MIT (`turndown`, `mathml-to-latex`, `@xmldom/xmldom`, `temml`, `commander`, `htmlparser2`, `dom-serializer`, `html-escaper`), BSD-2-Clause and MIT (`@mixmark-io/domino`), BSD-2-Clause (`css-select`, `css-what`, `nth-check`, `domhandler`, `domutils`, `domelementtype`, `entities`), ISC (`boolbase`, `uhyphen`) and Apache-2.0 (`cssomnom`); each keeps its license file.

视觉观察的 PNG 裁剪与缩放使用纯 JavaScript 的 `pngjs` `7.0.0`，随 App 生产依赖分发，保留其完整 [MIT 许可证](https://registry.npmjs.org/pngjs/-/pngjs-7.0.0.tgz)。来源为 [pngjs v7.0.0](https://github.com/pngjs/pngjs/tree/v7.0.0)。类型依赖 `@types/pngjs` `6.0.5` 仅用于开发。

PNG cropping and resizing use the pure JavaScript `pngjs` `7.0.0` package, distributed as a App production dependency with its complete [MIT license](https://registry.npmjs.org/pngjs/-/pngjs-7.0.0.tgz). Source: [pngjs v7.0.0](https://github.com/pngjs/pngjs/tree/v7.0.0). `@types/pngjs` `6.0.5` is a development-only type dependency.

personal Agent 的配对二维码使用零依赖的 `uqr` `0.1.3` 编码，随生产依赖分发，保留其完整 [MIT 许可证](https://registry.npmjs.org/uqr/-/uqr-0.1.3.tgz)。来源为 [unjs/uqr](https://github.com/unjs/uqr)。

The personal Agent encodes its pairing QR codes with the dependency-free `uqr` `0.1.3` package, distributed as a production dependency with its complete [MIT license](https://registry.npmjs.org/uqr/-/uqr-0.1.3.tgz). Source: [unjs/uqr](https://github.com/unjs/uqr).

personal Agent 的 Windows 配对窗口使用 Microsoft WebView2 SDK `1.0.4370.26`（`Microsoft.Web.WebView2.Core.dll`、`Microsoft.Web.WebView2.WinForms.dll`、`WebView2Loader.dll`），构建时按版本和 SHA-512 从 [nuget.org](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26) 下载，按 BSD 三条款许可随程序分发，许可与第三方声明原样放在同目录的 `WebView2-LICENSE.txt`、`WebView2-NOTICE.txt`。

The personal Agent's Windows pairing window uses the Microsoft WebView2 SDK `1.0.4370.26` (`Microsoft.Web.WebView2.Core.dll`, `Microsoft.Web.WebView2.WinForms.dll`, `WebView2Loader.dll`), downloaded at build time from [nuget.org](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4370.26) by version and SHA-512 and redistributed under its BSD 3-Clause license; the license and third-party notices ship unchanged beside it as `WebView2-LICENSE.txt` and `WebView2-NOTICE.txt`.

Browser Use 使用 `playwright-core` `1.63.0`，保留 [Apache-2.0 许可证](https://registry.npmjs.org/playwright-core/-/playwright-core-1.63.0.tgz)与 [NOTICE](https://registry.npmjs.org/playwright-core/-/playwright-core-1.63.0.tgz)。来源为 [Playwright v1.63.0](https://github.com/microsoft/playwright/tree/v1.63.0)。Formicand 以及 macOS 和 Windows 版 Queen 随包提供 Chrome Headless Shell（Playwright 修订号 1243），保留发行目录中的 `ABOUT` 和 `LICENSE.headless_shell` 等文件。

Browser Use uses `playwright-core` `1.63.0` with its [Apache-2.0 license](https://registry.npmjs.org/playwright-core/-/playwright-core-1.63.0.tgz) and [NOTICE](https://registry.npmjs.org/playwright-core/-/playwright-core-1.63.0.tgz), from [Playwright v1.63.0](https://github.com/microsoft/playwright/tree/v1.63.0). Formicand and the macOS and Windows builds of Queen bundle Chrome Headless Shell (Playwright Chromium revision 1243), including its `ABOUT` and `LICENSE.headless_shell` files.

Linux 版 Queen 使用 [Sparticuz Chromium v153.0.0](https://github.com/Sparticuz/chromium/releases/tag/v153.0.0) 的 x64 或 arm64 服务器包。随包保留 `LICENSE.sparticuz` 及 Chromium 153 共用组件的 `LICENSE.headless_shell`。运行库取自该包的 `al2023.tar.br` 与 `swiftshader.tar.br`，字体使用上文的 Formicand Sans SC。

Linux Queen uses the [Sparticuz Chromium v153.0.0 server build](https://github.com/Sparticuz/chromium/tree/v153.0.0) for x64 or arm64. The app includes the upstream MIT notice as `LICENSE.sparticuz`, the Chromium 153 notices for shared components as `LICENSE.headless_shell`, SwiftShader, and the unmodified Amazon Linux 2023 libraries from the pack. These include [NSS and NSPR](https://firefox-source-docs.mozilla.org/security/nss/) (nss 3.112.0-8.amzn2023.0.2, MPL-2.0) and [Expat](https://github.com/libexpat/libexpat/tree/R_2_6_3) (expat 2.6.3-1.amzn2023.0.6, MIT). Source packages are available from the [Amazon Linux source repositories](https://docs.aws.amazon.com/linux/al2023/ug/managing-repos-os-updates.html).

Pi 的 `@earendil-works/pi-agent-core`、`pi-ai`、`pi-coding-agent`、`pi-tui`、`pi-telemetry`、`pi-schema`、`pi-codemode` 与 `pi-mcp` 随当前 App 以 `1.11.0` 分发（`chord` 自上游 1.2.0 起不再依赖）。安装包携带[该版本上游完整 MIT 许可证及 Earendil Inc. 版权声明](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE)，来源为 [Pi v1.11.0 的 LICENSE](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE)。

The App distributes Pi's `@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`, `pi-telemetry`, `pi-schema`, `pi-codemode`, and `pi-mcp` at `1.11.0` (`chord` is no longer a dependency since upstream 1.2.0). The App carries the [complete upstream MIT license and Earendil Inc. copyright notice](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE), from [Pi v1.11.0's LICENSE](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE).

App 同时保留 `data-uri-to-buffer` `4.0.1` 的 [MIT 许可及 Nathan Rajlich 版权全文](https://registry.npmjs.org/data-uri-to-buffer/-/data-uri-to-buffer-4.0.1.tgz)，以及 `isarray` `1.0.0` 的 [MIT 许可及 Julian Gruber 版权全文](https://registry.npmjs.org/isarray/-/isarray-1.0.0.tgz)。两份原文从锁定 npm 发行的 README 许可章节提取，避免 App 打包排除 README 时丢失许可和版权。

The App also preserves the complete [MIT license and Nathan Rajlich copyright notice for data-uri-to-buffer 4.0.1](https://registry.npmjs.org/data-uri-to-buffer/-/data-uri-to-buffer-4.0.1.tgz), and the [MIT license and Julian Gruber copyright notice for isarray 1.0.0](https://registry.npmjs.org/isarray/-/isarray-1.0.0.tgz). Both texts are copied verbatim from the locked npm distributions' README license sections so that App packaging retains them when README files are excluded.

Windows 和 Linux 安装版的自动更新使用 `electron-updater` `6.8.11`（MIT），随 App 生产依赖分发，保留其 [MIT 许可证](https://registry.npmjs.org/electron-updater/-/electron-updater-6.8.11.tgz)。它带入的 `builder-util-runtime`、`lazy-val`、`lodash.escaperegexp`、`lodash.isequal`、`tiny-typed-emitter`、`js-yaml`、`fs-extra`、`debug` 采用 MIT，`semver` 采用 ISC，`sax` 采用 BlueOak-1.0.0，`argparse` 采用 Python-2.0，各包许可证文件随包保留。

Automatic updates for the Windows and Linux installs use `electron-updater` `6.8.11`, distributed as a App production dependency with its [MIT license](https://registry.npmjs.org/electron-updater/-/electron-updater-6.8.11.tgz). Its dependencies `builder-util-runtime`, `lazy-val`, `lodash.escaperegexp`, `lodash.isequal`, `tiny-typed-emitter`, `js-yaml`, `fs-extra` and `debug` use MIT, `semver` uses ISC, `sax` uses BlueOak-1.0.0 and `argparse` uses Python-2.0; each package keeps its license file.

Node 依赖版本由根 `package-lock.json` 锁定。公开发布前，发布负责人须对最终桌面分发物生成并核对完整第三方清单，保留所需许可证文件。

Node dependencies are pinned by the root `package-lock.json`. Before public distribution, the release owner must generate and review notices for the desktop artifacts and retain required license files.

## Formicand shell identity and output-path adapter

Formicand 在 Pi 1.11.0 子进程加载时适配三处 shell 身份和输出路径，见 [Pi 命令执行适配](docs/development.md#pi-命令执行适配)。

Formicand applies three shell identity and output-path adaptations when loading Pi 1.11.0 in the agent process. See the [shell adapter guide](docs/development.md#pi-命令执行适配) (Chinese).

## 工程方法技能 / Engineering method skills

随产品提供的 [grilling](.pi/skills/grilling/SKILL.md)、[domain-modeling](.pi/skills/domain-modeling/SKILL.md)、[codebase-design](.pi/skills/codebase-design/SKILL.md)、[writing-for-agents](.pi/skills/writing-for-agents/SKILL.md) 改编自 [mattpocock/skills](https://github.com/mattpocock/skills)，适用 **MIT** 许可，版权所有者为 Matt Pocock。改编基于 [scripts/upstream-skills.json](scripts/upstream-skills.json) 记录的上游提交，每个技能开头注明来源与改动。完整[许可及版权声明](.pi/skills/mattpocock-skills-LICENSE.txt)与技能一起保留。

The bundled grilling, domain-modeling, codebase-design, and writing-for-agents skills are adapted from mattpocock/skills under the **MIT** license (copyright Matt Pocock), at the upstream commit recorded in `scripts/upstream-skills.json`. Each skill names its source and its changes at the top. The complete license and copyright notice are retained alongside the skills.

## Markdown document preview

App 文档预览使用 Marked 18.1.1（MIT）和 DOMPurify 3.4.17（Apache-2.0 OR MPL-2.0）。构建将浏览器依赖打包到本地静态资源，并复制上游许可证；不依赖 CDN。完整许可见 [Marked](https://registry.npmjs.org/marked/-/marked-18.1.1.tgz) 与 [DOMPurify](https://registry.npmjs.org/dompurify/-/dompurify-3.4.17.tgz)。

App document previews bundle Marked 18.1.1 (MIT) and DOMPurify 3.4.17 (Apache-2.0 OR MPL-2.0) as local browser assets, with their upstream licenses and no CDN dependency.

## 回复里的交互图表 / Interactive reply charts

personal Agent 回复里的交互界面用 [Vega](https://github.com/vega/vega) `6.4.0`、[Vega-Lite](https://github.com/vega/vega-lite) `6.5.0`、`vega-interpreter` `2.3.2` 和 `vega-tooltip` `1.1.1` 画图表，均采用 **BSD-3-Clause**，版权所有者为 University of Washington Interactive Data Lab 与 Vega 贡献者。它们带入的 Vega 子包同为 BSD-3-Clause；d3 系列模块、`internmap` 与 `topojson-client` 采用 ISC（`d3-ease` 为 BSD-3-Clause），版权所有者为 Mike Bostock 与 Observable。构建由 esbuild 把这些包未经修改地打进只在回复出现图表时才加载的本地资源，不依赖 CDN；各包的许可证见其锁定的 npm 发行（如 [vega-6.4.0.tgz](https://registry.npmjs.org/vega/-/vega-6.4.0.tgz)、[vega-lite-6.5.0.tgz](https://registry.npmjs.org/vega-lite/-/vega-lite-6.5.0.tgz)）。

Interactive views in personal Agent replies draw charts with Vega 6.4.0, Vega-Lite 6.5.0, vega-interpreter 2.3.2 and vega-tooltip 1.1.1, all **BSD-3-Clause**, copyright the University of Washington Interactive Data Lab and Vega contributors. The Vega sub-packages they bring are BSD-3-Clause as well; the d3 modules, `internmap` and `topojson-client` are ISC (`d3-ease` is BSD-3-Clause), copyright Mike Bostock and Observable. esbuild bundles them unmodified into a local asset that loads only when a reply carries a chart, with no CDN; each package's license is in its locked npm distribution.

## Queen 的本地 JSX 演示 / Queen local JSX demonstrations

Queen 的浏览器 Worker 使用 [Acorn 8.18.0](https://registry.npmjs.org/acorn/-/acorn-8.18.0.tgz) 和 [acorn-jsx 5.3.2](https://registry.npmjs.org/acorn-jsx/-/acorn-jsx-5.3.2.tgz) 解析 JSX，通过 [quickjs-emscripten-core 0.32.0](https://registry.npmjs.org/quickjs-emscripten-core/-/quickjs-emscripten-core-0.32.0.tgz) 和 [浏览器单文件构建 0.32.0](https://registry.npmjs.org/@jitl/quickjs-singlefile-browser-release-sync/-/quickjs-singlefile-browser-release-sync-0.32.0.tgz) 在本地运行 QuickJS。这些组件使用 MIT 许可。

Queen bundles Acorn (Acorn contributors), acorn-jsx (Ingvar Stepanyan), quickjs-emscripten (Jake Teton-Landis) and QuickJS (Fabrice Bellard and Charlie Gordon) for local JSX demonstrations. The linked packages include their MIT license notices.

## 文件预览里的 Word 与 Excel / Word and Excel previews

文件预览用 [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) `0.4.1`（**Apache-2.0**，版权所有者为 Volodymyr Baydalka）按页面画 Word 文档，用 [ExcelJS](https://github.com/exceljs/exceljs) `4.4.0`（**MIT**，Copyright (c) 2014-2019 Guyon Roche）读取 Excel 表格，用 [SSF](https://github.com/SheetJS/ssf) `0.11.2`（**Apache-2.0**，版权所有者为 SheetJS LLC）套用单元格的数字格式。docx-preview 带入的 JSZip 按 MIT 使用；ExcelJS 用的是它自带依赖的浏览器发行版，其中各依赖的许可以其 npm 发行为准，正式发布前随第三方清单一并核对。构建由 esbuild 把这些包未经修改地打进只在打开 Word 或 Excel 文件时才加载的本地资源，不依赖 CDN；许可证全文见锁定的 npm 发行（[docx-preview-0.4.1.tgz](https://registry.npmjs.org/docx-preview/-/docx-preview-0.4.1.tgz)、[exceljs-4.4.0.tgz](https://registry.npmjs.org/exceljs/-/exceljs-4.4.0.tgz)、[ssf-0.11.2.tgz](https://registry.npmjs.org/ssf/-/ssf-0.11.2.tgz)）。

File previews draw Word documents as pages with docx-preview 0.4.1 (**Apache-2.0**, copyright Volodymyr Baydalka), read Excel workbooks with ExcelJS 4.4.0 (**MIT**, Copyright (c) 2014-2019 Guyon Roche), and apply cell number formats with SSF 0.11.2 (**Apache-2.0**, copyright SheetJS LLC). JSZip, which docx-preview brings, is used under MIT; ExcelJS is used through its browser distribution that bundles its own dependencies, whose licenses follow their npm releases and are checked with the third-party list before a stable release. esbuild bundles these packages unmodified into a local asset that loads only when a Word or Excel file opens, with no CDN; the full licenses are in the locked npm distributions.

## Windows Computer Use helper

The Windows desktop package distributes the Windows x64 executables of [Cua Driver 0.69.0](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.69.0) (MIT, Copyright (c) 2025 Cua AI, Inc.). The macOS desktop package distributes the `cua-driver` executable from the same release's universal macOS build, thinned to the package architecture. In both packages, its license and upstream third-party notices ship in `resources/licenses/cua-driver/`.

The Windows helper uses Microsoft windows-rs 0.61.3 and its runtime crates under the MIT license. The packaged Windows app includes their MIT notice in `resources/licenses/windows-rs/LICENSE-MIT`. Dependency versions are pinned in `src/gui/windows-helper/Cargo.lock`.
