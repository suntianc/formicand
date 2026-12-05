const base = require("./electron-builder.base.cjs");
module.exports = {
  ...base,
  extraMetadata: { ...base.extraMetadata, formicandDesktopTarget: { platform: "linux", arch: "x64" } },
  linux: {
    target: [{ target: "AppImage", arch: ["x64"] }],
    executableName: "formicand",
    icon: "web/assets/brand/formicand-icon.png",
    category: "Development"
  },
  // Owner and repo come from package.json. The build writes app-update.yml into the App and
  // latest*.yml beside the installer, which the release workflow uploads with it.
  publish: { provider: "github" },
  // AppImage spells x64 as x86_64; releases look for the linux-x64 name.
  artifactName: "Formicand-${version}-linux-x64.${ext}"
};
