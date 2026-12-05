const path = require("node:path");
const { formicandHome } = require("../scripts/data-home.cjs");

/** Resolve identity before Chromium's profile and the single-instance lock are initialized. */
function desktopProfile({ isPackaged, appRoot, env = process.env }) {
  const development = !isPackaged || env.FORMICAND_DESKTOP_DEV === "1";
  const name = development ? "Formicand Dev" : "Formicand";
  return {
    development,
    name,
    encryptionName: "Formicand",
    appRoot:
      development && env.FORMICAND_DESKTOP_SOURCE_ROOT
        ? path.resolve(env.FORMICAND_DESKTOP_SOURCE_ROOT)
        : appRoot,
    userData: path.resolve(env.FORMICAND_DESKTOP_DATA || formicandHome(env))
  };
}

function claimDesktop(app, profile) {
  if (app.hasSingleInstanceLock()) return true;
  const { PRODUCT_NAME, APPLICATION_ID } = require("./product-name.cjs");
  app.setName(profile.name);
  app.setPath("userData", profile.userData);
  app.setName(PRODUCT_NAME);
  if (process.platform === "win32")
    app.setAppUserModelId(profile.development ? `${APPLICATION_ID}.dev` : APPLICATION_ID);
  return app.requestSingleInstanceLock();
}
module.exports = { desktopProfile, claimDesktop };
