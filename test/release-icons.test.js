import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import { checkAppImageIcon, verifyInstallerIcons } from "../scripts/desktop-release-icons.mjs";
import { checkMacBundleIcon } from "../scripts/mac-release-icons.mjs";
import { windowsIcon } from "../scripts/windows-icon.mjs";

test(
  "a Mac icon must be bound to the right bundle and match every byte",
  {
    skip: process.platform !== "darwin" && "uses macOS plutil"
  },
  async () => {
    const app = { id: "io.github.suntianc.formicand", file: "icon.icns" };
    const icon = await readFile("build/formicand.icns");
    const expected = { icnsSha256: createHash("sha256").update(icon).digest("hex") };
    const check = (overrides, bytes = icon) => {
      const files = {
        "Info.plist": JSON.stringify({
          CFBundleIdentifier: app.id,
          CFBundleIconFile: app.file,
          ...overrides
        }),
        "Resources/icon.icns": bytes
      };
      return checkMacBundleIcon("Formicand.app", (name) => files[name], app, expected);
    };
    await check({});
    await assert.rejects(check({ CFBundleIdentifier: app.id + ".test" }), /Info.plist/);
    await assert.rejects(check({ CFBundleIconFile: "stale.icns" }), /Info.plist/);
    await assert.rejects(check({}, icon.subarray(0, -1)), /differs from the brand icon/);
  }
);

// Build real PE resource tables, including the unused space in an NSIS icon slot.
async function installerFixture(file, brand, corruptSmallFrame = false) {
  const { icons } = Data.IconFile.from(await windowsIcon(`web/assets/brand/${brand}-icon.png`));
  const exe = NtExecutable.createEmpty();
  const res = NtExecutableResource.from(exe);
  Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    103,
    1033,
    icons.map((icon) => icon.data)
  );
  const [group] = Resource.IconGroupEntry.fromEntries(res.entries);
  const small = group.icons.find((icon) => icon.width === 16);
  const entry = res.entries.find((item) => item.type === 3 && item.id === small.iconID);
  const slot = new Uint8Array(small.dataSize + 32);
  slot.set(new Uint8Array(entry.bin));
  if (corruptSmallFrame) slot[small.dataSize - 1] ^= 1;
  entry.bin = slot.buffer;
  res.outputResource(exe);
  await writeFile(file, Buffer.from(exe.generate()));
}

test("Windows checks each installer against its own brand, including the small list icon", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "formicand-test-icons-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const installer = join(dir, "Formicand.exe");
  const combined = join(dir, "combined.exe");
  const queen = join(dir, "Queen.exe");
  await installerFixture(installer, "formicand");
  await installerFixture(combined, "formicand");
  await installerFixture(queen, "queen");
  const verify = (setups) =>
    verifyInstallerIcons({ root: process.cwd(), platform: "win32", installer, setups });
  await verify([]);
  await verify([combined, queen]);
  await assert.rejects(verify([combined, installer]), /Formicand.exe.*brand icon/);
  await assert.rejects(verify([queen, combined]), /Queen.exe.*brand icon/);
  await installerFixture(combined, "formicand", true);
  await assert.rejects(verify([combined, queen]), /combined.exe.*16px/);
});

test("AppImage validates the launcher, both links and the artwork they point to", () => {
  const png = Buffer.from("current icon");
  const path = "usr/share/icons/hicolor/1024x1024/apps/formicand.png";
  const files = {
    "formicand.desktop": "[Desktop Entry]\nIcon=formicand\nType=Application\n",
    ".DirIcon": path,
    "formicand.png": path,
    [path]: png
  };
  const verify = () => checkAppImageIcon("Formicand.AppImage", (name) => Buffer.from(files[name]), png);
  verify();
  for (const [name, original] of Object.entries(files)) {
    files[name] = "old icon";
    assert.throws(verify, /AppImage desktop icon/);
    files[name] = original;
  }
});
