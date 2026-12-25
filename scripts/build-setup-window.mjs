import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ImageMagick,
  initializeImageMagick,
  MagickFormat,
  MagickReadSettings
} from "@imagemagick/magick-wasm";
import subsetFont from "subset-font";
import { windowsIcon } from "./windows-icon.mjs";

const brand = "web/assets/brand";
// The window draws a ring at 236 units, so this stays sharp up to 270% scaling.
const RING_PIXELS = 640;
const ICON_PIXELS = 256;
const source = "scripts/windows-setup/window.cs";

/** What window.cs opens by name, and the file each is made from. Exported for its test. */
export const windowResources = {
  "window.xaml": { file: "scripts/windows-setup/window.xaml" },
  "formicand.png": { file: `${brand}/overview.webp`, pixels: RING_PIXELS },
  "queen.png": { file: `${brand}/queen-welcome.webp`, pixels: RING_PIXELS },
  "formicand-icon.png": { file: `${brand}/formicand-icon.png`, pixels: ICON_PIXELS },
  "queen-icon.png": { file: `${brand}/queen-icon.png`, pixels: ICON_PIXELS },
  // The interface's own faces, Chinese after Latin as in web/assets/fonts.css.
  ...Object.fromEntries(
    ["FormicandSans", "FormicandUISC"].flatMap((face) =>
      ["Regular", "SemiBold"].map((weight) => [
        `${face}-${weight}.ttf`,
        { file: `web/assets/fonts/${face}-${weight}.woff2`, font: true }
      ])
    )
  )
};

/** WPF reads PNG on every Windows; WebP needs a codec from the Store. */
function png(bytes, file, pixels) {
  const format = file.endsWith(".webp") ? MagickFormat.WebP : MagickFormat.Png;
  return ImageMagick.read(bytes, new MagickReadSettings({ format }), (image) => {
    image.resize(pixels, pixels);
    image.strip();
    return image.write(MagickFormat.Png32, (data) => Buffer.from(data));
  });
}

/** WPF reads TrueType, not WOFF2. Only the characters that the window's source can show stay in the font. */
async function trueType(root, bytes) {
  const ascii = String.fromCharCode(...Array.from({ length: 95 }, (_, index) => 32 + index));
  const text = ascii + (await readFile(resolve(root, source), "utf8"));
  // Its copyright and license travel in the names 0, 13 and 14; WPF finds it by the others.
  return subsetFont(bytes, text, {
    targetFormat: "truetype",
    preserveNameIds: [0, 1, 2, 4, 6, 13, 14, 16, 17]
  });
}

/** Writes the files that go into the program and returns the compiler's arguments for them. */
export async function writeWindowResources(root, output) {
  await initializeImageMagick(
    await readFile(new URL(import.meta.resolve("@imagemagick/magick-wasm/magick.wasm")))
  );
  await mkdir(output, { recursive: true });
  const icon = join(output, "setup.ico");
  await writeFile(icon, await windowsIcon(resolve(root, brand, "formicand-icon.png")));
  const resources = [];
  for (const [name, { file, pixels, font }] of Object.entries(windowResources)) {
    const bytes = await readFile(resolve(root, file));
    const path = join(output, name);
    await writeFile(path, pixels ? png(bytes, file, pixels) : font ? await trueType(root, bytes) : bytes);
    resources.push(`/resource:${path},${name}`);
  }
  return [`/win32icon:${icon}`, ...resources];
}

/**
 * Compiles the window of the Windows setup programs with the compiler that
 * comes with Windows, and returns its path. Formicand's own installer takes
 * it from there (scripts/windows-browser-handoff.nsh).
 */
export async function buildSetupWindow(root = process.cwd()) {
  const framework = join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET\\Framework64\\v4.0.30319");
  const output = resolve(root, "build/formicand-setup-window.exe");
  const resources = await writeWindowResources(root, resolve(root, "build/setup-window"));
  execFileSync(
    join(framework, "csc.exe"),
    [
      "/nologo",
      "/target:winexe",
      "/optimize+",
      `/out:${output}`,
      `/win32manifest:${resolve(root, "scripts/windows-setup/window.manifest")}`,
      ...resources,
      `/lib:${framework},${join(framework, "WPF")}`,
      ...["System.Xaml", "WindowsBase", "PresentationCore", "PresentationFramework"].map(
        (name) => `/reference:${name}.dll`
      ),
      resolve(root, source)
    ],
    { stdio: "inherit" }
  );
  return output;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  if (process.platform === "win32") await buildSetupWindow();
