const { titleBarOverlay, windowBackground } = require("./system-theme.cjs");

function windowPolicy(platform = process.platform) {
  switch (platform) {
    case "darwin":
      return {
        titleBar: "inset",
        controlsSide: "left",
        titlebarLayout: "standard",
        closeToTray: false,
        hideMenuBar: false
      };
    case "win32":
      return {
        titleBar: "overlay",
        controlsSide: "right",
        titlebarLayout: "leading-nav",
        closeToTray: true,
        hideMenuBar: true
      };
    default:
      return {
        titleBar: "native",
        controlsSide: "none",
        titlebarLayout: "standard",
        closeToTray: false,
        hideMenuBar: false
      };
  }
}

function windowOptions(policy, nativeTheme) {
  const options = { backgroundColor: windowBackground(nativeTheme) };
  if (policy.titleBar === "inset") {
    options.titleBarStyle = "hiddenInset";
    options.trafficLightPosition = { x: 18, y: 16 };
  } else if (policy.titleBar === "overlay") {
    options.titleBarStyle = "hidden";
    options.titleBarOverlay = titleBarOverlay(nativeTheme);
  }
  return options;
}

module.exports = { windowPolicy, windowOptions };
