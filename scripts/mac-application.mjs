import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import {
  macPackagingArguments,
  pinnedReleaseCertificate,
  signWithReleaseCertificate,
  verifyDeveloperIdApplication,
  verifyMacApplication
} from "./mac-signing.mjs";

const exec = promisify(execFile);

export async function buildMacApplication({ output, version, packaging, purpose = "install" }) {
  const testBuild = purpose === "test";
  const appPath = join(output, "mac-arm64/Formicand.app");
  console.log(
    {
      "developer-id": "Building the Developer ID app",
      "self-signed": "Building the app signed with the release certificate",
      adhoc: "Building the ad-hoc beta app"
    }[packaging.mode]
  );
  const { stdout } = await exec(
    process.execPath,
    [
      ...macPackagingArguments(process.cwd(), packaging.mode, { testBuild }),
      `--config.directories.output=${output}`
    ],
    {
      maxBuffer: 4 * 1024 * 1024,
      env: packaging.env
    }
  );
  if (packaging.mode === "self-signed")
    await signWithReleaseCertificate({
      appPath,
      identity: packaging.identity,
      keychain: packaging.keychain,
      entitlements: resolve("desktop/entitlements.mac.plist")
    });
  const signature = await verifyMacApplication({ appPath, version, mode: packaging.mode, testBuild });
  if (purpose === "release" && packaging.mode === "self-signed") {
    const pinned = await pinnedReleaseCertificate();
    if (!pinned || signature.parent.certificate !== pinned)
      throw new Error(
        "The Mac release must be signed by the certificate pinned in scripts/mac-release-certificate.json"
      );
  }
  if (packaging.mode === "developer-id") await verifyDeveloperIdApplication(appPath);
  console.log(
    stdout
      .split("\n")
      .filter((line) => !line.includes("duplicate dependency references"))
      .join("\n")
  );
  return { appPath, signature };
}
