import { readFile } from "node:fs/promises";

// The desktop sprite is the source. Keep this reader independent of the root
// node_modules: the standalone docs build installs only docs/site's dependencies.
export async function readUiIcons() {
  const shell = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const icons = new Map();
  for (const [symbol, name] of shell.matchAll(/<symbol\s+id="i-([\w-]+)"[^>]*>[\s\S]*?<\/symbol>/g)) {
    if (icons.has(name)) throw new Error(`web/index.html 重复图标 i-${name}`);
    icons.set(name, symbol.replaceAll("\r\n", "\n"));
  }
  if (!icons.size || icons.size !== shell.match(/<symbol\b/g)?.length)
    throw new Error('web/index.html 的图标必须以 <symbol id="i-…" 开头');
  return icons;
}

/** Include the target of an alias once, even if a page uses both names. */
export function uiSymbols(icons, names) {
  const selected = new Set(names);
  const result = [];
  for (const name of selected) {
    const symbol = icons.get(name);
    if (!symbol) throw new Error(`web/index.html 缺少图标 i-${name}`);
    for (const [, target] of symbol.matchAll(/<use href="#i-([\w-]+)"/g)) selected.add(target);
    result.push(symbol);
  }
  return result.join("\n        ");
}
