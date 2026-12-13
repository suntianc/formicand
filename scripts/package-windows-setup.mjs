import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import JSZip from "jszip";
import { stageAgent } from "./stage-agent.mjs";

const exec = promisify(execFile);

/** The makensis electron-builder downloads for its own installers. */
async function makensis() {
  const { getMakeNsisPath } = await import("app-builder-lib/out/toolsets/windows.js");
  return getMakeNsisPath(undefined, undefined);
}

/** The command line that builds a setup program; without `formicandSetup`, Formicand Agent's own. Exported for its test. */
export function setupDefines({ version, output, formicandSetup, agentArchive, icon, agentIcon }) {
  return [
    `-DVERSION=${version}`,
    `-DOUTFILE=${output}`,
    ...(formicandSetup ? [`-DFORMICAND_SETUP=${formicandSetup}`] : []),
    `-DAGENT_ARCHIVE=${agentArchive}`,
    `-DICON=${formicandSetup ? icon : agentIcon}`,
    `-DAGENT_ICON=${agentIcon}`
  ];
}

// Bind each replaceable tree to its member names and contents. ZIP timestamps,
// compression and enumeration order may differ between clean builds.
async function componentHashes(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const roots = ["node", "app/node_modules", "app/dist/agent/native", "app/dist/src/gui", "app"];
  const hashes = new Map(roots.map((root) => [root, createHash("sha256")]));
  for (const name of Object.keys(zip.files).sort()) {
    const entry = zip.files[name];
    if (entry.dir) continue;
    const root = roots.find((folder) => name.startsWith(folder + "/"));
    if (!root) throw new Error(`Unexpected Agent archive member: ${name}`);
    const digest = createHash("sha256")
      .update(await entry.async("nodebuffer"))
      .digest();
    hashes.get(root).update(name).update("\0").update(digest);
  }
  return Object.fromEntries([...hashes].map(([root, hash]) => [root, hash.digest("hex")]));
}

// Windows tar can inflate the ZIP directly. NSIS only copies the compressed bytes.
export async function archiveWindowsAgent(stage, archive) {
  const tar = join(process.env.WINDIR ?? "C:\\Windows", "System32", "tar.exe");
  await exec(tar, [
    "-cf",
    archive,
    "--format",
    "zip",
    "--options",
    "zip:compression=deflate",
    "-C",
    stage,
    "node",
    "app"
  ]);
  const bytes = await readFile(archive);
  const manifest = {
    format: 1,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    components: await componentHashes(bytes)
  };
  await writeFile(`${archive}.json`, JSON.stringify(manifest) + "\n");
}

/** The setup program with a choice, and the Agent's own that its updates download. */
export const windowsSetupNames = (version) => ({
  choice: `Formicand-${version}-win-x64-setup.exe`,
  agent: `formicand-agent-${version}-win-x64-setup.exe`
});

async function writeChecksum(path, name) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  await writeFile(`${path}.sha256`, `${sha256}  ${name}\n`);
  return sha256;
}

/**
 * Builds two setup programs in .tmp/release, each with its SHA-256:
 * Formicand-<version>-win-x64-setup.exe lets the owner choose Formicand,
 * Formicand Agent or both, and formicand-agent-<version>-win-x64-setup.exe
 * installs only the Agent, which is what an installed Agent runs silently
 * to update. Run after `npm run desktop:dist` on Windows x64: the first
 * embeds the Formicand installer that build made, which also stays the file
 * Formicand's updates download.
 */
export async function packageWindowsSetup(root = process.cwd()) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows 安装程序只能在 Windows x64 上打包");
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const formicandSetup = resolve(root, `.tmp/release/Formicand-${version}-win-x64.exe`);
  await access(formicandSetup);
  const stage = await stageAgent({ output: resolve(root, ".tmp/agent-stage/win32-x64"), root });
  const agentArchive = resolve(root, ".tmp/agent-stage/win32-x64.zip");
  await archiveWindowsAgent(join(stage.app, ".."), agentArchive);
  const names = windowsSetupNames(version);
  await mkdir(resolve(root, ".tmp/release"), { recursive: true });
  const nsis = await makensis();
  const built = {};
  for (const [kind, name] of Object.entries(names)) {
    const output = resolve(root, ".tmp/release", name);
    const { stdout } = await exec(
      nsis.path,
      [
        "-V2",
        "-INPUTCHARSET",
        "UTF8",
        ...setupDefines({
          version,
          output,
          ...(kind === "choice" ? { formicandSetup } : {}),
          agentArchive,
          icon: resolve(root, "build/formicand.ico"),
          agentIcon: resolve(root, "build/queen.ico")
        }),
        resolve(root, "scripts/windows-setup/setup.nsi")
      ],
      { env: { ...process.env, ...nsis.env }, maxBuffer: 16 * 1024 * 1024 }
    );
    if (stdout.trim()) console.log(stdout.trim());
    await writeChecksum(output, name);
    built[kind] = output;
  }
  return { ...built, version };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const built = await packageWindowsSetup();
  console.log(`Windows 安装程序：\n${built.choice}\n${built.agent}`);
}
