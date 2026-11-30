import { execFile } from "node:child_process";
import { release } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { ComputerUseError, type ComputerDriver, type ComputerStatus } from "../gui/computer-use.js";
import { createMacComputerApproval } from "../gui/macos-approval.js";
import { MacComputerDriver } from "../gui/macos-driver.js";

const execute = promisify(execFile);

function unavailable(reason: string): ComputerStatus {
  return {
    available: false,
    accessibility: false,
    screenRecording: false,
    controlAvailable: false,
    requestablePermissions: [],
    windows: [],
    reason
  };
}

export function createComputerPlatform(
  projectRoot: string,
  platform = process.platform,
  arch = process.arch,
  version = release()
) {
  if (platform === "darwin") {
    const trusted = new MacComputerDriver(
      resolve(projectRoot, "dist/src/gui/formicand-computer-use-consent")
    );
    return {
      consent: trusted.windowConsent.bind(trusted),
      driver: new MacComputerDriver(
        process.env.FORMICAND_COMPUTER_USE_EXECUTABLE ||
          resolve(projectRoot, "dist/src/gui/formicand-computer-use")
      ),
      authenticate: createMacComputerApproval(projectRoot)
    };
  }
  const unsupported = () => {
    throw new ComputerUseError(503, "执行主机窗口访问不可用", "driver_unavailable");
  };
  const driver: ComputerDriver = {
    async status(signal) {
      signal?.throwIfAborted();
      if (platform !== "win32") return unavailable("此执行主机平台尚未提供窗口访问");
      const [major, , build] = version.split(".").map(Number);
      if (arch !== "x64" || !(major >= 10 && build >= 19041))
        return unavailable("窗口访问需要 Windows 10 2004 或更高版本的 x64 系统");
      try {
        const { stdout } = await execute(
          resolve(projectRoot, "dist/src/gui/formicand-computer-use.exe"),
          ["--probe"],
          { signal, timeout: 5000, maxBuffer: 1024, windowsHide: true }
        );
        if (stdout.trim() === "false") return unavailable("执行主机不支持 Windows 图形捕获");
        if (stdout.trim() === "true") return unavailable("此版本的 Windows 驱动仅支持能力检测");
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          return unavailable("执行主机未安装 Windows 窗口驱动");
        return unavailable("Windows 窗口驱动检测失败");
      }
      return unavailable("Windows 窗口驱动检测失败");
    },
    observe: unsupported,
    act: unsupported
  };
  return { driver, authenticate: unsupported };
}
