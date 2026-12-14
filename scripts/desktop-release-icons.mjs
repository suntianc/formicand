import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { getPath7za } from "app-builder-lib/out/toolsets/7zip.js";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import { windowsIcon } from "./windows-icon.mjs";

// Read the default icon group, including the small sizes Explorer uses in lists.
async function checkWindowsIcon(file, expected) {
  const exe = NtExecutable.from(await readFile(file), { ignoreCert: true });
  const { entries } = NtExecutableResource.from(exe);
  const [group] = Resource.IconGroupEntry.fromEntries(entries);
  if (group?.icons.length !== expected.length)
    throw new Error(`${basename(file)}: missing or incomplete Windows brand icon`);
  for (const { data } of expected) {
    const item = group.icons.find(
      (i) => (i.width || 256) === data.width && (i.height || 256) === data.height
    );
    const entry = entries.find((e) => e.type === 3 && e.id === item?.iconID && e.lang === group.lang);
    // NSIS reserves space for an alternate icon. The group declares the actual frame size.
    const bytes = Buffer.from(data.bin);
    if (
      !entry ||
      item.dataSize !== bytes.length ||
      !Buffer.from(entry.bin).subarray(0, item.dataSize).equals(bytes)
    )
      throw new Error(`${basename(file)}: ${data.width}px Windows icon differs from the brand icon`);
  }
}

export function checkAppImageIcon(label, read, expected) {
  const path = "usr/share/icons/hicolor/1024x1024/apps/formicand.png";
  if (
    !/^Icon=formicand$/m.test(read("formicand.desktop").toString()) ||
    read(".DirIcon").toString() !== path ||
    read("formicand.png").toString() !== path ||
    !read(path).equals(expected)
  )
    throw new Error(`${label}: AppImage desktop icon differs from the brand icon`);
}

/** Inspect the final attachments on the release host without running the installers. */
export async function verifyInstallerIcons({ root, platform, installer, setups }) {
  const artwork = join(root, "web/assets/brand");
  const main = join(artwork, "formicand-icon.png");
  if (platform === "linux") {
    const sevenZip = await getPath7za();
    const read = (path) =>
      execFileSync(sevenZip, ["x", "-tSquashFS", "-so", installer, path], {
        maxBuffer: 8 * 1024 * 1024
      });
    checkAppImageIcon(basename(installer), read, await readFile(main));
    return;
  }
  const expected = Data.IconFile.from(await windowsIcon(main)).icons;
  await checkWindowsIcon(installer, expected);
  if (setups.length) {
    const [combined, queen] = setups;
    await checkWindowsIcon(combined, expected);
    await checkWindowsIcon(
      queen,
      Data.IconFile.from(await windowsIcon(join(artwork, "queen-icon.png"))).icons
    );
  }
}
