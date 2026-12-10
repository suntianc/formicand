import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, cp, symlink, rm, readFile, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { releaseMetadata, validateRelease, releaseRepository } from "./release-metadata.mjs";
import { AGENT_APP_NAME, packageAgentMac } from "./package-agent-mac.mjs";
import {
  macPackagingArguments,
  macPackagingEnvironment,
  pinnedReleaseCertificate,
  signWithReleaseCertificate,
  verifyDeveloperIdApplication,
  verifyMacApplication
} from "./mac-signing.mjs";

if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Mac packaging currently requires an Apple Silicon Mac");
const exec = promisify(execFile);
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const { version } = pkg;
const tag = process.env.RELEASE_TAG ?? `v${version}`;
releaseMetadata(version, lock.version, tag);
if (lock.packages?.[""]?.version !== version)
  throw new Error("package-lock.json root version differs from package.json");
const source = process.env.RELEASE_TAG ? await validateRelease(process.cwd(), tag) : undefined;
const packaging = macPackagingEnvironment();
// An ad-hoc release would sign under a different identity and stop every installed App from updating in place.
if (source && packaging.mode === "adhoc")
  throw new Error(
    "Release Mac packages need the fixed release certificate (FORMICAND_MAC_SIGNING_IDENTITY) or a Developer ID (CSC_NAME)"
  );
const signingConfigured = packaging.mode === "developer-id";
const appPath = resolve(".tmp/release/mac-arm64/Formicand.app");
const signingReport = resolve(`release/Formicand-${version}-mac-arm64.signing.json`);
await rm(signingReport, { force: true });
console.log(
  {
    "developer-id": "Building the Developer ID app",
    "self-signed": "Building the app signed with the release certificate",
    adhoc: "Building the ad-hoc beta app"
  }[packaging.mode]
);
const { stdout } = await exec(process.execPath, macPackagingArguments(process.cwd(), packaging.mode), {
  maxBuffer: 4 * 1024 * 1024,
  env: packaging.env
});
if (packaging.mode === "self-signed")
  await signWithReleaseCertificate({
    appPath,
    identity: packaging.identity,
    keychain: packaging.keychain,
    entitlements: resolve("desktop/entitlements.mac.plist")
  });
const signature = await verifyMacApplication({ appPath, version, mode: packaging.mode });
if (source && packaging.mode === "self-signed") {
  const pinned = await pinnedReleaseCertificate();
  if (!pinned || signature.parent.certificate !== pinned)
    throw new Error(
      "The Mac release must be signed by the certificate pinned in scripts/mac-release-certificate.json"
    );
}
if (signingConfigured) await verifyDeveloperIdApplication(appPath);
await mkdir(resolve("release"), { recursive: true });
await writeFile(signingReport, `${JSON.stringify(signature, null, 2)}\n`);
console.log(
  stdout
    .split("\n")
    .filter((line) => !line.includes("duplicate dependency references"))
    .join("\n")
);
async function sha256Of(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
// Installed Apps update from this archive; ditto keeps the bundle's symlinks and signature intact.
const archive = resolve(`release/Formicand-${version}-mac-arm64.zip`);
await rm(archive, { force: true });
await exec("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, archive]);
const update = {
  name: archive.split("/").at(-1),
  size: (await stat(archive)).size,
  sha256: await sha256Of(archive)
};
await writeFile(`${archive}.sha256`, `${update.sha256}  ${update.name}\n`);
// One DMG carries both Apps; the owner drags whichever they want to Applications.
console.log(`Building ${AGENT_APP_NAME}.app`);
const agent = await packageAgentMac();
// An installed personal Agent App updates from this archive, checked the same way as Formicand's.
const agentArchive = resolve(`release/formicand-agent-${version}-mac-arm64.zip`);
await rm(agentArchive, { force: true });
await exec("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", agent.appPath, agentArchive]);
const agentUpdate = {
  name: agentArchive.split("/").at(-1),
  size: (await stat(agentArchive)).size,
  sha256: await sha256Of(agentArchive)
};
await writeFile(`${agentArchive}.sha256`, `${agentUpdate.sha256}  ${agentUpdate.name}\n`);
const staging = await mkdtemp(join(tmpdir(), "formicand-dmg-staging-"));
const output = resolve(`release/Formicand-${version}-mac-arm64.dmg`);
await mkdir(resolve("release"), { recursive: true });
try {
  // Preserve framework symlinks when relocating a native app bundle.
  await cp(appPath, join(staging, "Formicand.app"), {
    recursive: true,
    verbatimSymlinks: true
  });
  await cp(agent.appPath, join(staging, `${AGENT_APP_NAME}.app`), {
    recursive: true,
    verbatimSymlinks: true
  });
  await symlink("/Applications", join(staging, "Applications"));
  console.log("Creating and verifying DMG with macOS hdiutil");
  await exec(
    "/usr/bin/hdiutil",
    [
      "create",
      "-volname",
      signingConfigured ? "Formicand" : "Formicand Beta",
      "-srcfolder",
      staging,
      "-format",
      "UDZO",
      "-fs",
      "HFS+",
      "-ov",
      output
    ],
    { maxBuffer: 1024 * 1024 }
  );
  await exec("/usr/bin/hdiutil", ["verify", output]);
  const sha256 = await sha256Of(output);
  const name = output.split("/").at(-1);
  await writeFile(`${output}.sha256`, `${sha256}  ${name}\n`);
  if (source) {
    const current = await validateRelease(process.cwd(), tag);
    if (current.commit !== source.commit) throw new Error("Release source changed during packaging");
    await writeFile(
      `${output}.build.json`,
      JSON.stringify(
        {
          tag,
          version,
          commit: source.commit,
          repository: releaseRepository(pkg.repository),
          name,
          sha256,
          update,
          agentUpdate
        },
        null,
        2
      ) + "\n"
    );
  } else await rm(`${output}.build.json`, { force: true });
  console.log(`Mac package ready: ${output}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
