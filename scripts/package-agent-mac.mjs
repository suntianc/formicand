import { execFile } from "node:child_process";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildMacIcon } from "./mac-icon.mjs";
import { macPackagingEnvironment, signWithReleaseCertificate } from "./mac-signing.mjs";
import { stageAgent } from "./stage-agent.mjs";

const exec = promisify(execFile);

/** The App's bundle ID; the window blocklist keeps the brain off everything under Formicand's prefix. */
export const AGENT_BUNDLE_ID = "io.github.suntianc.formicand.agent";
/**
 * The personal Agent's App on the Mac is named 蚁后 (Formicand Queen). The
 * bundle ID, the program inside, the formicand-agent command and the data home
 * keep their names, so its permissions, keychain items and pairings stay.
 */
export const AGENT_APP_NAME = "Formicand Queen";
const AGENT_EXECUTABLE = "Formicand Agent";
/** What Finder, Launchpad and the menu bar show, by the system's language. */
const LOCALIZED_NAMES = { "zh-Hans": "蚁后", "zh-Hant": "蟻后", en: AGENT_APP_NAME };

const escapeXml = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Info.plist of a menu bar App (no Dock icon) that opens at login through SMAppService (macOS 13+). */
export function agentInfoPlist(version) {
  const entries = {
    CFBundleDevelopmentRegion: "zh_CN",
    CFBundleDisplayName: AGENT_APP_NAME,
    CFBundleExecutable: AGENT_EXECUTABLE,
    CFBundleIconFile: "formicand-agent.icns",
    CFBundleIdentifier: AGENT_BUNDLE_ID,
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: AGENT_APP_NAME,
    CFBundlePackageType: "APPL",
    // Finder shows the full version; the numeric one must be dot-separated integers.
    CFBundleShortVersionString: version.replace(/-.*$/, ""),
    CFBundleVersion: version,
    LSApplicationCategoryType: "public.app-category.productivity",
    LSMinimumSystemVersion: "13.0"
  };
  const lines = Object.entries(entries).map(
    ([key, value]) => `  <key>${key}</key>\n  <string>${escapeXml(value)}</string>`
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${lines.join("\n")}
  <key>LSHasLocalizedDisplayName</key>
  <true/>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

/** InfoPlist.strings for one language: the App's name there. */
export function agentInfoPlistStrings(name) {
  const quoted = JSON.stringify(name);
  return `CFBundleDisplayName = ${quoted};\nCFBundleName = ${quoted};\n`;
}

/**
 * Builds .tmp/release/mac-arm64/Formicand Queen.app from the current build:
 * the menu bar program as its main executable, Node and the service under
 * Resources, signed inside out the same way as Formicand's App (ad hoc, the
 * fixed release certificate, or a Developer ID).
 */
export async function packageAgentMac(root = process.cwd()) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error(`${AGENT_APP_NAME}.app 目前只能在 Apple 芯片的 Mac 上打包`);
  const stage = await stageAgent({ output: resolve(root, ".tmp/agent-stage/darwin-arm64"), root });
  const appPath = resolve(root, `.tmp/release/mac-arm64/${AGENT_APP_NAME}.app`);
  const contents = join(appPath, "Contents");
  await rm(appPath, { recursive: true, force: true });
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await cp(
    join(stage.app, "dist/agent/native/formicand-agent-menu"),
    join(contents, "MacOS", AGENT_EXECUTABLE)
  );
  // The menu program runs as the App's executable; the copy beside the service is not needed.
  await rm(join(stage.app, "dist/agent/native/formicand-agent-menu"));
  await cp(stage.app, join(contents, "Resources/app"), { recursive: true, verbatimSymlinks: true });
  await cp(join(stage.app, "..", "node"), join(contents, "Resources/node"), { recursive: true });
  const icons = resolve(root, ".tmp/agent-icon");
  await mkdir(icons, { recursive: true });
  await buildMacIcon({
    source: resolve(root, "web/assets/brand/queen-icon.png"),
    master: join(icons, "queen-icon.png"),
    icns: join(contents, "Resources/formicand-agent.icns"),
    work: icons
  });
  await writeFile(join(contents, "Info.plist"), agentInfoPlist(stage.version));
  for (const [language, name] of Object.entries(LOCALIZED_NAMES)) {
    await mkdir(join(contents, "Resources", `${language}.lproj`), { recursive: true });
    await writeFile(
      join(contents, "Resources", `${language}.lproj`, "InfoPlist.strings"),
      agentInfoPlistStrings(name)
    );
  }
  await writeFile(join(contents, "PkgInfo"), "APPL????");

  const packaging = macPackagingEnvironment();
  const entitlements = resolve(root, "desktop/entitlements.mac.plist");
  if (packaging.mode === "developer-id")
    // Notarizing the Agent App with the desktop App is still to come; a Developer ID build signs it here.
    await signWithReleaseCertificate({
      appPath,
      identity: packaging.env.CSC_NAME,
      entitlements,
      sign: async (options) =>
        (await import("@electron/osx-sign")).signAsync({
          ...options,
          optionsForFile: () => ({ entitlements, hardenedRuntime: true })
        })
    });
  else if (packaging.mode === "self-signed")
    await signWithReleaseCertificate({
      appPath,
      identity: packaging.identity,
      keychain: packaging.keychain,
      entitlements
    });
  else await signAdHoc(appPath, entitlements);
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  return { appPath, version: stage.version, mode: packaging.mode };
}

/** Ad hoc: every Mach-O inside first, then the App, with the hardened runtime Node's JIT needs. */
async function signAdHoc(appPath, entitlements) {
  const { stdout } = await exec("/usr/bin/find", [appPath, "-type", "f", "-perm", "+111"], {
    maxBuffer: 16 * 1024 * 1024
  });
  const candidates = stdout.split("\n").filter(Boolean);
  const { stdout: nodes } = await exec("/usr/bin/find", [appPath, "-type", "f", "-name", "*.node"], {
    maxBuffer: 16 * 1024 * 1024
  });
  for (const file of [...candidates, ...nodes.split("\n").filter(Boolean)]) {
    if (file.endsWith(`/Contents/MacOS/${AGENT_EXECUTABLE}`)) continue;
    const { stdout: kind } = await exec("/usr/bin/file", ["-b", file]);
    if (!kind.includes("Mach-O")) continue;
    await exec("/usr/bin/codesign", [
      "--force",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      entitlements,
      file
    ]);
  }
  await exec("/usr/bin/codesign", [
    "--force",
    "--sign",
    "-",
    "--options",
    "runtime",
    "--entitlements",
    entitlements,
    appPath
  ]);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const built = await packageAgentMac();
  console.log(`${AGENT_APP_NAME} ${built.version}（${built.mode}）：${built.appPath}`);
}
