import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeWindowAssets } from "./agent-window-assets.mjs";
import { windowsIcon } from "./windows-icon.mjs";

// The personal Agent's native programs: the macOS keychain or Windows data
// protection for its secrets, and on macOS the menu bar icon with the pairing
// window; on Windows the tray icon with the same window in WebView2. Linux has
// none; it uses secret-tool or files and the terminal.
const directory = "dist/agent/native";

const exists = (path) =>
  access(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  );

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Rebuild only when the sources or the signing change. Without a team ID the
 * keychain trusts the exact code it saw, so the same sources must give the
 * same program: the compiler writes the output name into it, which therefore
 * never varies.
 */
async function buildOnce(output, inputs, build) {
  const digest = createHash("sha256");
  for (const input of inputs) digest.update(typeof input === "string" ? input : await readFile(input.file));
  const hash = digest.digest("hex");
  if ((await exists(output)) && (await readOptional(`${output}.sha256`)) === hash) return;
  const staging = join(directory, ".staging");
  const staged = join(staging, basename(output));
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    build(staged);
    await rename(staged, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await writeFile(`${output}.sha256`, hash);
}

/**
 * The WebView2 SDK, pinned by version and SHA-512 from nuget.org. Windows does
 * not carry it; its BSD license travels with the files (WebView2-LICENSE.txt).
 */
const WEBVIEW2 = {
  version: "1.0.4370.26",
  sha512: "6y+vmgBDP/1YeSZiQt9JRSj3w5ffdiL/uu/SwIQ3hSgyvqcnRGunhOvwGGG5WOrDp150G6MP8JjRG8AtW5FZ5w=="
};

async function webView2Sdk() {
  const cache = join(".tmp/webview2", WEBVIEW2.version);
  if (await exists(join(cache, "ready"))) return cache;
  const url = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${WEBVIEW2.version}/microsoft.web.webview2.${WEBVIEW2.version}.nupkg`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载 WebView2 SDK 失败：HTTP ${String(response.status)}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha512").update(archive).digest("base64");
  if (digest !== WEBVIEW2.sha512) throw new Error(`WebView2 SDK 校验不符：${digest}`);
  await rm(cache, { recursive: true, force: true });
  await mkdir(cache, { recursive: true });
  const file = join(cache, "package.zip");
  await writeFile(file, archive);
  // Windows 10 1803 and later carry bsdtar, which reads zip archives.
  execFileSync("tar", ["-xf", file, "-C", cache], { stdio: "inherit" });
  await writeFile(join(cache, "ready"), WEBVIEW2.sha512);
  return cache;
}

/**
 * A local code-signing certificate (FORMICAND_DEV_SIGNING_IDENTITY, default
 * "Formicand Local") keeps the keychain's trust across rebuilds; an ad hoc
 * signature makes the keychain ask again after every change.
 */
function macSigningIdentity() {
  const name = process.env.FORMICAND_DEV_SIGNING_IDENTITY || "Formicand Local";
  const identities = execFileSync("/usr/bin/security", ["find-identity", "-p", "codesigning"], {
    encoding: "utf8"
  });
  return identities.includes(`"${name}"`) ? name : "-";
}

if (process.platform === "darwin") {
  const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`;
  const signing = macSigningIdentity();
  // The keychain host and the menu bar program are separate so that window
  // changes never change the code the keychain trusts.
  for (const [name, source, identifier] of [
    ["formicand-agent-host", "agent/native/macos-host.swift", "io.github.suntianc.formicand.agent"],
    ["formicand-agent-menu", "agent/native/macos-menu.swift", "io.github.suntianc.formicand.agent.menu"]
  ])
    await buildOnce(join(directory, name), [target, signing, identifier, { file: source }], (output) => {
      execFileSync(
        "/usr/bin/xcrun",
        ["swiftc", "-target", target, "-parse-as-library", "-O", source, "-o", output],
        {
          stdio: "inherit"
        }
      );
      execFileSync("/usr/bin/codesign", ["--force", "--sign", signing, "--identifier", identifier, output], {
        stdio: "inherit"
      });
    });
  await copyFile("agent/native/macos-menu.svg", join(directory, "macos-menu.svg"));
} else if (process.platform === "win32") {
  const compiler = join(
    process.env.WINDIR ?? "C:\\Windows",
    "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"
  );
  // csc reads a leading or embedded "/" as the start of an option, so sources
  // are given with the Windows separator.
  const host = join("agent", "native", "windows-host.cs");
  await buildOnce(join(directory, "formicand-agent-host.exe"), [{ file: host }], (output) => {
    execFileSync(
      compiler,
      ["/nologo", "/target:exe", "/optimize+", `/out:${output}`, "/reference:System.Security.dll", host],
      { stdio: "inherit" }
    );
  });
  const sdk = await webView2Sdk();
  const loader = `runtimes/win-${process.arch === "arm64" ? "arm64" : "x64"}/native/WebView2Loader.dll`;
  for (const [from, to] of [
    ["lib/net462/Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.Core.dll"],
    ["lib/net462/Microsoft.Web.WebView2.WinForms.dll", "Microsoft.Web.WebView2.WinForms.dll"],
    [loader, "WebView2Loader.dll"],
    ["LICENSE.txt", "WebView2-LICENSE.txt"],
    ["NOTICE.txt", "WebView2-NOTICE.txt"]
  ])
    await copyFile(join(sdk, from), join(directory, to));
  const menu = join("agent", "native", "windows-menu.cs");
  // NotifyIcon and the Start menu shortcut both read the executable's icon.
  const icon = join("build", "queen.ico");
  await mkdir("build", { recursive: true });
  await writeFile(icon, await windowsIcon("web/assets/brand/queen-icon.png"));
  await buildOnce(
    join(directory, "formicand-agent-menu.exe"),
    [WEBVIEW2.version, { file: menu }, { file: icon }],
    (output) => {
      execFileSync(
        compiler,
        [
          "/nologo",
          "/target:winexe",
          "/optimize+",
          `/win32icon:${icon}`,
          `/out:${output}`,
          "/reference:System.Drawing.dll",
          "/reference:System.Windows.Forms.dll",
          "/reference:System.Web.Extensions.dll",
          `/reference:${join(sdk, "lib/net462/Microsoft.Web.WebView2.Core.dll")}`,
          `/reference:${join(sdk, "lib/net462/Microsoft.Web.WebView2.WinForms.dll")}`,
          menu
        ],
        { stdio: "inherit" }
      );
    }
  );
}

// The pairing window's page, served by the menu bar program.
await rm("dist/agent/window", { recursive: true, force: true });
await cp("agent/window", "dist/agent/window", { recursive: true });
await writeWindowAssets("dist/agent/window");
