import { ui } from "../ui/language.js";

const STORAGE_KEY = "formicand.preview-width";
const MIN_WIDTH = 420;
// The drawer keeps this much of the window to its left.
const LEFT_ROOM = 24;

/**
 * The preview drawer's left edge drags to make it wider or narrower. The
 * width is presentation state, kept for the next file; the stylesheet still
 * caps it to the window, and a narrow window shows the drawer full width.
 */
export function createDrawerResize(root = document.documentElement) {
  const handle = document.createElement("div");
  handle.className = "artifact-drawer-resizer";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-valuemin", String(MIN_WIDTH));
  handle.tabIndex = 0;
  let drawer, dragging, right, grab, pending, frame;

  const label = () => {
    handle.setAttribute("aria-label", ui("调整预览宽度"));
    handle.title = ui("拖动调整预览宽度，双击恢复默认");
  };
  const limits = () => ({
    min: MIN_WIDTH,
    max: Math.max(MIN_WIDTH, drawer.getBoundingClientRect().right - LEFT_ROOM)
  });
  const measure = () => {
    if (!drawer) return;
    const { max } = limits();
    handle.setAttribute("aria-valuemax", String(Math.round(max)));
    handle.setAttribute("aria-valuenow", String(Math.round(drawer.getBoundingClientRect().width)));
  };
  const setWidth = (width) => {
    const { min, max } = limits();
    root.style.setProperty("--preview-width", `${Math.round(Math.max(min, Math.min(max, width)))}px`);
    measure();
  };
  const store = (action) => {
    try {
      action(localStorage);
      // eslint-disable-next-line no-restricted-syntax -- storage may be disabled or full; the width then lasts until the page reloads
    } catch {
      /* Optional preference. */
    }
  };
  const save = () =>
    store((storage) => storage.setItem(STORAGE_KEY, root.style.getPropertyValue("--preview-width")));

  store((storage) => {
    const saved = Number.parseInt(storage.getItem(STORAGE_KEY) ?? "", 10);
    if (saved >= MIN_WIDTH) root.style.setProperty("--preview-width", `${saved}px`);
  });

  function applyDrag() {
    frame = undefined;
    if (pending !== undefined) setWidth(right - pending + grab);
    pending = undefined;
  }
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragging = true;
    const box = drawer.getBoundingClientRect();
    right = box.right;
    // Keep the grabbed point of the edge under the pointer.
    grab = event.clientX - box.left;
    handle.classList.add("is-dragging");
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add("workspace-resizing");
    event.preventDefault();
  });
  handle.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    pending = event.clientX;
    frame ??= requestAnimationFrame(applyDrag);
  });
  const finish = () => {
    handle.classList.remove("is-dragging");
    if (!dragging) return;
    dragging = false;
    cancelAnimationFrame(frame);
    applyDrag();
    document.body.classList.remove("workspace-resizing");
    save();
  };
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
    handle.addEventListener(name, finish);
  handle.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const { min, max } = limits();
    const width = drawer.getBoundingClientRect().width;
    setWidth({ Home: min, End: max, ArrowLeft: width + 16, ArrowRight: width - 16 }[event.key]);
    save();
  });
  handle.addEventListener("dblclick", () => {
    root.style.removeProperty("--preview-width");
    store((storage) => storage.removeItem(STORAGE_KEY));
    measure();
  });

  /** Put the edge back on the drawer after its markup was redrawn. */
  return function attach(target) {
    drawer = target;
    label();
    if (handle.parentNode !== target) target.append(handle);
    measure();
  };
}
