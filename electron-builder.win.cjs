const base = require("./electron-builder.base.cjs");

module.exports = {
  ...base,
  afterPack: "./scripts/windows-package-dependencies.mjs",
  // Electron's own strings; the interface keeps its language itself. The headless browser in
  // app/chromium keeps all of its languages, because sites see the system's through them.
  electronLanguages: ["en-US", "zh-CN", "zh-TW"],
  extraMetadata: {
    ...base.extraMetadata,
    main: "desktop/windows-entry.cjs",
    formicandDesktopTarget: { platform: "win32", arch: "x64" }
  },
  files: [
    ...base.files,
    "dist/src/gui/formicand-computer-use.exe",
    "dist/src/gui/formicand-computer-use-cua/cua-driver.exe",
    "dist/src/gui/formicand-computer-use-cua/cua-driver-uia.exe"
  ],
  extraResources: [
    ...base.extraResources,
    { from: "dist/desktop/packaging", to: "app/dist/desktop", filter: ["motion.node"] },
    { from: "scripts/browser-handoff", to: "browser-handoff" },
    {
      from: ".tmp/windows-computer-use/cua-cache",
      to: "licenses/cua-driver",
      filter: ["LICENSE.md", "THIRD_PARTY_NOTICES.md"]
    },
    { from: "src/gui/windows-helper/windows-rs-LICENSE-MIT", to: "licenses/windows-rs/LICENSE-MIT" },
    {
      from: ".tmp/windows-computer-use/third-party-notices.txt",
      to: "licenses/windows-computer-use/third-party-notices.txt"
    }
  ],
  win: { icon: "build/formicand.ico", target: [{ target: "nsis", arch: ["x64"] }] },
  nsis: {
    oneClick: true,
    perMachine: false,
    include: "scripts/windows-browser-handoff.nsh",
    // The value electron-builder derives from appId. Installed copies are registered under it,
    // and the setup window looks them up there, so it never changes.
    guid: "e88ba375-94c2-5647-b445-ab06e801cd19"
  },
  // Owner and repo come from package.json. The build writes app-update.yml into the App and
  // latest*.yml beside the installer, which the release workflow uploads with it.
  publish: { provider: "github" },
  artifactName: "Formicand-${version}-win-${arch}.${ext}"
};
