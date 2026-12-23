import { resolve } from "node:path";
import { stageApp } from "./stage-app.mjs";

/**
 * The server edition: the desktop app's backend with what its Agents read,
 * without Electron, the pages of its window and the helpers that work in other
 * windows. electron-builder.base.cjs lists the same files for the desktop app;
 * test/server-packaging.test.js keeps the two in step.
 */
export const SERVER_FILES = [
  "dist/src",
  "dist/scripts/data-home.cjs",
  "dist/web/assets/agent-names.js",
  ".pi/extensions",
  ".pi/runtime",
  ".pi/prompts",
  ".pi/skills",
  "scripts/start-pi.mjs",
  "scripts/start-pi-runtime.mjs",
  "scripts/cli-runtime-host.mjs",
  "scripts/cli-startup-error.mjs",
  "scripts/cli-shell-policy.json",
  "scripts/cli-shell-compatibility.mjs",
  "scripts/cli-shell-boot.mjs",
  "scripts/data-home.cjs",
  "scripts/search-tool-adapter.mjs",
  "scripts/read-attachment.py",
  "scripts/main-session.mjs",
  "scripts/main-capacity-gate.mjs",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "README.md",
  "README.zh-CN.md",
  "AGENTS.md",
  "AGENTS.en.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.en.md",
  "GLOSSARY.md",
  "scripts/eval/README.md",
  "docs/**/*.md"
];

/** Built for the desktop app, or for work a server is not given. */
const DESKTOP_ONLY =
  /^dist\/src\/(?:gui\/formicand-|tools\/science(?:\/|-tools\.)|runtime\/science-|dashboard\/science-settings)|^docs\/site\//;

/** Packages the window's pages and its updater use. */
const DESKTOP_PACKAGES = new Set(["electron-updater"]);

/** Lays out `<output>/node` and `<output>/app` for this machine's platform. */
export function stageServer({ output, root = process.cwd() }) {
  return stageApp({
    name: "formicand",
    files: SERVER_FILES,
    skip: (path) => DESKTOP_ONLY.test(path),
    packages: ({ dependencies }) => Object.keys(dependencies).filter((name) => !DESKTOP_PACKAGES.has(name)),
    output: resolve(output),
    root
  });
}
