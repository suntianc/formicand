import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildMacIcon } from "./mac-icon.mjs";
import { macPackageIdentity } from "./mac-package-identity.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const artwork = (root, brand) => join(root, "web/assets/brand", brand + "-icon.png");

// Regenerate all resolutions outside the build cache. A matching cache marker
// alone cannot establish what Finder will read from a distributed bundle.
async function referenceIcon(root, work, brand) {
  const source = artwork(root, brand);
  const icns = join(work, brand + ".icns");
  const sourceSha256 = sha256(await readFile(source));
  await buildMacIcon({ source, work, icns, master: join(work, brand + ".png") });
  return { sourceSha256, icnsSha256: sha256(await readFile(icns)) };
}

export async function checkMacBundleIcon(label, read, { id, file }, expected) {
  const plist = await read("Info.plist");
  const info = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { input: plist, encoding: "utf8" })
  );
  if (info.CFBundleIdentifier !== id || info.CFBundleIconFile !== file)
    throw new Error(`${label}: expected ${id} to use ${file} in Info.plist`);
  if (sha256(await read("Resources/" + file)) !== expected.icnsSha256)
    throw new Error(`${label}: ${file} differs from the brand icon freshly rendered from source`);
}

/** Check the install image and the two independent updater payloads before issuing the build receipt. */
export async function verifyMacReleaseIcons({ root = process.cwd(), dmg, archive, agentArchive, testBuild }) {
  const identity = macPackageIdentity({ testBuild });
  const names = macPackageIdentity();
  const apps = [
    {
      brand: "formicand",
      id: identity.appId,
      name: identity.appName,
      zip: archive,
      zipName: names.appName,
      file: "icon.icns"
    },
    {
      brand: "queen",
      id: identity.agentId,
      name: identity.agentName,
      zip: agentArchive,
      zipName: names.agentName,
      file: "formicand-agent.icns"
    }
  ];
  const work = await mkdtemp(join(tmpdir(), "formicand-release-icons-"));
  const volume = join(work, "image");
  let mounted = false;
  try {
    const icons = {};
    for (const app of apps) {
      icons[app.brand] = await referenceIcon(root, work, app.brand);
      const read = (path) =>
        execFileSync("/usr/bin/unzip", ["-p", app.zip, app.zipName + ".app/Contents/" + path], {
          maxBuffer: 8 * 1024 * 1024
        });
      await checkMacBundleIcon(basename(app.zip), read, app, icons[app.brand]);
    }
    await checkMacIconReceipt(root, icons);
    await mkdir(volume);
    execFileSync("/usr/bin/hdiutil", [
      "attach",
      "-readonly",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      volume,
      dmg
    ]);
    mounted = true;
    for (const app of apps) {
      const bundle = app.name + ".app";
      const read = (path) => readFile(join(volume, bundle, "Contents", path));
      await checkMacBundleIcon(basename(dmg) + "/" + bundle, read, app, icons[app.brand]);
    }
    return icons;
  } finally {
    if (mounted) execFileSync("/usr/bin/hdiutil", ["detach", volume]);
    await rm(work, { recursive: true, force: true });
  }
}

/** Recheck the receipt against the clean tag when preparing notes and again before upload. */
export async function checkMacIconReceipt(root, icons) {
  for (const brand of ["formicand", "queen"]) {
    const entry = icons?.[brand];
    if (
      typeof entry?.icnsSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.icnsSha256) ||
      entry.sourceSha256 !== sha256(await readFile(artwork(root, brand)))
    )
      throw new Error(`Missing or stale ${brand} brand icon evidence. Rebuild the Mac packages.`);
  }
  if (icons.formicand.icnsSha256 === icons.queen.icnsSha256)
    throw new Error("Formicand and Queen must have distinct brand icons");
}
