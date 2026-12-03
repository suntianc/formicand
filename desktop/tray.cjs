const { PRODUCT_NAME } = require("./product-name.cjs");

/** Install one native tray for the application lifetime. */
function createDesktopTray({ Tray, Menu, nativeImage, icon, platform, language, show, quit }) {
  if (!icon || !Tray || !nativeImage) return { supported: false, setLanguage() {}, dispose() {} };
  let tray;
  try {
    // macOS draws the menu bar glyph from a template's alpha and loads its @2x file itself.
    const loaded = nativeImage.createFromPath(icon);
    const image = platform === "darwin" ? loaded : loaded.resize({ width: 18, height: 18 });
    if (image.isEmpty?.()) throw new Error("empty icon");
    if (platform === "darwin") image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setToolTip(PRODUCT_NAME);
    const setLanguage = (value) => {
      const english = value === "en";
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: english ? `Show ${PRODUCT_NAME}` : `显示 ${PRODUCT_NAME}`, click: show },
          { type: "separator" },
          { label: english ? `Quit ${PRODUCT_NAME}` : `退出 ${PRODUCT_NAME}`, click: quit }
        ])
      );
    };
    tray.on("click", show);
    setLanguage(language);
    return { supported: true, setLanguage, dispose: () => tray.destroy() };
  } catch (error) {
    // The app runs without a tray, which the supported flag reports to the page.
    console.warn("无法创建托盘图标", error.message);
    tray?.destroy();
    return { supported: false, setLanguage() {}, dispose() {} };
  }
}
module.exports = { createDesktopTray };
