/** The renderer draws the Windows overlay; anything larger than an icon is refused. */
const OVERLAY_PREFIX = "data:image/png;base64,";
const OVERLAY_LENGTH = 16 * 1024;
const OVERLAY_SIZE = 64;
const PNG_SIGNATURE = "89504e470d0a1a0a";

/** The size a PNG declares in its header, read before anything decodes it. */
function declaredSize(dataUrl) {
  const head = Buffer.from(dataUrl.slice(OVERLAY_PREFIX.length, OVERLAY_PREFIX.length + 32), "base64");
  if (
    head.length < 24 ||
    head.toString("hex", 0, 8) !== PNG_SIGNATURE ||
    head.toString("latin1", 12, 16) !== "IHDR"
  )
    return undefined;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/**
 * The app icon counts the sessions with results the person has not seen: a
 * Dock badge on macOS, an overlay on the taskbar button on Windows, the
 * launcher count elsewhere. The window that counts them sends each change.
 */
function createAttentionBadge({ platform, app, nativeImage, getWindow }) {
  let shown = { count: 0, overlay: null };
  function paint(count, overlay) {
    shown = { count, overlay };
    if (platform === "darwin") app.dock?.setBadge(count ? (count > 99 ? "99+" : String(count)) : "");
    else if (platform === "win32")
      getWindow()?.setOverlayIcon(overlay, count ? (count > 9 ? "9+" : String(count)) : "");
    else app.setBadgeCount(count);
  }
  return {
    show(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const { count } = value;
      if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return false;
      let overlay = null;
      if (platform === "win32" && count) {
        if (
          typeof value.overlay !== "string" ||
          value.overlay.length > OVERLAY_LENGTH ||
          !value.overlay.startsWith(OVERLAY_PREFIX)
        )
          return false;
        const size = declaredSize(value.overlay);
        if (!size || !size.width || !size.height || size.width > OVERLAY_SIZE || size.height > OVERLAY_SIZE)
          return false;
        overlay = nativeImage.createFromDataURL(value.overlay);
        const { width, height } = overlay.getSize();
        if (overlay.isEmpty() || width > OVERLAY_SIZE || height > OVERLAY_SIZE) return false;
      }
      paint(count, overlay);
      return true;
    },
    /** Windows rebuilds the taskbar button when a window comes back from the tray, dropping its overlay. */
    restore() {
      if (platform === "win32" && shown.count) paint(shown.count, shown.overlay);
    },
    /** With its window gone nobody keeps the count current. */
    clear() {
      paint(0, null);
    }
  };
}
module.exports = { createAttentionBadge };
