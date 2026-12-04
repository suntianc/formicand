import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";

// A unique host registration and browser profile keep the tests out of installed user sessions.
export async function registerTestBrowserHost(root, vendor) {
  const ext = join(root, "extension"),
    source = resolve("scripts/browser-handoff");
  await cp(join(source, "extension"), ext, { recursive: true });
  const host = "com.formicand.fixture_" + randomUUID().replaceAll("-", "");
  const workerPath = join(ext, "worker.js");
  await writeFile(
    workerPath,
    (await readFile(workerPath, "utf8")).replace("com.formicand.browser_handoff", host)
  );
  const manifest = JSON.parse(await readFile(join(ext, "manifest.json"), "utf8"));
  const hash = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
  const id = Array.from(hash, (x) => String.fromCharCode(97 + parseInt(x, 16))).join("");
  const binary = join(root, "FixtureHost.exe");
  execFileSync(
    join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    [
      "/nologo",
      "/target:winexe",
      "/out:" + binary,
      "/reference:System.Web.Extensions.dll",
      join(source, "NativeHost.cs")
    ],
    { windowsHide: true }
  );
  const hostFile = join(root, "fixture-host.json");
  await writeFile(
    hostFile,
    JSON.stringify({
      name: host,
      description: "Temporary local fixture",
      path: binary,
      type: "stdio",
      allowed_origins: ["chrome-extension://" + id + "/"]
    })
  );
  const reg =
    "HKCU\\Software\\" +
    (vendor === "Edge" ? "Microsoft\\Edge" : "Google\\Chrome") +
    "\\NativeMessagingHosts\\" +
    host;
  const executablePath =
    vendor === "Edge"
      ? join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe")
      : join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe");
  execFileSync("reg.exe", ["add", reg, "/ve", "/t", "REG_SZ", "/d", hostFile, "/f"], {
    windowsHide: true
  });
  // Installed browsers use the Windows profile location to verify that --user-data-dir is
  // non-default before enabling the debugging pipe. All browser data goes to the test profile.
  const env = { ...process.env, USERPROFILE: userInfo().homedir };
  return {
    ext,
    id,
    manifest,
    executablePath,
    env,
    unregister: () => execFileSync("reg.exe", ["delete", reg, "/f"], { windowsHide: true })
  };
}
