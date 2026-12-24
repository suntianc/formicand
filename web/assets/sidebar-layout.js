import { ui } from "./ui/language.js";

/** Sidebar sizing is presentation state, independent of the selected task. */
export function createSidebarLayout(layout, sidebar, divider) {
  const storageKey = "formicand.sidebar-share";
  let share,
    dragging = false,
    grabOffset = 0;
  try {
    const stored = Number(localStorage.getItem(storageKey));
    if (stored > 0 && stored < 1) share = stored;
    // eslint-disable-next-line no-restricted-syntax -- 受限浏览器读取 localStorage 会抛出，份额回退为默认布局
  } catch {
    /* Storage may be unavailable in a restricted browser. */
  }
  const currentSidebar = () => sidebar;
  const titlebarLead = () => layout.querySelector(".titlebar-lead");
  const workEntry = () => layout.querySelector("#work-entry");
  const setWidthProperty = (width) => {
    const value = `${width}px`;
    // --sidebar-width is non-inheriting, so update only the elements that size to it.
    layout.style.setProperty("--sidebar-width", value);
    titlebarLead()?.style.setProperty("--sidebar-width", value);
    workEntry()?.style.setProperty("--sidebar-width", value);
  };
  const clearWidthProperty = () => {
    layout.style.removeProperty("--sidebar-width");
    titlebarLead()?.style.removeProperty("--sidebar-width");
    workEntry()?.style.removeProperty("--sidebar-width");
    currentSidebar().style.removeProperty("--sidebar-open-width");
  };
  // Read only while the sidebar opens, so a drag sets it once, when it ends.
  const syncOpenWidth = (width) => currentSidebar().style.setProperty("--sidebar-open-width", `${width}px`);
  const limits = () => ({ min: 180, max: Math.max(180, Math.min(420, layout.clientWidth - 480)) });
  const announceWidth = (width) => {
    divider.setAttribute("aria-valuenow", String(width));
    divider.setAttribute("aria-valuetext", ui`${width} 像素`);
  };
  const measure = () => {
    const pane = currentSidebar();
    const rect = pane.getBoundingClientRect();
    // The handle covers the gap and the main panel's left edge, so the panel
    // edge is what the pointer grabs; no line is drawn between the two.
    const gap = parseFloat(getComputedStyle(layout).columnGap) || 0;
    const { min, max } = limits();
    divider.style.left = `${rect.right - layout.getBoundingClientRect().left}px`;
    divider.style.width = `${gap + 4}px`;
    divider.setAttribute("aria-valuemin", String(min));
    divider.setAttribute("aria-valuemax", String(max));
    announceWidth(Math.round(rect.width));
    const label = ui("会话侧栏");
    divider.setAttribute("aria-label", ui`调整${label}宽度`);
    divider.setAttribute("aria-controls", pane.id);
    divider.title = ui`拖动调整${label}宽度，双击恢复默认`;
  };
  const apply = () => {
    if (share && layout.clientWidth > 900) {
      const { min, max } = limits();
      // Whole pixels, so what meets at the seam shares an edge.
      const width = Math.round(Math.max(min, Math.min(max, layout.clientWidth * share)));
      setWidthProperty(width);
      syncOpenWidth(width);
    }
  };
  const setWidth = (width) => {
    const { min, max } = limits();
    share = Math.max(min, Math.min(max, width)) / layout.clientWidth;
    apply();
  };
  const save = () => {
    try {
      localStorage.setItem(storageKey, String(share));
      // eslint-disable-next-line no-restricted-syntax -- 配额耗尽或存储被禁用时 setItem 抛出，宽度仍保留在内存中
    } catch {
      /* Keep the in-memory size. */
    }
  };
  let dragLeft, dragInset, dragLayoutWidth, dragLimits, pendingWidth, dragFrame, draggedWidth;
  function applyDrag() {
    dragFrame = undefined;
    if (pendingWidth !== undefined && dragLayoutWidth > 900) {
      const { min, max } = dragLimits;
      const width = Math.round(Math.max(min, Math.min(max, pendingWidth)));
      share = width / dragLayoutWidth;
      setWidthProperty(width);
      // Move the divider in the same write pass so ResizeObserver does not force a second layout.
      divider.style.left = `${dragInset + width}px`;
      announceWidth(width);
      draggedWidth = width;
    }
    pendingWidth = undefined;
  }
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragging = true;
    const layoutRect = layout.getBoundingClientRect();
    const paneRect = currentSidebar().getBoundingClientRect();
    dragLeft = layoutRect.left;
    dragInset = paneRect.left - layoutRect.left;
    dragLayoutWidth = layout.clientWidth;
    dragLimits = limits();
    draggedWidth = undefined;
    // The handle is wider than the seam; keep the grabbed point under the pointer.
    grabOffset = event.clientX - paneRect.right;
    divider.classList.add("is-dragging");
    divider.setPointerCapture(event.pointerId);
    document.body.classList.add("workspace-resizing");
    event.preventDefault();
  });
  divider.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    pendingWidth = event.clientX - grabOffset - dragLeft;
    if (dragFrame === undefined) dragFrame = requestAnimationFrame(applyDrag);
  });
  const finish = () => {
    divider.classList.remove("is-dragging");
    if (!dragging) return;
    dragging = false;
    cancelAnimationFrame(dragFrame);
    applyDrag();
    if (draggedWidth !== undefined) syncOpenWidth(draggedWidth);
    document.body.classList.remove("workspace-resizing");
    measure();
    save();
  };
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"])
    divider.addEventListener(event, finish);
  divider.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const { min, max } = limits();
    setWidth(
      event.key === "Home"
        ? min
        : event.key === "End"
          ? max
          : currentSidebar().getBoundingClientRect().width + (event.key === "ArrowRight" ? 16 : -16)
    );
    save();
  });
  divider.addEventListener("dblclick", () => {
    share = undefined;
    clearWidthProperty();
    try {
      localStorage.removeItem(storageKey);
      // eslint-disable-next-line no-restricted-syntax -- 存储被禁用时 removeItem 抛出，双击只是恢复默认宽度
    } catch {
      /* Optional preference. */
    }
    measure();
  });
  const observer = new ResizeObserver(() => {
    if (!dragging && !document.body.dataset.layoutAnimating) measure();
  });
  observer.observe(sidebar);
  window.addEventListener("resize", () => {
    apply();
    if (!dragging && !document.body.dataset.layoutAnimating) measure();
  });
  apply();
}
