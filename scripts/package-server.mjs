import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { stageAgent } from "./stage-agent.mjs";
import { stageServer } from "./stage-server.mjs";

const exec = promisify(execFile);

/** What the install commands install, by the name of its packages. */
const PRODUCTS = {
  "formicand-server": stageServer,
  "formicand-agent": (options) => stageAgent({ ...options, windowless: true })
};
const TARGETS = { "linux-x64": "linux-x64", "linux-arm64": "linux-arm64", "darwin-arm64": "mac-arm64" };

/** The archive an install command downloads first and the service's updates later; both look for this name. */
export function serverPackageName(product, version, platform, arch) {
  const target = TARGETS[`${platform}-${arch}`];
  return target && `${product}-${version}-${target}.tar.gz`;
}

/**
 * Builds .tmp/release/<product>-<version>-<system>-<arch>.tar.gz and its
 * SHA-256: the staged node/ and app/ folders at the top of the archive. Runs
 * on the system it is for, whose npm install holds the packages for it.
 */
export async function packageServer(product, root = process.cwd()) {
  const { platform, arch } = process;
  if (!Object.hasOwn(PRODUCTS, product)) throw new Error(`没有这个产品：${product}`);
  if (!serverPackageName(product, "0", platform, arch)) throw new Error(`没有 ${platform} ${arch} 的安装包`);
  const output = resolve(root, `.tmp/server-stage/${product}-${platform}-${arch}`);
  const { version } = await PRODUCTS[product]({ output, root });
  const name = serverPackageName(product, version, platform, arch);
  const archive = resolve(root, ".tmp/release", name);
  await mkdir(resolve(root, ".tmp/release"), { recursive: true });
  await rm(archive, { force: true });
  // Neither the builder's account nor what macOS keeps beside a file belongs in it.
  const owner =
    platform === "darwin"
      ? ["--no-xattrs", "--no-mac-metadata", "--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]
      : ["--owner=0", "--group=0"];
  await exec("tar", ["-czf", archive, ...owner, "-C", output, "node", "app"]);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  await writeFile(join(`${archive}.sha256`), `${sha256}  ${name}\n`);
  return { archive, name, sha256, version };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const products = process.argv.slice(2);
  for (const product of products.length ? products : Object.keys(PRODUCTS))
    console.log(`安装包：${(await packageServer(product)).archive}`);
}
