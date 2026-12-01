import { release } from "node:os";
import { resolve } from "node:path";
import { ComputerUseError, type ComputerDriver } from "../gui/computer-use.js";
import { createMacComputerApproval } from "../gui/macos-approval.js";
import { MacComputerDriver } from "../gui/macos-driver.js";
import { WindowsComputerDriver, unavailable } from "../gui/windows-driver.js";

/** Recognize direct window activation in shell fallbacks after a native desktop action. */
export function isWindowsForegroundCommand(command: unknown, platform = process.platform) {
  return (
    platform === "win32" &&
    typeof command === "string" &&
    /\b(?:SetForegroundWindow|AppActivate|BringWindowToTop|SwitchToThisWindow|SetActiveWindow|SetWindowPos|ShowWindow(?:Async)?)\s*\(/i.test(
      command
    )
  );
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
  const [major, , build] = version.split(".").map(Number);
  if (platform === "win32" && arch === "x64" && major >= 10 && build >= 19041) {
    const executable = resolve(projectRoot, "dist/src/gui/formicand-computer-use.exe");
    return { driver: new WindowsComputerDriver(executable) };
  }
  const unsupported = () => {
    throw new ComputerUseError(503, "执行主机窗口访问不可用", "driver_unavailable");
  };
  const driver: ComputerDriver = {
    automaticWindowAccess: platform === "win32",
    async status(signal) {
      signal?.throwIfAborted();
      return unavailable(
        platform === "win32"
          ? "窗口访问需要 Windows 10 2004 或更高版本的 x64 系统"
          : "此执行主机平台尚未提供窗口访问"
      );
    },
    observe: unsupported,
    act: unsupported
  };
  return platform === "win32" ? { driver } : { driver, authenticate: unsupported };
}
