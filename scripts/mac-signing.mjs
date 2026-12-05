import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

const execute = promisify(execFile);

const modes = ["adhoc", "self-signed", "developer-id"];

/**
 * The SHA-1 of the one release certificate. Installed Apps accept only updates signed by the certificate
 * they were signed with, so a release under any other certificate would strand every installed App.
 */
export async function pinnedReleaseCertificate(root = process.cwd()) {
  const { sha1 } = JSON.parse(await readFile(join(root, "scripts/mac-release-certificate.json"), "utf8"));
  if (sha1 === null) return undefined;
  if (typeof sha1 !== "string" || !/^[a-f0-9]{40}$/.test(sha1))
    throw new Error("scripts/mac-release-certificate.json must hold a lowercase SHA-1 or null");
  return sha1;
}

/**
 * A certificate import/notary upload requires an explicitly selected signing name. Without one,
 * FORMICAND_MAC_SIGNING_IDENTITY names a fixed release certificate that re-signs the ad-hoc build.
 */
export function macPackagingEnvironment(source = process.env) {
  const env = { ...source };
  const developerId = Boolean(source.CSC_NAME?.trim());
  const identity = developerId ? undefined : source.FORMICAND_MAC_SIGNING_IDENTITY?.trim();
  if (!developerId) {
    for (const name of Object.keys(env)) if (/^(?:CSC_|APPLE_)/.test(name)) delete env[name];
    env.CSC_NAME = "";
    env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  }
  const mode = developerId ? "developer-id" : identity ? "self-signed" : "adhoc";
  const keychain = source.FORMICAND_MAC_SIGNING_KEYCHAIN?.trim();
  return { env, mode, ...(identity ? { identity, ...(keychain ? { keychain } : {}) } : {}) };
}

/**
 * electron-builder only signs with trusted identities, so the release certificate re-signs its ad-hoc
 * build inside out. The designated requirement then names this certificate instead of one build's code
 * hash, which keeps macOS permissions and lets the installed App accept the next version in place.
 */
export async function signWithReleaseCertificate({ appPath, identity, keychain, entitlements, sign }) {
  // Loaded only to sign: the release draft check imports this module before dependencies are installed.
  const signApp = sign ?? (await import("@electron/osx-sign")).signAsync;
  await signApp({
    app: appPath,
    identity,
    identityValidation: false,
    ...(keychain ? { keychain } : {}),
    platform: "darwin",
    type: "distribution",
    strictVerify: true,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    // A self-signed certificate has no Apple timestamp to anchor.
    optionsForFile: () => ({ entitlements, hardenedRuntime: true, timestamp: "none" })
  });
}

export function macPackagingArguments(root, mode) {
  if (!modes.includes(mode)) throw new Error("Unknown Mac signing mode");
  return [
    join(root, "node_modules/electron-builder/cli.js"),
    "--config",
    "electron-builder.config.cjs",
    "--mac",
    "--arm64",
    "--dir",
    "--publish",
    "never",
    ...(mode === "developer-id" ? [] : ["--config.mac.identity=-", "--config.mac.notarize=false"])
  ];
}

const outputOf = (result) => `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
const property = (output, name) => output.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];
function hasAudioInput(output) {
  return (
    /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\s*\/>/.test(output) ||
    /\[Key\] com\.apple\.security\.device\.audio-input\s+\[Value\]\s+\[Bool\] true/.test(output)
  );
}

/** Inspect the actual packaged signatures, never infer them from environment settings. */
export async function verifyMacApplication({ appPath, version, mode, commandRunner = execute }) {
  if (!modes.includes(mode)) throw new Error("Unknown Mac signing mode");
  await commandRunner("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  const inspect = async (target, identifier) => {
    const display = outputOf(await commandRunner("/usr/bin/codesign", ["--display", "--verbose=4", target]));
    if (property(display, "Identifier") !== identifier)
      throw new Error(`Mac signature identifier does not match ${identifier}`);
    let certificate;
    if (/^Authority=/m.test(display) && !/^Authority=(?:Developer ID|Apple)/m.test(display)) {
      const requirements = outputOf(
        await commandRunner("/usr/bin/codesign", ["--display", "--requirements", "-", target])
      );
      certificate = /^designated => .*\bcertificate leaf = H"([a-f0-9]{40})"/m.exec(requirements)?.[1];
    }
    const actualMode = /^Authority=Developer ID Application:/m.test(display)
      ? "developer-id"
      : /^Signature=adhoc$/m.test(display)
        ? "adhoc"
        : certificate
          ? "self-signed"
          : "unsupported";
    if (actualMode !== mode) throw new Error(`Mac signature must use ${mode}`);
    if (!/^CodeDirectory.*\bruntime\b/m.test(display))
      throw new Error("Mac signature must enable Hardened Runtime");
    const entitlements = outputOf(
      await commandRunner("/usr/bin/codesign", ["--display", "--entitlements", "-", target])
    );
    if (hasAudioInput(entitlements))
      throw new Error("Mac signature unexpectedly enables audio-input entitlement");
    const cdHash = property(display, "CDHash");
    if (!cdHash || !/^[a-f0-9]{40,64}$/.test(cdHash)) throw new Error("Mac signature has no valid CDHash");
    return {
      identifier,
      mode: actualMode,
      cdHash,
      ...(certificate ? { certificate } : {}),
      teamIdentifier: property(display, "TeamIdentifier") || null,
      hardenedRuntime: true,
      audioInput: false
    };
  };
  const parent = await inspect(appPath, "io.github.suntianc.formicand");
  if (mode === "developer-id" && (!parent.teamIdentifier || parent.teamIdentifier === "not set"))
    throw new Error("Mac App must have a Developer ID team");
  const info = JSON.parse(
    (
      await commandRunner("/usr/bin/plutil", [
        "-convert",
        "json",
        "-o",
        "-",
        join(appPath, "Contents/Info.plist")
      ])
    ).stdout
  );
  const packaged = JSON.parse(await readFile(join(appPath, "Contents/Resources/app/package.json"), "utf8"));
  if (
    info.CFBundleIdentifier !== parent.identifier ||
    info.CFBundleShortVersionString !== version ||
    packaged.version !== version
  )
    throw new Error("Mac package, Info.plist and release versions/identity disagree");
  if (info.LSMinimumSystemVersion !== "14.0") throw new Error("Mac beta requires minimum macOS 14.0");
  if ("NSMicrophoneUsageDescription" in info || "NSSpeechRecognitionUsageDescription" in info)
    throw new Error("Mac App unexpectedly declares microphone or speech recognition privacy descriptions");
  return {
    version,
    mode,
    developerId: mode === "developer-id",
    notarized: mode === "developer-id" ? null : false,
    strictVerified: true,
    minimumSystemVersion: info.LSMinimumSystemVersion,
    bundleVersion: info.CFBundleVersion,
    parent
  };
}

export async function verifyDeveloperIdApplication(appPath, commandRunner = execute) {
  try {
    await commandRunner("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
    const result = await commandRunner("/usr/bin/codesign", ["--display", "--verbose=4", appPath]);
    if (!/^Authority=Developer ID Application:/m.test(`${result.stdout ?? ""}\n${result.stderr ?? ""}`))
      throw new Error("Developer ID Application certificate required");
  } catch {
    throw new Error("Developer ID signing requires a valid Developer ID Application signature");
  }
}
