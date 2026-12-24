import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { chromium } from "@playwright/test";
import { readUiIcons } from "../../scripts/ui-icons.mjs";

// Everything in the READMEs around the banner: the download button, role
// portraits and feature icons. Raw app captures passed as arguments, named
// like workspace-zh-light.png, also become the framed screenshots.
const assets = new URL("../assets/", import.meta.url);
const brand = new URL("../../web/assets/brand/", import.meta.url);
const icons = await readUiIcons();
function glyph(name, attributes) {
  const symbol = icons.get(name);
  if (!symbol) throw new Error(`Missing icon: ${name}`);
  return symbol
    .replace(/^<symbol\s+id="[^"]+"/, `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}`)
    .replace(/<\/symbol>$/, "</svg>");
}

const features = { delivery: "git-branch", files: "file-text", computers: "crown", browser: "browser-tabs" };
for (const [name, icon] of Object.entries(features))
  await writeFile(
    new URL(`readme/icon-${name}.svg`, assets),
    glyph(icon, 'width="28" height="28" color="#fa570e"') + "\n"
  );

const roles = {
  maestro: "overview.webp",
  executor: "agents/02-cobalt.webp",
  reviewer: "agents/07-brass.webp",
  queen: "queen-icon.png"
};
const labels = { zh: "下载 Formicand", en: "Download Formicand" };

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  // A page on disk may load the images next to it.
  await page.goto(new URL("index.html", import.meta.url).href);

  async function capture(file, html, scale = 2) {
    await page.setContent(`<style>*{box-sizing:border-box}body{margin:0}</style>${html}`);
    await page.evaluate(async () => {
      await Promise.all(Array.from(document.images, (image) => image.decode()));
      await document.fonts.ready;
    });
    const box = await page.locator("body > :last-child").boundingBox();
    const width = Math.ceil(box.width),
      height = Math.ceil(box.height);
    const { data } = await session.send("Page.captureScreenshot", {
      format: "webp",
      quality: 94,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale }
    });
    await writeFile(new URL(file, assets), Buffer.from(data, "base64"));
  }

  for (const [language, text] of Object.entries(labels))
    for (const [scheme, ink, paper] of [
      ["light", "#1a1b1d", "#fff"],
      ["dark", "#fafafa", "#151618"]
    ])
      await capture(
        `readme/download-${language}-${scheme}.webp`,
        `<style>
          .button{display:inline-flex;align-items:center;gap:10px;height:52px;padding:0 24px 0 20px;border-radius:26px;background:${ink};color:${paper};font:600 18px/1 -apple-system,"PingFang SC",sans-serif;white-space:nowrap}
          svg{width:22px;height:22px;flex:none}
          i{width:1px;height:20px;margin:0 4px;background:currentColor;opacity:.25}
          .os{width:18px;height:18px;opacity:.8}
        </style>
        <div class="button">${glyph("download", 'color="#fa570e"')}${text}<i></i>${[
          "macos",
          "windows",
          "linux"
        ]
          .map((os) => glyph(`os-${os}`, 'class="os"'))
          .join("")}</div>`
      );

  for (const [role, file] of Object.entries(roles)) {
    const src = new URL(file, brand).href;
    // Maestro and Queen are cut-out objects; the ants already have a backdrop.
    const object = role === "maestro" || role === "queen";
    await capture(
      `readme/role-${role}.webp`,
      `<style>
        .role{display:grid;place-items:center;width:72px;height:72px;border-radius:20px;overflow:hidden;background:linear-gradient(#e4e6ea,#c9ccd2)}
        img{width:${object ? 58 : 74}px}
      </style>
      <div class="role"><img src="${src}"></div>`
    );
  }

  for (const input of process.argv.slice(2)) {
    const name = basename(input).replace(/\.\w+$/, "");
    const scheme = name.match(/-(light|dark)$/)?.[1];
    if (!scheme) throw new Error(`Name the capture <page>-<language>-light or -dark: ${input}`);
    const image = `data:image/${input.split(".").at(-1)};base64,${await readFile(input, "base64")}`;
    await page.setContent(`<img src="${image}">`);
    const width = await page.evaluate(async () => {
      await document.images[0].decode();
      return document.images[0].naturalWidth;
    });
    // The frame is drawn at the size the app was captured from, 1440 points wide.
    await capture(
      `screenshots/${name}.webp`,
      `<style>
        .frame{position:relative;width:1440px;border-radius:20px;overflow:hidden}
        .frame::after{content:"";position:absolute;inset:0;border-radius:inherit;border:1.5px solid ${scheme === "light" ? "#1a1b1d24" : "#ffffff2e"}}
        img{display:block;width:100%}
      </style>
      <div class="frame"><img src="${image}"></div>`,
      width / 1440
    );
  }
} finally {
  await browser.close();
}
