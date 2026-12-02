import { isImagePath } from "./artifact-preview-content.js";

/** Keep one set of listeners on the drawer while its current file and controls change. */
export function createDrawerInteractions(actions) {
  const contexts = new WeakMap();
  function pick(path, drawer) {
    if (isImagePath(path)) actions.previewChangeImage(path);
    else actions.selectChange(path, drawer);
  }
  const clicks = {
    "line-page": (node, ctx, drawer) => actions.changeLinePage(Number(node.dataset.linePage), drawer),
    "drawer-tab": (node) => actions.showTab(node.dataset.drawerTab),
    "close-tab": (node) => actions.closeTab(node.dataset.closeTab),
    "change-select": (node, ctx, drawer) => pick(node.dataset.changeSelect, drawer),
    "change-image": (node) => actions.previewChangeImage(node.dataset.changeImage),
    "change-view": (node, { tab }) => actions.viewChange(tab, node.dataset.changeView),
    "retry-change": (_node, { change }) => actions.retryChange(change),
    "choose-file": (node) => actions.chooseFile(node.dataset.chooseFile),
    "pdf-page": (node, { file }) => actions.showPdfPage(file, Number(node.dataset.pdfPage)),
    "download-diff": (_node, { tab, change }) => actions.downloadDiff(tab, change),
    "close-drawer": () => actions.close(),
    "open-artifact-viewer": (_node, { urls, cached }, _drawer, event) => {
      event.preventDefault();
      actions.openViewer(urls, cached);
    },
    "retry-artifact": (_node, { file }) => actions.retryFile(file),
    "copy-drawer": (_node, { file }) => actions.copyFile(file)
  };
  const selectors = Object.keys(clicks)
    .map((name) => `[data-${name}]`)
    .join(",");
  function onClick(event, drawer) {
    const node = event.target.closest?.(selectors);
    if (!node || node.disabled) return;
    const name = Object.keys(clicks).find((key) => node.hasAttribute(`data-${key}`));
    clicks[name](node, contexts.get(drawer), drawer, event);
  }
  function onChange(event, drawer) {
    if (event.target.matches("[data-change-pick]")) pick(event.target.value, drawer);
  }
  function onKeyDown(event, drawer) {
    if (!event.target.closest(".drawer-change-files") || !["ArrowDown", "ArrowUp"].includes(event.key))
      return;
    event.preventDefault();
    const { files } = contexts.get(drawer);
    const index = files.findIndex((entry) => entry.path === actions.selectedFile());
    const next = files[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) actions.selectChange(next.path, drawer);
  }
  return (drawer, context) => {
    if (!contexts.has(drawer)) {
      if (!context) return;
      drawer.addEventListener("click", (event) => onClick(event, drawer));
      drawer.addEventListener("change", (event) => onChange(event, drawer));
      drawer.addEventListener("keydown", (event) => onKeyDown(event, drawer));
    }
    contexts.set(drawer, context);
  };
}
