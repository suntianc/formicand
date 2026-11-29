const base = require("./electron-builder.base.cjs");
module.exports = {
  ...base,
  extraMetadata: { ...base.extraMetadata, formicandDesktopTarget: { platform: "win32", arch: "x64" } },
  files: [...base.files, "dist/src/gui/formicand-computer-use.exe"],
  extraResources: [
    ...base.extraResources,
    { from: "src/gui/windows-helper/windows-rs-LICENSE-MIT", to: "licenses/windows-rs/LICENSE-MIT" },
    {
      from: ".tmp/windows-computer-use/third-party-notices.txt",
      to: "licenses/windows-computer-use/third-party-notices.txt"
    }
  ],
  win: { icon: "build/formicand.ico", target: [{ target: "nsis", arch: ["x64"] }] },
  nsis: { oneClick: true, perMachine: false },
  artifactName: "Formicand-${version}-win-${arch}.${ext}"
};
