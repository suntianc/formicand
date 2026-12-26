import { ui } from "../ui/language.js";

// A read-only dispatch temporarily detaches the parent's transcript. Only its
// pending images may finish loading while detached, never a discarded result.
const retained = new WeakSet();
export function retainPendingToolImages(root) {
  const images = root.querySelectorAll("img[data-tool-image][data-requested]:not([src])");
  for (const image of images) retained.add(image);
  return () => {
    for (const image of images) retained.delete(image);
  };
}

/** The provider belongs to this conversation's backend or Queen pairing.
 * Never turn a path or a URL from a tool result into an image source. */
export function hydrateToolImage(image, read) {
  const query = image.dataset.toolImage;
  if (!query || image.dataset.requested) return;
  image.dataset.requested = "true";
  const task = image.dataset.toolTask;
  const current = () =>
    (image.isConnected || retained.has(image)) &&
    image.dataset.toolImage === query &&
    image.dataset.toolTask === task;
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
