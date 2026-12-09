import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Formicand's browser extension reaches receivers on this Mac through one
 * stdio host that Chrome starts by name. Formicand's desktop App registers it
 * each time it starts; the personal Agent registers it only when nobody has,
 * or when the program it names is gone (Formicand was removed), so both
 * Apps share one host and the receivers folder it serves.
 */
export const HOST_NAME = "com.formicand.browser_handoff";
export const EXTENSION_ORIGINS = [
  "chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/",
  "chrome-extension://ehfbjpbijognohneppdfbplkcmceimif/"
];
const BRANDS = ["Google/Chrome", "Chromium", "Microsoft Edge"];

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** The quoted paths the launcher starts: its runtime and worker. */
function launcherTargets(text: string): string[] {
  const line = text.split("\n").find((entry) => entry.startsWith("exec "));
  if (!line) return [];
  return [...line.matchAll(/'((?:[^']|'\\'')*)'/g)].map(([, path]) => path.replaceAll("'\\''", "'"));
}

async function present(path: string) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function publish(file: string, text: string, mode: number) {
  if ((await readOptional(file)) === text) return;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, text, { mode, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Registers the host for this service's own Node unless a working one is in
 * place. Returns whether it wrote anything. `home` is the user's home folder.
 */
export async function ensureBrowserHost(
  home: string,
  runtime = process.execPath,
  worker = fileURLToPath(new URL("../src/kit/browser/browser-handoff-host.js", import.meta.url))
): Promise<boolean> {
  const support = join(home, "Library", "Application Support");
  const root = join(support, "Formicand", "BrowserHandoff");
  const launcher = join(root, "browser-host");
  const manifests = BRANDS.map((brand) => join(support, brand, "NativeMessagingHosts", `${HOST_NAME}.json`));
  const current = await readOptional(launcher);
  const targets = current === undefined ? [] : launcherTargets(current);
  const working =
    targets.length >= 2 &&
    (await present(targets[0] ?? "")) &&
    (await present(targets[1] ?? "")) &&
    (await Promise.all(manifests.map(present))).every(Boolean);
  if (working) return false;
  await publish(
    launcher,
    ["#!/bin/sh", `exec ${[runtime, worker, join(root, "receivers")].map(quote).join(" ")} "$@"`, ""].join(
      "\n"
    ),
    0o700
  );
  const manifest =
    JSON.stringify(
      {
        name: HOST_NAME,
        description: "Formicand browser tab handoff",
        path: launcher,
        type: "stdio",
        allowed_origins: EXTENSION_ORIGINS
      },
      null,
      2
    ) + "\n";
  for (const file of manifests) await publish(file, manifest, 0o600);
  return true;
}
