const base = require("./electron-builder.base.cjs");
const signingConfigured = Boolean(process.env.CSC_NAME?.trim());
module.exports = {
  ...base,
  afterPack: "./scripts/mac-package-dependencies.mjs",
  extraMetadata: { ...base.extraMetadata, formicandDesktopTarget: { platform: "darwin", arch: "arm64" } },
  files: [
    ...base.files,
    "dist/src/gui/formicand-computer-use",
    "dist/src/gui/formicand-computer-use-cua/cua-driver",
    "dist/desktop/motion.node"
  ],
  extraResources: [
    ...base.extraResources,
    { from: "scripts/browser-handoff/extension", to: "app/browser-extension" },
    {
      from: ".tmp/macos-computer-use/cua-cache",
      to: "licenses/cua-driver",
      filter: ["LICENSE.md", "THIRD_PARTY_NOTICES.md"]
    }
  ],
  forceCodeSigning: signingConfigured,
  mac: {
    icon: "build/formicand.icns",
    minimumSystemVersion: "14.0",
    target: [{ target: "dmg", arch: ["arm64"] }],
    category: "public.app-category.productivity",
    entitlements: "desktop/entitlements.mac.plist",
    entitlementsInherit: "desktop/entitlements.mac.plist",
    extendInfo: {
      // Electron ships a microphone description by default; remove it from the packaged App.
      NSMicrophoneUsageDescription: null,
      NSSpeechRecognitionUsageDescription: null
    },
    ...(signingConfigured ? {} : { identity: null })
  },
  dmg: {
    title: "Formicand 内测版",
    contents: [
      { x: 150, y: 180 },
      { x: 430, y: 180, type: "link", path: "/Applications" }
    ]
  },
  artifactName: "Formicand-${version}-mac-${arch}.${ext}"
};
