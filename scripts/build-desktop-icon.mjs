import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, access, copyFile } from "node:fs/promises";
import { resolve, join } from "node:path";

import { buildMacIcon } from "./mac-icon.mjs";
import { buildWindowsIcon } from "./windows-icon.mjs";

if (process.platform === "win32") await buildWindowsIcon(process.cwd());

if (process.platform === "darwin") {
  const source = resolve("web/assets/brand/formicand-icon.png");
  const renderer = resolve("scripts/render-desktop-icon.swift");
  const build = resolve("build");
  const master = join(build, "formicand-icon.png");
  const runtime = resolve("dist/src/desktop/formicand-icon.png");
  const icns = join(build, "formicand.icns");
  const marker = join(build, "formicand-icon-source.sha256");
  const hash = createHash("sha256")
    .update("formicand-icon-v1")
    .update(await readFile(source))
    .update(await readFile(renderer))
    .update(await readFile(new URL(import.meta.url)))
    .update(await readFile(new URL("./mac-icon.mjs", import.meta.url)))
    .digest("hex");
  // eslint-disable-next-line no-restricted-syntax -- 首次构建还没有 marker 文件，读不到时用空哈希强制重新渲染图标
  const previous = await readFile(marker, "utf8").catch(() => "");
  const outputsExist = await Promise.all([access(master), access(runtime), access(icns)]).then(
    () => true,
    () => false
  );
  if (previous !== hash || !outputsExist) {
    await mkdir(resolve("dist/src/desktop"), { recursive: true });
    await buildMacIcon({ source, master, icns, work: build });
    await copyFile(master, runtime);
    await writeFile(marker, hash);
  }
}
