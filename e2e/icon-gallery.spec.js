import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("the offline gallery finds a file by name and downloads the drawing for the chosen size", async ({
  page
}) => {
  await page.goto(new URL("../design/exports/formicand-icons/index.html#files", import.meta.url).href);
  const search = page.getByRole("searchbox");
  await search.fill("work/package-lock.json");
  await expect(page.locator(".tile:visible")).toHaveText(["依赖锁"]);
  await search.fill("src/main.ts");
  const tile = page.getByRole("button", { name: "下载 TypeScript SVG" });
  await expect(page.locator(".tile:visible")).toHaveText(["TypeScript"]);

  const drawings = [];
  for (const [size, name] of [
    ["18", "type-typescript-small"],
    ["20", "type-typescript"]
  ]) {
    await page.getByLabel("图标尺寸").selectOption(size);
    await expect(tile.locator("use")).toHaveAttribute("href", "#i-" + name);
    const ready = page.waitForEvent("download");
    await tile.click();
    const download = await ready;
    expect(download.suggestedFilename()).toBe(name + ".svg");
    const source = await readFile(await download.path(), "utf8");
    // Render as an isolated image so an unresolved reference to the gallery would draw nothing.
    const drawing = await page.evaluate(async (source) => {
      const image = new Image();
      image.src = "data:image/svg+xml," + encodeURIComponent(source);
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 24;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, 24, 24).data;
      if (!pixels.some((value) => value)) return null;
      return canvas.toDataURL();
    }, source);
    expect(drawing).not.toBeNull();
    drawings.push(drawing);
  }
  expect(drawings[0]).not.toBe(drawings[1]);
});
