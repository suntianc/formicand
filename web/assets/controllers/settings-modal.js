import { createModal } from "../ui/modal.js";

/** A settings page with a back button returns to the settings it came from; closing exits the whole surface. */
export function createSettingsModal(panel, closeButton, { host, returnFocus, onClose } = {}) {
  const dialog = createModal(panel, closeButton, { onClose });
  const back = () => {
    dialog.close();
    host.open();
    returnFocus?.();
  };
  panel.querySelector("[data-settings-back]")?.addEventListener("click", back);
  return {
    open() {
      if (host.close() === false) return false;
      dialog.open();
      return true;
    },
    close: dialog.close,
    back
  };
}
