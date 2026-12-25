import { homedir } from "node:os";
import { join } from "node:path";
import { byHand, supervised, type ServiceManager } from "../../src/kit/install/service-commands.js";
import { installedSupervisor } from "../../src/kit/install/setup.js";
import { MAC_APP } from "../../src/kit/install/updater.js";
import { runCommand, type Exec } from "../../src/kit/install/versions.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { QUEEN } from "../product.js";
import { pathExists } from "../../src/kit/path-exists.js";

export async function serviceManager(options: {
  appRoot: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exec?: Exec;
}): Promise<ServiceManager> {
  const {
    appRoot,
    platform = process.platform,
    env = process.env,
    home = homedir(),
    exec = runCommand
  } = options;
  const supervisor = await installedSupervisor({ product: QUEEN, platform, env, home, exec }, appRoot);
  if (supervisor) return supervised(supervisor);
  const app = platform === "darwin" && appRoot.endsWith(".app/Contents/Resources/app");
  if (
    app ||
    (platform === "win32" && (await pathExists(join(appRoot, "..", "Uninstall Formicand Agent.exe"))))
  )
    return {
      kind: "app",
      async start() {
        if (!app) throw new RequestInputError("请从开始菜单打开 Queen，它会启动服务");
        await exec("/usr/bin/open", ["-g", join(appRoot, "../../..")]);
      },
      stop: () =>
        Promise.reject(
          new RequestInputError(
            app ? `服务由 ${MAC_APP} 管理，请在菜单栏图标里退出它` : "服务由 Queen 管理，请在托盘图标里退出它"
          )
        ),
      // The App starts a service that ended again within seconds.
      restart: async (pid) => {
        if (pid === undefined) throw new RequestInputError("Queen 没有运行，请先打开它");
        process.kill(pid, "SIGTERM");
      }
    };
  return byHand(QUEEN.command);
}
