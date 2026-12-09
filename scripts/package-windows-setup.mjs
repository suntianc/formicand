import { execFile } from "node:child_process";
import { access, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { stageAgent } from "./stage-agent.mjs";

const exec = promisify(execFile);

/** The makensis electron-builder downloads for its own installers. */
async function makensis() {
  const { getMakeNsisPath } = await import("app-builder-lib/out/toolsets/windows.js");
  return getMakeNsisPath(undefined, undefined);
}

/** The command line that builds the setup program; exported for its test. */
export function setupDefines({ version, output, formicandSetup, agentStage, icon }) {
  return [
    `-DVERSION=${version}`,
    `-DOUTFILE=${output}`,
    `-DFORMICAND_SETUP=${formicandSetup}`,
    `-DAGENT_STAGE=${agentStage}`,
    `-DICON=${icon}`
  ];
}

/**
 * Builds release/Formicand-<version>-win-x64-setup.exe, the setup program
 * that lets the owner choose Formicand, Formicand Agent or both. Run after
 * `npm run desktop:dist` on Windows x64: it embeds the Formicand installer
 * that build made, which also stays the file Formicand's updates download.
 */
export async function packageWindowsSetup(root = process.cwd()) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows 安装程序只能在 Windows x64 上打包");
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const formicandSetup = resolve(root, `.tmp/release/Formicand-${version}-win-x64.exe`);
  await access(formicandSetup);
  const stage = await stageAgent({ output: resolve(root, ".tmp/agent-stage/win32-x64"), root });
  const output = resolve(root, `release/Formicand-${version}-win-x64-setup.exe`);
  await mkdir(resolve(root, "release"), { recursive: true });
  const nsis = await makensis();
  const { stdout } = await exec(
    nsis.path,
    [
      "-V2",
      ...setupDefines({
        version,
        output,
        formicandSetup,
        agentStage: join(stage.app, ".."),
        icon: resolve(root, "build/formicand.ico")
      }),
      resolve(root, "scripts/windows-setup/setup.nsi")
    ],
    { env: { ...process.env, ...nsis.env }, maxBuffer: 16 * 1024 * 1024 }
  );
  if (stdout.trim()) console.log(stdout.trim());
  return { output, version };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const built = await packageWindowsSetup();
  console.log(`Windows 安装程序：${built.output}`);
}
