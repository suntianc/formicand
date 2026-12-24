// Match the outer shell on first paint. Coloured shells have light content and dark title bars.
const DARK_BACKGROUND = "#101113";
const LIGHT_BACKGROUND = "#f3f2ee";

function paletteBackground(preference) {
  if (preference === "ecosia") return "#235041";
  if (preference === "yuna") return "#3b1971";
}
function windowBackground({ preference, effective }) {
  return paletteBackground(preference) ?? (effective === "dark" ? DARK_BACKGROUND : LIGHT_BACKGROUND);
}
function titleBarOverlay(appearance, covered = false) {
  return {
    height: 44,
    color: "#00000000",
    symbolColor: covered
      ? "#00000000"
      : windowBackground(appearance) === LIGHT_BACKGROUND
        ? "#171717"
        : "#ffffff"
  };
}
function followNativeTheme(window, appearance, policy, trust) {
  let savedButtons;
  const update = () => {
    if (window.isDestroyed()) return;
    const state = appearance.snapshot();
    if (policy.titleBar === "overlay")
      window.setTitleBarOverlay(titleBarOverlay(state, Boolean(savedButtons)));
    window.setBackgroundColor(windowBackground(state));
  };
  window.once("closed", appearance.onChange(update));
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
module.exports = {
  DARK_BACKGROUND,
  LIGHT_BACKGROUND,
  paletteBackground,
  windowBackground,
  titleBarOverlay,
  followNativeTheme
};
