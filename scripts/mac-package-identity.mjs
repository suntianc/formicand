// The release preflight runs from scripts/ before npm ci. Keep its pinned identity self-contained.
const APPLICATION_ID = "io.github.suntianc.formicand";
const PRODUCT_NAME = "Formicand";

// macOS can resolve a permission entry to any registered copy with the same bundle ID.
export function macPackageIdentity({ testBuild = false } = {}) {
  const idSuffix = testBuild ? ".test" : "";
  const label = testBuild ? " Test" : "";
  return {
    appId: `${APPLICATION_ID}${idSuffix}`,
    appName: `${PRODUCT_NAME}${label}`,
    agentId: `${APPLICATION_ID}.agent${idSuffix}`,
    agentName: `${PRODUCT_NAME} Queen${label}`
  };
}

const local = macPackageIdentity({ testBuild: true });
export const macTestBuildArgs = [
  `--config.appId=${local.appId}`,
  `--config.mac.extendInfo.CFBundleDisplayName=${local.appName}`
];
