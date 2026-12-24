# 服务器版 Formicand

服务器版没有窗口，适合没有桌面的机器。接入 Queen 后，可以由 Queen [派活](other-computers.md#让-queen-派活)，也可以在自己电脑的 Formicand 里[切过去操作](other-computers.md#切换到另一台电脑)。它**只能被操作**，不能反过来操作别的电脑。

有桌面的电脑直接用[桌面版](getting-started.md)。两者共用 `~/.formicand` 数据目录，同一台机器只装一个。想在服务器上运行 Queen 本身，用 [Queen 的安装命令](queen.md#用命令安装与命令行)。两者可以装在同一台机器上。

## 安装

支持 Linux（x64、arm64）、Apple 芯片的 Mac 和 Windows x64。用日常账户执行，不需要 root 或管理员。

Linux 和 Mac：

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.sh | sh
```

Windows 在 PowerShell 里运行：

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.ps1 | iex
```

脚本会下载并校验安装包，注册登录后自动启动的后台服务，再问配对码。重复运行安装命令就是升级。

- **项目开发要用的工具自己装**。安装时若提示没有找到 Git，先装上。编译器、语言环境等按项目需要准备。
- **没人登录也要运行**时，照安装结束时的提示做一次设置。Linux 执行 `sudo loginctl enable-linger $USER`，Mac 打开自动登录，Windows 以管理员身份运行提示里的脚本。
- 提示**这台机器现在不能装登录服务**时，需要自己运行 `formicand serve` 并保持它运行。这种方式不会自动更新。

## 接入 Queen

1. 在 Queen 所在的机器上运行 `queen pair`，或打开它的配对窗口，复制配对码。
2. 在服务器上运行 `formicand pair`，粘贴配对码。
3. 回到 Queen 那台机器，核对两边显示的指纹，2 分钟内允许配对。Queen 会标明对方是服务器，只能被操作。
4. 服务器上显示“已接入 Queen”后，在自己电脑的 Formicand 侧栏切到这台服务器。

配对码只能在 Queen 所在的机器上取，也只能在那里允许。Queen 就在同一台机器、同一账户下时，`formicand pair` 可以直接接入，不用配对码。Queen 在别的机器上时，两边都要登录同一个 Tailscale 网络。

接入后还要做两件事，都在自己电脑上切过去完成：在「设置 → 模型」添加模型，再添加项目。添加项目时填服务器上的完整路径，或填 Git 地址克隆。

## 常用命令

以下命令在服务器上由用户自己执行。在这台服务器上干活的 Agent 不能用它们启停后台或修改配对。

| 目的                           | 命令                                                     |
| ------------------------------ | -------------------------------------------------------- |
| 看是否在运行、有没有连上 Queen | `formicand status`                                       |
| 接入 Queen，或换一个 Queen     | `formicand pair`                                         |
| 取消配对                       | `formicand unpair`                                       |
| 启停后台服务                   | `formicand start`、`formicand stop`、`formicand restart` |
| 看日志                         | `formicand logs`，加 `-f` 持续显示，`-n 200` 指定行数    |
| 立即更新，或只检查有没有新版本 | `formicand update`、`formicand update check`             |
| 开关自动更新                   | `formicand update auto on`、`formicand update auto off`  |
| 卸载并保留数据                 | `formicand uninstall`                                    |

默认在空闲时自动更新。新版本启动不了，或连续几次运行不到两分钟就退出，会自动退回上一个版本。如果新版本已经升级了数据格式，旧版本打不开，就不再退回，日志里会写明；这时用 `formicand logs` 看原因，等修好的新版本或重新运行安装命令。卸载会保留 `~/.formicand`。

## 常见问题

- **找不到 `formicand` 命令**时，Linux 和 Mac 把 `~/.local/bin` 加进 `PATH`，Windows 重开一个终端。机器上已有另一个同名程序时，按安装提示里的完整路径运行。
- 提示**正在运行桌面版 Formicand**时，这台机器直接用桌面版接入 Queen，不用再装服务器版。
- `status` 显示**没有连上 Queen** 时，按它给出的原因处理。先确认 Queen 在运行、两边的 Tailscale 在线，恢复后会自动重连。
- 提示**后台没有回应**时，运行 `formicand restart`，最多要等一分钟。仍不正常就用 `formicand logs` 看原因。
- 提示 **Queen 的版本太旧，还不能接入服务器**时，先升级 Queen。
- 自己电脑上提示这台服务器**在线但连不上**时，检查服务器的防火墙，见[防火墙拦住了连接](other-computers.md#防火墙拦住了连接)。
- 取消配对时 Queen 不在线，等她上线后会自动移除这台机器。若提示原来的配对已经用不了，在 Queen 那台机器上用 `queen devices` 查指纹，再用 `queen devices remove <指纹>` 移除。
- 服务器版有隔离浏览器，不能操作桌面窗口，也不能使用用户自己电脑上已登录的浏览器。
