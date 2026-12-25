const fs = require("node:fs/promises");
const path = require("node:path");
const { assertTrustedSender } = require("./trusted-content.cjs");
const { paletteBackground } = require("./system-theme.cjs");
const nativeSource = (value) => (paletteBackground(value) ? "light" : value);
const valid = (value) => ["system", "light", "dark"].includes(nativeSource(value));
async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
function createAppearanceHost({ userData, nativeTheme, ipcMain, getWindow, getDashboardUrl }) {
  const file = path.join(userData, "appearance.json");
  let warning;
  let preference = "system";
  const listeners = new Set();
  /** @type {Promise<unknown>} The queue keeps each pending preference save. */
  let writes = Promise.resolve();
  const snapshot = () => ({
    preference,
    effective: nativeTheme.shouldUseDarkColors ? "dark" : "light",
    ...(warning ? { warning } : {})
  });
  const publish = () => {
    // Two palettes can share the same native theme without Electron emitting "updated".
    for (const listener of listeners) listener();
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send("formicand:appearance-changed", snapshot());
  };
  const trust = (event) => assertTrustedSender(event, getWindow(), getDashboardUrl());
  /** The file is replaced whole, so a failed write leaves the previous choice. */
  async function write(value) {
    await fs.mkdir(userData, { recursive: true, mode: 0o700 });
    await fs.writeFile(`${file}.tmp`, JSON.stringify({ preference: value }) + "\n", { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
  }
  return {
    snapshot,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** `save: false` for a window that must not write to the data. */
    async load({ save = true } = {}) {
      try {
        const saved = JSON.parse(await fs.readFile(file, "utf8"));
        if (valid(saved?.preference)) preference = saved.preference;
        else warning = "外观偏好无法读取，已跟随系统。";
      } catch (error) {
        if (error.code !== "ENOENT") warning = "外观偏好无法读取，已跟随系统。";
        // A new install starts light and saves it, so later launches keep it until
        // the owner chooses. An earlier install that never chose has no preference
        // file but has a data version, which startup records right after this load.
        else if (!(await exists(path.join(userData, "data-version.json")))) {
          preference = "light";
          if (save) await write(preference);
        }
      }
      nativeTheme.themeSource = nativeSource(preference);
    },
    register() {
      nativeTheme.on("updated", publish);
      ipcMain.on("formicand:appearance", (event) => {
        try {
          trust(event);
          event.returnValue = snapshot();
          // eslint-disable-next-line no-restricted-syntax -- trust() throws deliberately for untrusted senders; the synchronous reply is null and the rejection has nothing else to report
        } catch {
          event.returnValue = null;
        }
      });
      ipcMain.handle("formicand:set-appearance", (event, value) => {
        trust(event);
        if (!valid(value)) throw new Error("Invalid appearance preference");
        const save = writes
          // eslint-disable-next-line no-restricted-syntax -- writes holds the previous save whose rejection was already returned to its caller; the chain only waits for it to settle
          .catch(() => {})
          .then(async () => {
            await write(value);
            warning = undefined;
            preference = value;
            nativeTheme.themeSource = nativeSource(value);
            publish();
            return snapshot();
          });
        writes = save;
        return save;
      });
    }
  };
}
module.exports = { createAppearanceHost };
