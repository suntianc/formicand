import { createModal } from "../ui/modal.js";

/**
 * A settings sub-page opens over settings and closes back to it, focus
 * returning to the control that opened it; one close button serves for both.
 */
export function createSettingsModal(panel, closeButton, { host, onClose } = {}) {
  const dialog = createModal(panel, closeButton, { onClose });
  return {
    open() {
      if (host.close() === false) return false;
      dialog.open();
      return true;
    },
    close: dialog.close
  };
}
