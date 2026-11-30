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
  artifactName: "Formicand-${version}-linux-${arch}.${ext}"
};
