import { writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 2560, height: 800 } });
  await page.goto(new URL("index.html", import.meta.url).href);
  await page.evaluate(async () => {
    await Promise.all(Array.from(document.images, (image) => image.decode()));
    await document.fonts.ready;
    if (!document.fonts.check("610 100px Inter")) throw new Error("Cannot load Inter");
  });

  // Chromium can export WebP with transparent corners directly, without a separate encoder.
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    );
    const { data } = await session.send("Page.captureScreenshot", { format: "webp", quality: 96 });
    const output = new URL(`../assets/readme-hero-${colorScheme}.webp`, import.meta.url);
    await writeFile(output, Buffer.from(data, "base64"));
  }
} finally {
  await browser.close();
}
