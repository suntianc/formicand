# 发行包与技能文档

## 技能引用的指南迁出 docs 目录后在安装态被拒绝读取

- **Trigger:** 修改 `.pi/skills/` 内技能链接的参考文档路径，或把技能操作正文迁往仓库根目录的 `README.md` 等文件。
- **What happens:** 即使 `npm run check:docs` 通过且发行包包含根目录文档，已安装的 Agent 在外部项目工作时仍会被 `src/tools/private-data.ts` 的 `installRefusal` 拒绝读取 `.pi/skills/` 与 `docs/` 之外的安装目录文件，导致技能只能打开索引而读不到正文。
- **Confirm:** 对安装目录根目录的 `README.md` 调用 `dist/src/tools/private-data.js` 的 `installRefusal`（传入外部项目目录）会返回拒绝文本，而对 `docs/` 内的指南文件返回 `undefined`。
- **Avoid:** 技能引用的操作指南正文应放在 `docs/` 下，并加入[桌面打包清单](../../electron-builder.base.cjs)。运行 `node scripts/test.mjs --skip-build --file test/shipped-guides.test.js`，核对指南已纳入桌面包、链接可达，且 Agent 在外部项目中能读取正文。
- **Sources:** 杂项（产品与配套说明整理），2026-11-26。

## Windows 命令行安装：脱离控制台的 PowerShell 不执行，tar 和命令文件各有限制

- **Trigger:** 修改 `src/kit/install/` 的 Windows 部分、`scripts/server-install.ps1` 或 `scripts/agent-install.ps1`，尤其是后台启动脚本、解包和 `bin` 里的命令文件。
- **What happens:** 用 `detached: true` 启动 `powershell.exe` 时进程能建立，脚本却不执行，也没有报错。系统 `tar.exe` 打不开含有代码页之外文字的路径，英文系统配中文用户名就会解包失败。批处理运行中删掉自己后，即使同一行以 `exit /b` 收尾，仍会报 `The batch file cannot be found` 且退出码变成 1。从 PowerShell 7 里启动的 Windows PowerShell 找不到 `Get-FileHash`。
- **Confirm:** 模拟的 Windows 单测查不出这些，要在真机上跑：装到带中文和空格的目录，再升级、卸载，核对目录是否消失、命令的退出码是否为 0。
- **Avoid:** 后台脚本由另一个 PowerShell 用 `Start-Process -WindowStyle Hidden` 启动；`tar.exe` 在目标目录里用相对文件名解包；命令文件以 `@(goto) 2>nul &` 开头，先离开批处理再运行程序；校验文件用 .NET 的 SHA256。现有实现见 [windows.ts](../../src/kit/install/windows.ts) 和 [versions.ts](../../src/kit/install/versions.ts)。
- **Sources:** 0.2.0 发版前的三系统安装验收，2026-12-23。
