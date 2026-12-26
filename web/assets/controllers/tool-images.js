import { ui } from "../ui/language.js";

/** The provider belongs to this conversation's backend or Queen pairing.
 * Never turn a path or a URL from a tool result into an image source. */
export function hydrateToolImage(image, read) {
  const query = image.dataset.toolImage;
  if (!query || image.dataset.requested) return;
  image.dataset.requested = "true";
  const current = () => image.isConnected && image.dataset.toolImage === query;
  const missing = () => {
    if (!current()) return;
    const note = image.ownerDocument.createElement("span");
    note.textContent = ui("无法显示这张图片");
    image.replaceWith(note);
  };
  if (!read) return missing();
  image.addEventListener("error", missing, { once: true });
  void read(query).then((url) => {
    if (current()) image.src = url;
  }, missing);
}
