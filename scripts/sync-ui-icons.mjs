import { readFile, writeFile } from "node:fs/promises";
import { fileTypes } from "../web/assets/ui/file-icons.js";
import { escapeHtml } from "../web/assets/ui/html.js";
import { sidebarIcons } from "./browser-handoff/extension/sidebar-ui.js";
import { readUiIcons, uiSymbols } from "./ui-icons.mjs";

// These pages are also used straight from a checkout (including file:// and
// unpacked extensions). Keep the SVG inside each page, without a runtime fetch.
const icons = await readUiIcons();
const check = process.argv.includes("--check");
const block = /<!-- ui-icons -->[\s\S]*?<!-- \/ui-icons -->/;
const changes = new Map();
async function sync(file, update) {
  const url = new URL("../" + file, import.meta.url);
  const source = await readFile(url, "utf8");
  const updated = update(source);
  if (updated === source) return;
  if (check) throw new Error(`${file} 图标未同步，请运行 npm run sync:icons`);
  changes.set(file, { url, updated });
}

function embed(source, names) {
  if (!block.test(source)) throw new Error("缺少 ui-icons 符号表标记");
  const markup = uiSymbols(icons, names);
  return source.replace(block, () => `<!-- ui-icons -->\n        ${markup}\n        <!-- /ui-icons -->`);
}

await sync("site/index.html", (html) => {
  const names = Array.from(html.matchAll(/data-icon="([\w-]+)"/g), (match) => match[1]);
  return embed(
    html,
    names.filter((name) => name !== "logo" && name !== "repo")
  );
});
await sync("site/real-ui.html", (html) => {
  const names = Array.from(html.replace(block, "").matchAll(/<use href="#i-([\w-]+)"/g), (match) => match[1]);
  return embed(html, names);
});

const filesBlock = /<!-- file-icons -->[\s\S]*?<!-- \/file-icons -->/;
const fileSprite = (await readFile(new URL("../web/assets/file-icons.svg", import.meta.url), "utf8"))
  .trim()
  .replaceAll("\r\n", "\n");
// Unpacked extensions can only load their own assets. Embed the desktop's
// full-size file glyphs and keep the suffix lookup on each symbol.
await sync("scripts/browser-handoff/extension/sidebar.html", (html) => {
  if (!filesBlock.test(html)) throw new Error("侧栏缺少 file-icons 标记");
  const suffixes = new Map(fileTypes.map(({ id, extensions }) => [id, extensions]));
  const sprite = fileSprite
    .replace("<svg ", '<svg class="icon-defs" aria-hidden="true" ')
    .replace(/\s*<(g|symbol) id="[\w-]+-small"[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(
      /<symbol id="i-type-([\w-]+)"/g,
      (match, id) => `${match} data-extensions="${escapeHtml(suffixes.get(id))}"`
    )
    .replace(/>\n +</g, "><")
    .replace(/<(g|symbol) id=/g, "\n      <$1 id=");
  return embed(html, Object.values(sidebarIcons)).replace(
    filesBlock,
    () => `<!-- file-icons -->\n    <!-- prettier-ignore -->\n    ${sprite}\n    <!-- /file-icons -->`
  );
});

function fileGallery() {
  const symbols = new Set(Array.from(fileSprite.matchAll(/<symbol id="([\w-]+)"/g), (m) => m[1]));
  const buttons = fileTypes.map(({ id, label, extensions, names }) => {
    const name = "type-" + id;
    for (const suffix of ["", "-small"]) {
      const symbol = "i-" + name + suffix;
      if (!symbols.delete(symbol)) throw new Error("文件图标缺失或重复引用 " + symbol);
    }
    const keys = escapeHtml((extensions + " " + names).trim());
    return `          <button class="tile" data-name="${name}" data-keys="${keys}" title="下载 ${name}.svg" aria-label="下载 ${escapeHtml(label)} SVG">
            <span><svg class="glyph" aria-hidden="true"><use href="#i-${name}" /></svg></span><small>${escapeHtml(label)}</small>
          </button>`;
  });
  if (symbols.size) throw new Error("未登记的文件图标 " + [...symbols].join(", "));
  const sprite = fileSprite.replace("<svg ", '<svg class="defs" aria-hidden="true" ');
  return `<!-- file-icons -->
      <!-- prettier-ignore -->
      ${sprite.replaceAll("\n", "\n      ")}
      <!-- prettier-ignore -->
      <section id="files">
        <h2>文件类型</h2>
        <div class="grid">
${buttons.join("\n")}
        </div>
      </section>
      <!-- /file-icons -->`;
}

await sync("design/exports/formicand-icons/index.html", (html) => {
  if (!filesBlock.test(html)) throw new Error("图库缺少 file-icons 标记");
  const ui = html.replace(filesBlock, "");
  const names = Array.from(ui.matchAll(/data-name="([\w-]+)"/g), (match) => match[1]);
  const gallery = new Set(["formicand-mark", ...names]);
  if (gallery.size !== names.length + 1) throw new Error("图库中存在重复图标");
  for (const [name, symbol] of icons) {
    if (!gallery.has(name) && !symbol.includes("<use ")) throw new Error(`请为 i-${name} 添加图库名称和分组`);
  }
  const count = names.length + fileTypes.length;
  return embed(html, gallery)
    .replace(filesBlock, fileGallery)
    .replace(/id="count">\d+ \/ \d+</, `id="count">${count} / ${count}<`);
});

// A native <select> cannot contain <use>. Export the same glyph for its
// background in each theme, including GenUI's dropdown trigger.
await sync("web/assets/formicand.css", (css) => {
  const body = uiSymbols(icons, ["chevron-down"])
    .replace(/<\/?symbol[^>]*>/g, "")
    .trim();
  const pattern = /(\/\* chevron-down (#\w+) \*\/\s+--select-chevron: )[^\n]+/g;
  if (css.match(pattern)?.length !== 2) throw new Error("原生选择框缺少明暗两套 chevron-down 背景");
  return css.replace(pattern, (_, prefix, color) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
    return prefix + `url("data:image/svg+xml,${encodeURIComponent(svg)}");`;
  });
});

// Validate all destinations before changing any files.
for (const [file, { url, updated }] of changes) {
  await writeFile(url, updated);
  console.log("Updated " + file);
}
