const base = require("./electron-builder.base.cjs");
module.exports = {
  ...base,
  extraMetadata: { ...base.extraMetadata, formicandDesktopTarget: { platform: "win32", arch: "x64" } },
  files: [...base.files, { from: "dist/desktop/packaging", to: "dist/desktop", filter: ["motion.node"] }, "dist/src/gui/formicand-computer-use.exe"],
  extraResources: [
    ...base.extraResources,
    { from: "scripts/browser-handoff", to: "browser-handoff" },
    { from: "src/gui/windows-helper/windows-rs-LICENSE-MIT", to: "licenses/windows-rs/LICENSE-MIT" }
  ],
  win: { icon: "build/formicand.ico", target: [{ target: "nsis", arch: ["x64"] }] },
  nsis: { oneClick: true, perMachine: false },
  artifactName: "Formicand-${version}-win-${arch}.${ext}"
};
