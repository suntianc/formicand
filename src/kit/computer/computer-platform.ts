import { release } from "node:os";
import { resolve } from "node:path";
import { ComputerUseError, type ComputerDriver } from "./computer-use.js";
import { LinuxComputerDriver } from "./linux-driver.js";
import { MacComputerDriver } from "./macos-driver.js";
import { WindowsComputerDriver, unavailable } from "./windows-driver.js";

export function createComputerPlatform(
  projectRoot: string,
  platform = process.platform,
  arch = process.arch,
  version = release(),
  /** Private state directory for the bundled Cua Driver. */
  cuaHome?: string,
  /** The computer-use-linux command; without it Linux has no window access. */
  linuxCommand?: string,
  env: NodeJS.ProcessEnv = process.env
) {
  if (platform === "darwin")
    return {
      driver: new MacComputerDriver(
        process.env.FORMICAND_COMPUTER_USE_EXECUTABLE ||
          resolve(projectRoot, "dist/src/gui/formicand-computer-use"),
        cuaHome
      )
    };
  // A desktop session names its display; a server or container without one has no windows.
  if (platform === "linux" && linuxCommand && (env.WAYLAND_DISPLAY || env.DISPLAY))
    return { driver: new LinuxComputerDriver(linuxCommand) };
  const [major, , build] = version.split(".").map(Number);
  if (platform === "win32" && arch === "x64" && major >= 10 && build >= 19041) {
    const executable = resolve(projectRoot, "dist/src/gui/formicand-computer-use.exe");
    return { driver: new WindowsComputerDriver(executable) };
  }
  const unsupported = () => {
    throw new ComputerUseError(503, "执行主机窗口访问不可用", "driver_unavailable");
  };
  const driver: ComputerDriver = {
    async status(signal) {
      signal?.throwIfAborted();
      return unavailable(
        platform === "win32"
          ? "窗口访问需要 Windows 10 2004 或更高版本的 x64 系统"
          : platform === "linux" && linuxCommand
            ? "这台 Linux 没有图形桌面（WAYLAND_DISPLAY 和 DISPLAY 都没有设置），不能操作窗口"
            : "此执行主机平台尚未提供窗口访问"
      );
    },
    observe: unsupported,
    act: unsupported
  };
  return { driver };
}
