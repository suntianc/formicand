import { MAX_FILES } from "./file-upload.js";
import { createMenu } from "../ui/menu.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";

function reference(path) {
  return { name: path.split(/[\\/]/).at(-1), localPath: path };
}

/** A modified drop expresses intent to reference. Never silently upload it or recurse into a folder. */
export function createAttachmentPicker({
  area,
  composer,
  strip,
  button,
  input,
  canReference,
  count,
  enabled = () => true,
  add,
  changed,
  showToast,
  host = () => ""
}) {
  const desktop = window.formicandDesktop;
  const panel = document.createElement("div");
  panel.className = "att-picker";
  panel.hidden = true;
  panel.setAttribute("role", "menu");
  panel.innerHTML = [
    ["copy", "upload", ui("上传副本")],
    ["file", "link", ui("引用本机文件")],
    ["directory", "folder", ui("引用本机文件夹")]
  ]
    .map(
      ([key, mark, label]) =>
        `<button type="button" role="menuitem" data-att-pick="${key}">${icon(mark)}${esc(label)}</button>`
    )
    .join("");
  composer.append(panel);
  const menu = createMenu(button, panel, { toggleOnClick: false });
  const hint = document.createElement("div");
  hint.className = "att-drop";
  hint.hidden = true;
  composer.prepend(hint);
  let waiting = [];
  let sequence = 0;
  let lifecycle = 0;
  let chosen;
  let timer;
  const pickCopy = (entry) => {
    chosen = { lifecycle, entry };
    input.click();
  };
  button.addEventListener("click", () => {
    if (!enabled()) return;
    if (canReference() && desktop?.chooseAttachmentReferences) {
      if (panel.hidden) menu.open();
      else menu.close(true);
    } else pickCopy();
  });
  panel.addEventListener("click", async (event) => {
    const pick = event.target.closest("[data-att-pick]")?.dataset.attPick;
    if (!pick || !enabled()) return;
    if (pick === "copy") {
      pickCopy();
      return;
    }
    if (!canReference()) return;
    const now = lifecycle;
    try {
      const paths = await desktop.chooseAttachmentReferences(pick);
      if (paths.length && now === lifecycle && canReference() && enabled()) await add(paths.map(reference));
    } catch (error) {
      if (now === lifecycle) showToast(error.message);
    }
  });
  input.addEventListener("change", () => {
    const list = [...input.files];
    input.value = "";
    const selection = chosen;
    chosen = undefined;
    if (!enabled() || !list.length || (selection && selection.lifecycle !== lifecycle)) return;
    if (selection?.entry) replace(selection.entry, list);
    else void add(list);
  });
  input.addEventListener("cancel", () => {
    chosen = undefined;
  });
  function replace(entry, list) {
    if (!waiting.includes(entry)) return;
    void add(list, { reserved: waiting.length - 1, onAccepted: () => remove(entry) });
  }
  function remove(entry) {
    waiting = waiting.filter((file) => file !== entry);
    changed(waiting);
  }
  strip.addEventListener("click", (event) => {
    const control = event.target.closest("[data-dismiss-file],[data-resolve-file]");
    if (!control) return;
    const index = control.dataset.dismissFile ?? control.dataset.resolveFile;
    const entry = waiting[Number(index)];
    if (!entry) return;
    if (control.hasAttribute("data-dismiss-file")) remove(entry);
    else if (enabled()) {
      if (entry.kind === "directory") pickCopy(entry);
      else replace(entry, [entry.file]);
    }
  });
  const clear = () => {
    clearTimeout(timer);
    composer.classList.remove("is-file-drop");
    hint.hidden = true;
  };
  area.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    if (!enabled()) return;
    const link = event.altKey;
    event.dataTransfer.dropEffect = link && canReference() ? "link" : "copy";
    const label = link
      ? canReference()
        ? ui("松开以引用原件")
        : ui("当前设备无法引用本机文件")
      : ui("松开以添加附件");
    if (hint.textContent !== label) hint.innerHTML = icon(link ? "link" : "upload") + esc(label);
    hint.hidden = false;
    composer.classList.add("is-file-drop");
    clearTimeout(timer);
    timer = setTimeout(clear, 1500);
  });
  area.addEventListener("dragleave", (event) => {
    if (!area.contains(event.relatedTarget)) clear();
  });
  area.addEventListener("drop", (event) => {
    clear();
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (!enabled()) return;
    if (count() + files.length > MAX_FILES) {
      showToast(ui("每条消息最多添加10个文件"));
      return;
    }
    const items = Array.from(event.dataTransfer.items ?? []).filter((item) => item.kind === "file");
    const accepted = [];
    for (const [i, file] of files.entries()) {
      const folder = items[i]?.webkitGetAsEntry?.()?.isDirectory === true;
      if (!event.altKey && !folder) {
        accepted.push(file);
        continue;
      }
      const path = canReference() ? desktop?.pathForFile?.(file) : "";
      if (path) {
        accepted.push(reference(path));
        continue;
      }
      const reason = host() || ui("当前设备");
      waiting.push({
        key: ++sequence,
        file,
        name: file.name,
        kind: folder ? "directory" : "file",
        waiting: folder ? ui`${reason} 无法引用本机文件夹` : ui`${reason} 无法引用本机文件，尚未上传`
      });
    }
    changed(waiting);
    if (accepted.length) void add(accepted);
  });
  window.addEventListener("dragend", clear);
  window.addEventListener("drop", clear);
  return {
    close: () => menu.close(),
    reset() {
      lifecycle++;
      clear();
      menu.close();
      if (waiting.length) {
        waiting = [];
        changed(waiting);
      }
    }
  };
}
