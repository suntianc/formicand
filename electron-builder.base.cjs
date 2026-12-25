const { UNUSED_DEPENDENCY_FILES } = require("./scripts/unused-files.cjs");

module.exports = {
  appId: require("./desktop/product-name.cjs").APPLICATION_ID,
  productName: "Formicand",
  directories: { output: ".tmp/release" },
  extraMetadata: { main: "desktop/main.cjs" },
  // Pi loads TypeScript extensions and spawns scripts by real path.
  asar: false,
  npmRebuild: false,
  beforePack: "./scripts/stage-browser.mjs",
  electronDist: "node_modules/electron/dist",
  files: [
    "desktop/**/*.cjs",
    "dist/src/**/*",
    "!dist/src/gui/formicand-computer-use*",
    "!dist/src/gui/formicand-computer-use-cua/**/*",
    "!dist/src/tools/science/**/*",
    "!dist/src/tools/science-tools.*",
    "!dist/src/runtime/science-*",
    "!dist/src/dashboard/science-settings*",
    "!dist/src/gui/formicand-speech-input",
    "!dist/src/gui/formicand-speech-input.sha256",
    "dist/scripts/data-home.cjs",
    "dist/web/assets/agent-names.js",
    "web/**/*",
    ".pi/extensions/**/*",
    ".pi/runtime/**/*",
    ".pi/prompts/**/*",
    ".pi/skills/**/*",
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
    "package.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "README.md",
    "README.zh-CN.md",
    "AGENTS.md",
    "AGENTS.en.md",
    "CONTRIBUTING.md",
    "CONTRIBUTING.en.md",
    "GLOSSARY.md",
    // The product and development entries cite the evaluation guide, which is a
    // document only: the harness beside it runs from a checkout, not an install.
    "scripts/eval/README.md",
    // Every maintained guide travels with the app: the bundled skills and the
    // English entry link these pages, and an install may read .pi/skills and docs only.
    "docs/**/*.md",
    "licenses/**/*",
    "!docs/site/**",
    "!**/*.map",
    "!**/*.tsbuildinfo",
    ...UNUSED_DEPENDENCY_FILES.map((pattern) => "!" + pattern),
    "!**/.DS_Store"
  ],
  extraResources: [
    { from: ".tmp/bundled-browser", to: "app/chromium" },
    { from: "node_modules/electron/dist/LICENSE", to: "licenses/electron/LICENSE" },
    {
      from: "node_modules/electron/dist/LICENSES.chromium.html",
      to: "licenses/electron/LICENSES.chromium.html"
    }
  ],
  publish: null
};
