import { $, button, fileIcon, node, t } from "./sidebar-ui.js";

function fileSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return Math.round(bytes / 1024) + " KB";
  return (bytes / 1024 ** 2).toFixed(1) + " MB";
}
function fileName(text) {
  const name = node("bdi", "file-name");
  name.title = text;
  const suffix = text.match(/\.[a-z0-9]{1,10}$/i);
  name.append(node("span", "truncate", text.slice(0, suffix?.index)));
  if (suffix) name.append(node("span", "", suffix[0]));
  return name;
}
function preview(file) {
  if (!/^image\/(png|jpeg|webp|avif|gif)$/.test(file.type)) return fileIcon(file.name);
  const img = node("img");
  img.alt = "";
  img.draggable = false;
  const url = URL.createObjectURL(file);
  img.onload = () => URL.revokeObjectURL(url);
  img.onerror = () => {
    URL.revokeObjectURL(url);
    img.replaceWith(fileIcon(file.name));
  };
  img.src = url;
  return img;
}

export function renderFiles(files, remove, expanded = false) {
  const list = $("file-list");
  const toggle = $("files-toggle");
  $("chips").hidden = !files.length;
  const rows = files.map((file, index) => {
    const row = node("li");
    const close = button(
      t("remove") + " " + file.name,
      () => {
        remove(file, expanded);
        const buttons = list.querySelectorAll("li:not([hidden]) button");
        (buttons[Math.min(index, buttons.length - 1)] || $("prompt")).focus();
      },
      "x"
    );
    row.append(preview(file), fileName(file.name), node("small", "", fileSize(file.size)), close);
    return row;
  });
  list.replaceChildren(...rows);
  toggle.hidden = files.length <= 2;
  if (toggle.hidden) {
    toggle.onclick = null;
    return;
  }
  function fold(open) {
    expanded = open;
    for (const row of rows.slice(2)) row.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
    $("file-count").textContent = expanded
      ? t("collapse_files", files.length)
      : t("more_files", files.length - 2);
    list.scrollTop = 0;
  }
  toggle.onclick = () => fold(!expanded);
  fold(expanded);
}
