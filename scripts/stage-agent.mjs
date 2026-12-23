import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stageApp } from "./stage-app.mjs";

/**
 * The personal Agent's runtime for one installed copy: the compiled service,
 * the capability packages and the native helpers of the target platform.
 * Every installer (the Mac App, the Windows component, the archives of the
 * install command) lays it out the same way.
 */

/** The npm packages the service and its brain import; everything they depend on comes along. */
export const AGENT_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@hyzyla/pdfium",
  "@imagemagick/magick-wasm",
  "@modelcontextprotocol/sdk",
  "defuddle",
  "ignore",
  "minimatch",
  "office-oxide-wasm",
  "rtf-to-text",
  "saxes",
  "tar",
  "yauzl",
  "linkedom",
  "pngjs",
  "playwright-core",
  "turndown",
  "typebox",
  "undici",
  "uqr",
  "zod"
];

/** Compiled folders and source files the service reads at run time. */
const APP_FILES = [
  "dist/agent",
  "dist/src/kit",
  "scripts/read-attachment.py",
  "agent/brain/system-prompt.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md"
];

/** The window helpers the service starts, per platform; Linux uses computer-use-linux from PATH. */
const NATIVE_FILES = {
  darwin: ["dist/src/gui/formicand-computer-use", "dist/src/gui/formicand-computer-use-cua/cua-driver"],
  win32: [
    "dist/src/gui/formicand-computer-use.exe",
    "dist/src/gui/formicand-computer-use-cua/cua-driver.exe",
    "dist/src/gui/formicand-computer-use-cua/cua-driver-uia.exe"
  ],
  linux: []
};

/** Files placed elsewhere in the app folder, per platform: Windows registers the extension's host from these. */
const PLACED_FILES = {
  darwin: [],
  win32: [{ from: "scripts/browser-handoff", to: "browser-handoff" }],
  linux: []
};

/**
 * Lays out `<output>/node` and `<output>/app` for this machine's platform. What
 * the install command installs has no window: it neither works in others nor
 * keeps secrets with the signed host, so it goes without the native helpers.
 */
export function stageAgent({
  output,
  platform = process.platform,
  arch = process.arch,
  root,
  windowless = false
}) {
  return stageApp({
    name: "formicand-agent",
    files: windowless ? APP_FILES : [...APP_FILES, ...NATIVE_FILES[platform]],
    skip: (path) => windowless && path.startsWith("dist/agent/native"),
    placed: windowless ? [] : PLACED_FILES[platform],
    packages: () => AGENT_PACKAGES,
    output,
    platform,
    arch,
    root
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const output = resolve(process.argv[2] ?? `.tmp/agent-stage/${process.platform}-${process.arch}`);
  const staged = await stageAgent({ output });
  console.log(
    `personal Agent ${staged.version} staged in ${output} with ${String(staged.packages.length)} packages`
  );
}
