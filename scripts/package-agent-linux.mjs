import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { stageAgent } from "./stage-agent.mjs";

const exec = promisify(execFile);

/** The package a Linux install downloads, first from scripts/agent-install.sh and later from the service's updates. */
export const linuxPackageName = (version, arch) => `formicand-agent-${version}-linux-${arch}.tar.gz`;

/**
 * Builds .tmp/release/formicand-agent-<version>-linux-<arch>.tar.gz and its
 * SHA-256: the staged node/ and app/ folders at the top of the archive. Runs
 * on Linux, whose npm install holds the packages for that platform.
 */
export async function packageAgentLinux(root = process.cwd(), arch = process.arch) {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(arch))
    throw new Error("Linux 包只能在 Linux x64 或 arm64 上打");
  const stage = await stageAgent({ output: resolve(root, `.tmp/agent-stage/linux-${arch}`), root, arch });
  const name = linuxPackageName(stage.version, arch);
  const output = resolve(root, ".tmp/release", name);
  await mkdir(resolve(root, ".tmp/release"), { recursive: true });
  await rm(output, { force: true });
  await exec("tar", ["-czf", output, "--owner=0", "--group=0", "-C", join(stage.app, ".."), "node", "app"]);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(output)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  await writeFile(`${output}.sha256`, `${sha256}  ${name}\n`);
  return { output, name, sha256, version: stage.version };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const built = await packageAgentLinux();
  console.log(`Linux 包：${built.output}`);
}
