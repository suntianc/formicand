// Appearance owns Electron's selected theme; keep the window's first paint in sync.
const DARK_BACKGROUND = "#0b0b0c";
const LIGHT_BACKGROUND = "#f2f2f4";

function windowBackground(nativeTheme, policy) {
  if (policy.material !== "none") return "#00000000";
  return nativeTheme.shouldUseDarkColors ? DARK_BACKGROUND : LIGHT_BACKGROUND;
}
function titleBarOverlay(nativeTheme, covered = false) {
  return {
    height: 44,
    color: "#00000000",
    symbolColor: covered ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#ffffff" : "#171717"
  };
}
function followNativeTheme(window, nativeTheme, policy, trust) {
  if (policy.material !== "none" && policy.titleBar !== "overlay") return;
  let savedButtons;
  const update = () => {
    if (window.isDestroyed()) return;
    if (policy.titleBar === "overlay")
      window.setTitleBarOverlay(titleBarOverlay(nativeTheme, Boolean(savedButtons)));
    if (policy.material === "none") window.setBackgroundColor(windowBackground(nativeTheme, policy));
  };
  nativeTheme.on("updated", update);
  window.once("closed", () => nativeTheme.removeListener("updated", update));
  update();
  if (policy.titleBar !== "overlay") return;

  // Windows draws the caption above the page. Disabling the buttons removes
  // minimize and maximize, but the disabled close symbol still needs hiding.
  function coverButtons(covered) {
    if (window.isDestroyed() || covered === Boolean(savedButtons)) return;
    if (covered) {
      const { minimizable, maximizable, closable } = window;
      savedButtons = { minimizable, maximizable, closable };
      Object.assign(window, { minimizable: false, maximizable: false, closable: false });
    } else {
      Object.assign(window, savedButtons);
      savedButtons = undefined;
    }
    update();
  }
  const contents = window.webContents;
  contents.ipc.handle("formicand:image-preview", (event, open) => {
    trust(event);
    if (typeof open !== "boolean") throw new TypeError("Invalid image preview state");
    coverButtons(open);
  });
  // A replaced or crashed renderer cannot send a final dismissal.
  contents.on("did-navigate", () => coverButtons(false));
  contents.on("render-process-gone", () => coverButtons(false));
}
module.exports = { DARK_BACKGROUND, LIGHT_BACKGROUND, windowBackground, titleBarOverlay, followNativeTheme };
